// Point 7: Live (realtime) with "Whisper on this PC" writes the user's words locally from the same microphone frames. Fake microphone child, fake decoder,
// fake socket and the offline demo socket only. No real microphone, Whisper, network or speaker.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setTimeout as sleep} from 'node:timers/promises';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Voice} from '../app/voice.mjs';
import {LiveSession,createLive,LIVE_WHISPER} from '../app/live.mjs';
import {decode,toolset} from '../app/tools.mjs';
import {toInput} from '../app/context.mjs';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter,demoLive,DemoRealtimeSocket,demoSafeStorage,demoFetch} from '../app/demo.mjs';
import {ProviderSettings} from '../app/providers/settings.mjs';

async function until(check,what){for(let i=0;i<3000;i++){if(check())return;await sleep(1);}throw Error('Timed out: '+what);}
const block=rms=>{const frame=Buffer.alloc(3200);for(let i=0;i<3200;i+=2)frame.writeInt16LE(i%4?rms:-rms,i);return frame;};
const child=()=>Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true;}});
const tools=toolset({worker:false,model:{images:true},live:true});

// ---- Voice.capture with `words`: the local segmenter + decoder over the Live frames ----
async function capture(t,decoder,{words={},...extra}={}){
  const c=child(),ctrl=new AbortController(),r={texts:[],busy:[],failures:[],frames:0,decoded:0};
  const v=new Voice({nativeDir:'/fixture',launch:()=>c,verify:async()=>{},check:async()=>{},resident:async()=>({decode:async pcm=>{r.decoded++;return decoder(pcm);}}),...extra});
  const done=v.capture({signal:ctrl.signal,onFrame:()=>r.frames++,
    words:{culture:'en',model:null,onText:s=>r.texts.push(s),onBusy:b=>r.busy.push(b),onFailure:e=>r.failures.push(e.code),...words}});
  let ended=false;done.then(()=>{ended=true;},()=>{ended=true;});
  t.after(async()=>{ctrl.abort();await done.catch(()=>{});});
  await sleep(1);
  c.stdout.write(Buffer.from('GBMIC01\n'));
  const write=(rms,n=1)=>{for(let i=0;i<n;i++)c.stdout.write(block(rms));};
  return Object.assign(r,{v,c,ctrl,done,write,ended:()=>ended,phrase:()=>{write(1200,8);write(0,8);}});
}
test('Whisper on this PC: the Live frames go to the server and to local Whisper; a phrase is written once and busy goes back to false',async t=>{
  const s=await capture(t,async()=>'Hello there');
  s.phrase();
  await until(()=>s.texts.length===1,'written phrase');
  assert.deepEqual(s.texts,['Hello there']);
  assert.equal(s.frames,16,'every frame still goes to the server');
  await until(()=>s.busy.at(-1)===false,'not busy');
  assert.equal(s.busy[0],true);assert.deepEqual(s.failures,[]);
});
test('Whisper on this PC: muted frames (the app speaks) never reach Whisper; after the mute the words are written again',async t=>{
  const s=await capture(t,async()=>'After the mute');
  s.v.mute(true);
  s.phrase();await sleep(30);
  assert.deepEqual([s.frames,s.decoded,s.texts.length],[0,0,0],'muted: nothing to the server and nothing to Whisper');
  s.v.muted=false;s.v.mutedUntil=0;
  s.phrase();
  await until(()=>s.texts.length===1,'phrase after the mute');
  assert.deepEqual(s.texts,['After the mute']);
});
test('Whisper on this PC: the gate (the app starts to speak) ends the phrase being heard: it is written, not dropped',async t=>{
  const s=await capture(t,async()=>'Cut short');
  s.write(1200,8);await sleep(10);
  s.v.mute(true);s.write(0,1);
  await until(()=>s.texts.length===1,'flushed phrase');
  assert.deepEqual(s.texts,['Cut short']);
});
test('Whisper on this PC: a decoder failure is reported once; the microphone and the server frames go on',async t=>{
  const s=await capture(t,async()=>{throw Object.assign(Error('broken'),{code:'helper'});});
  s.phrase();
  await until(()=>s.failures.length===1,'failure');
  s.phrase();await sleep(30);
  assert.deepEqual(s.failures,['helper']);assert.equal(s.frames,32);assert.equal(s.ended(),false,'Live keeps the microphone');
  assert.equal(s.busy.at(-1),false);
  // a recognition language Whisper does not know and a processor it cannot use fail the same way, once
  const lang=await capture(t,async()=>'x',{words:{culture:'de'}});
  await until(()=>lang.failures.length===1,'language');assert.deepEqual(lang.failures,['language']);
  const cpu=await capture(t,async()=>'x',{resident:async()=>{throw Object.assign(Error('cpu'),{code:'cpu'});}});
  await until(()=>cpu.failures.length===1,'cpu');assert.deepEqual(cpu.failures,['cpu']);
  cpu.phrase();await sleep(30);assert.equal(cpu.frames,16);assert.equal(cpu.ended(),false);
});

// ---- LiveSession with `words` ----
function session({words={culture:'en',model:null}}={}){
  const r={records:[],failed:[],statuses:[]};
  r.voice={mute:()=>{},capture:async o=>{r.mic=o;o.onReady(Date.now()+1000);await new Promise(res=>o.signal.addEventListener('abort',res,{once:true}));}};
  r.speaker={playing:false,async open(){},write(){},mark(){},clear(){return Promise.resolve({playedMs:0,itemPlayed:0,itemId:null});},onIdle(){return()=>{};},close(){}};
  r.conn={sendAudio(){},sendText(){},sendToolResults(){},truncate(){},close(){}};
  r.adapter={connect:async o=>{r.params=o;r.emit=e=>o.onEvent(e);return r.conn;}};
  r.host={seen:new Set(),decode:c=>decode(c,tools),claim(){},run:async()=>({output:'ok'}),
    record:(role,text,extra)=>{const e={role,text,...extra};r.records.push(e);return e;},status:s=>r.statuses.push(s.status),usage(){},diag(){},restoreCursor(){},ended(){},
    wordsFailed:e=>r.failed.push(e.code)};
  r.s=new LiveSession({provider:{id:'oa',label:'OA',short:'openai'},adapter:r.adapter,voice:r.voice,speaker:r.speaker,host:r.host,model:'m',voiceName:'marin',
    instructions:'I',tools,limitMs:60000,idleMs:60000,words});
  return r;
}
const live=r=>r.records.filter(e=>e.origin==='live').map(e=>[e.role,e.text]);
test('session: a phrase from Whisper is a Live user line via whisper; it resets the step limit; no transcription is asked from the server',async()=>{
  const r=session();await r.s.start();
  assert.equal(r.params.transcribe,undefined);assert.deepEqual([r.mic.words.culture,r.mic.words.model],['en',null]);
  r.s.steps=20;r.s.overLimit=true;
  r.mic.words.onText('  Open the report  ');r.mic.words.onText('   ');
  assert.deepEqual(r.records.filter(e=>e.role==='user'),[{role:'user',text:'Open the report',origin:'live',via:'whisper'}]);
  assert.deepEqual([r.s.steps,r.s.overLimit],[0,false]);
  r.s.end('stopped');
  const plain=session({words:null});await plain.s.start();
  assert.equal(plain.mic.words,undefined,'a server transcription model: no local Whisper');plain.s.end('stopped');
});
test('session: a finished reply waits for the phrase Whisper is writing, so the user line comes first',async()=>{
  const r=session();await r.s.start();
  r.mic.words.onBusy(true);
  r.emit({type:'reply-text',delta:'Here they are.'});r.emit({type:'turn-done',status:'completed'});
  await sleep(30);
  assert.deepEqual(live(r),[],'the reply waits');
  r.mic.words.onText('Show me the files');r.mic.words.onBusy(false);
  await until(()=>live(r).length===2,'reply');
  assert.deepEqual(live(r),[['user','Show me the files'],['assistant','Here they are.']]);
  // an interrupted reply came before the words that cut it: it does not wait
  r.mic.words.onBusy(true);
  r.emit({type:'reply-text',delta:'Let me'});r.emit({type:'turn-done',status:'cancelled'});
  await until(()=>live(r).length===3,'interrupted reply');
  assert.match(live(r)[2][1],/^Let me …\(interrupted\)$/);
  r.s.end('stopped');
});
test('session: the wait is bounded (3 s) and a reply held at the end is written before the end note',async()=>{
  const r=session();await r.s.start();
  r.mic.words.onBusy(true);
  r.emit({type:'reply-text',delta:'Waited.'});r.emit({type:'turn-done',status:'completed'});
  const t0=Date.now();
  await until(()=>live(r).length===1,'bounded wait');
  assert.ok(Date.now()-t0>=2500,'it waited for Whisper');
  const e=session();await e.s.start();
  e.mic.words.onBusy(true);
  e.emit({type:'reply-text',delta:'Held.'});e.emit({type:'turn-done',status:'completed'});
  await sleep(20);e.s.end('stopped');await sleep(10);
  const roles=e.records.map(x=>[x.role,x.text.slice(0,20)]);
  assert.deepEqual(roles.slice(-2),[['assistant','Held.'],['system','Live session ended: ']]);
  assert.equal(e.records.filter(x=>x.text==='Held.').length,1,'written once');
  r.s.end('stopped');
});
test('session: a Whisper failure is said once by the host; Live goes on and a waiting reply is written',async()=>{
  const r=session();await r.s.start();
  r.mic.words.onBusy(true);
  r.emit({type:'reply-text',delta:'Still here.'});r.emit({type:'turn-done',status:'completed'});
  await sleep(20);
  r.mic.words.onFailure({code:'cpu'});r.mic.words.onFailure({code:'helper'});
  await until(()=>live(r).length===1,'released reply');
  assert.deepEqual(r.failed,['cpu']);assert.equal(r.s.ended,false);
  r.s.end('stopped');
});

test('context: a Live user line from Whisper on this PC is labelled as written on this PC; a server one as from the cloud voice model',()=>{
  const input=toInput({events:[{role:'user',text:'From Whisper',origin:'live',via:'whisper'},{role:'user',text:'From the server',origin:'live'}]});
  assert.deepEqual(input.map(m=>m.content),['[Glidebridge: Live voice transcript written on this PC by Whisper; words may be mistaken.]\nFrom Whisper',
    '[Glidebridge: Live voice transcript from a cloud voice model; words may be mistaken.]\nFrom the server']);
});

// ---- engine with the demo socket ----
class RecordingSocket extends DemoRealtimeSocket{send(text){RecordingSocket.sent.push(JSON.parse(text));super.send(text);}}
test('engine: Live with Whisper on this PC sends no transcription; the demo phrase is written locally, before the answer; a failure note keeps Live on',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-live-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const dir=mkdtempSync(join(tmpdir(),'gb-livewords-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const settings=new ProviderSettings({file:join(dir,'p.json'),keyFile:join(dir,'k.json'),safeStorage:demoSafeStorage});
  settings.save({...demoLive,options:{live:{transcribe:LIVE_WHISPER}}});settings.setKey('demo-live','demo-live-key-0000');
  RecordingSocket.sent=[];
  const adapter=demoAdapter();
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,
    live:createLive({settings,WebSocket:RecordingSocket,fetch:demoFetch(),offline:true})});
  await a.connect();t.after(()=>a.stop({quiet:true}));
  a.setLive({provider:'demo-live'});
  assert.equal(a.state.liveOptions[0].transcribe,LIVE_WHISPER);
  a.microphone('live');
  await until(()=>a.history.recent().some(e=>e.role==='assistant'&&e.origin==='live'),'spoken answer');
  const update=RecordingSocket.sent.find(m=>m.type==='session.update');
  assert.equal(update.session.audio.input.transcription,undefined,'no transcription request');
  const ev=a.history.recent().filter(e=>e.origin==='live');
  assert.deepEqual(ev.map(e=>[e.role,e.via]),[['user','whisper'],['assistant',undefined]]);
  assert.equal(ev[0].text,'Show me the files in the sample folder.');
  a.live.onWordsFailure({code:'queue-full'});
  assert.equal(a.state.notice,'Whisper could not write your words: it is too slow to keep up. Live goes on, but your words are not written in the chat.');
  assert.equal(a.state.voice,'live');
  a.stop();
});
