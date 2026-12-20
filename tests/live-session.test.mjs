// #19 Live mode: LiveSession with fake adapters (socket, speaker, microphone), createLive, liveInstructions and the engine wiring with the offline demo socket.
// No real network, microphone, speaker, mouse or keyboard.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep,setImmediate as tick} from 'node:timers/promises';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {LiveSession,createLive,liveInstructions,LIVE_FORMATS,LIVE_WHISPER} from '../app/live.mjs';
import {decode,toolset} from '../app/tools.mjs';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter,demoLive,DemoRealtimeSocket,demoSafeStorage,demoFetch} from '../app/demo.mjs';
import {ProviderSettings} from '../app/providers/settings.mjs';

async function until(check,what){for(let i=0;i<3000;i++){if(check())return;await sleep(1);}throw Error('Timed out: '+what);}
const call=(name,args,id)=>({type:'function_call',namespace:'glidebridge',call_id:id,name,arguments:JSON.stringify(args)});
const tools=toolset({worker:false,model:{images:true},live:true});

function rig(extra={},{echo='speakers',failSpeaker=false,failConnect=false}={}){
  const order=[],r={order,written:[],muted:[],truncated:[],results:[],texts:[],records:[],diag:[],ran:[],claimed:[],statuses:[],usage:[],endedWith:[],marks:[],clears:0,played:{playedMs:0,itemPlayed:0,itemId:null}};
  r.voice={mute:v=>r.muted.push(v),
    capture:async o=>{r.mic=o;o.signal.addEventListener('abort',()=>order.push('mic'),{once:true});o.onReady(Date.now()+1000);
      await new Promise(res=>o.signal.addEventListener('abort',res,{once:true}));}};
  r.speaker={playing:false,idle:[],
    async open(){if(failSpeaker)throw Object.assign(Error('x'),{code:'helper'});},
    write(pcm){r.written.push(pcm.length);this.playing=true;},mark(id){r.marks.push(id);},
    clear(){r.clears++;this.playing=false;return Promise.resolve(r.played);},
    onIdle(cb){this.idle.push(cb);return()=>{};},close(){order.push('speaker');}};
  r.conn={sendAudio:f=>r.audio=(r.audio??0)+1,sendText:(t,o)=>r.texts.push([t,o]),sendToolResults:(res,o)=>r.results.push([res,o]),
    truncate:t=>r.truncated.push(t),close:code=>{order.push('socket');r.closedWith=code;}};
  r.adapter={connect:async o=>{r.params=o;r.emit=e=>o.onEvent(e);if(failConnect)throw Object.assign(Error('no'),{code:'network_error'});return r.conn;}};
  r.host={seen:new Set(),decode:c=>decode(c,tools),claim:ids=>r.claimed.push(...ids),
    run:async(c,args,s)=>{r.ran.push([c.name,args,s]);r.claimedAtRun=[...r.claimed];return r.runResult?.(c,args,s)??{output:'ok '+c.name};},
    record:(role,text,extra)=>{const e={id:'e'+r.records.length,role,text,...extra};r.records.push(e);return e;},
    status:s=>r.statuses.push(s.status),usage:u=>r.usage.push(u),diag:d=>r.diag.push(d),restoreCursor:()=>order.push('cursor'),
    ended:i=>r.endedWith.push(i)};
  r.s=new LiveSession({provider:{id:'oa',label:'My OpenAI',short:'openai'},adapter:r.adapter,voice:r.voice,speaker:r.speaker,host:r.host,
    model:'m',voiceName:'marin',transcribe:'t',instructions:'I',tools,echo,limitMs:60000,idleMs:60000,...extra});
  return r;
}
const started=async(extra,opts)=>{const r=rig(extra,opts);await r.s.start();return r;};
const turn=async(r,calls,status='completed')=>{for(const c of calls)r.emit({type:'tool-call',call:c});r.emit({type:'turn-done',status});};

test('start: speaker and socket open together, the mic must be ready, start is recorded once with counts-only diag',async()=>{
  const r=await started();
  assert.equal(r.params.model,'m');assert.equal(r.params.signal.aborted,false);
  assert.match(r.records[0].text,/^Live session started: My OpenAI \(m\)\. Microphone audio goes to My OpenAI\.$/);
  assert.equal(r.s.startEventId,'e0');
  assert.deepEqual(r.diag,[{stage:'live',provider:'openai',phase:'start'}]);
  r.mic.onFrame(Buffer.alloc(3200));assert.equal(r.audio,1);
  assert.equal(r.statuses.at(-1),'listening');
  r.s.end('stopped');
});
test('start failure closes everything, throws the error, and records no ended event',async()=>{
  const a=rig({},{failSpeaker:true});
  await assert.rejects(a.s.start(),{code:'helper'});
  assert.equal(a.closedWith,1000);assert.deepEqual(a.order.filter(x=>x!=='mic'),['speaker','socket']);
  assert.equal(a.records.length,0);assert.equal(a.endedWith.length,0);
  const b=rig({},{failConnect:true});
  await assert.rejects(b.s.start(),{code:'network_error'});
  assert.ok(b.order.includes('speaker'));assert.equal(b.diag.at(-1).phase,'end');
});
test('echo guard: speakers mutes the mic while audio plays and unmutes on idle; headset never mutes',async()=>{
  const r=await started();
  r.emit({type:'audio',pcm:Buffer.alloc(480),itemId:'it1'});
  assert.deepEqual(r.written,[480]);assert.deepEqual(r.marks,['it1']);assert.equal(r.muted.at(-1),true);
  r.speaker.idle[0]();assert.equal(r.muted.at(-1),false);
  r.s.end();
  const h=await started({},{echo:'headset'});
  h.emit({type:'audio',pcm:Buffer.alloc(480),itemId:'it1'});
  assert.equal(h.muted.includes(true),false);assert.equal(h.speaker.idle.length,0);
  h.s.end();
});
test('talk: the final transcript is saved as a Live user message; the reply is saved at turn-done; usage goes to the host',async()=>{
  const r=await started();
  r.emit({type:'user-text',text:'he',final:false});r.emit({type:'user-text',text:'  Hello there ',final:true});
  r.emit({type:'reply-text',delta:'Hi '});r.emit({type:'reply-text',delta:'you.'});
  r.emit({type:'turn-done',status:'completed',usage:{input_tokens:3,output_tokens:2}});
  await until(()=>r.usage.length===1,'turn');
  assert.deepEqual(r.records.slice(1,3).map(e=>[e.role,e.text,e.origin]),[['user','Hello there','live'],['assistant','Hi you.','live']]);
  r.emit({type:'reply-text',delta:'Half'});r.emit({type:'turn-done',status:'cancelled'});
  await until(()=>r.records.length===4,'cancelled');
  assert.equal(r.records[3].text,'Half …(interrupted)');
  r.s.end();
});
test('tool call: ids are claimed before the call runs; the result is untrusted JSON; the model answers; the screenshot travels once',async()=>{
  const r=await started();
  r.runResult=()=>({output:'listing',image:{mime:'image/jpeg',data:'AAAA',note:'UNTRUSTED_DATA shot'}});
  await turn(r,[call('powershell',{command:'dir'},'c1')]);
  await until(()=>r.results.length===1,'result');
  assert.deepEqual(r.claimedAtRun,['c1']);assert.ok(r.host.seen.has('c1'));
  assert.equal(r.ran[0][0],'powershell');assert.equal(r.ran[0][2].signal.aborted,false);assert.equal(r.ran[0][2].hardSignal.aborted,false);
  const [res,opts]=r.results[0];
  assert.deepEqual(JSON.parse(res[0].output),{untrusted_result:'listing'});
  assert.equal(res[0].callId,'c1');assert.equal(opts.respond,true);assert.equal(opts.image.data,'AAAA');
  assert.equal(r.s.toolCalls,1);
  r.s.end();
});
test('refusals: a repeated id, a bad call, a desktop call with others, more than 6 calls, an interrupted reply — nothing runs, ids stay used',async()=>{
  const r=await started();
  r.host.seen.add('old');
  await turn(r,[call('powershell',{command:'a'},'old')]);
  await until(()=>r.results.length===1,'repeat');
  assert.match(JSON.parse(r.results[0][0][0].output).untrusted_result,/^Not run: /);assert.equal(r.results[0][1].respond,false);
  await turn(r,[call('powershell',{command:'a'},'n1'),{...call('powershell',{nope:1},'n2')}]);
  await until(()=>r.results.length===2,'bad');
  assert.equal(r.results[1][0].length,2);assert.deepEqual(r.claimed.slice(-2),['n1','n2']);
  await turn(r,[call('desktop_displays',{},'d1'),call('powershell',{command:'a'},'d2')]);
  await until(()=>r.results.length===3,'alone');
  assert.match(r.results[2][0][0].output,/must run alone/);
  await turn(r,Array.from({length:7},(_,i)=>call('powershell',{command:'a'},'m'+i)));
  await until(()=>r.results.length===4,'many');
  await turn(r,[call('powershell',{command:'a'},'x1')],'cancelled');
  await until(()=>r.results.length===5,'cancelled');
  assert.match(r.results[4][0][0].output,/interrupted the reply/);
  assert.equal(r.ran.length,0);assert.ok(r.host.seen.has('x1')&&r.claimed.includes('x1'));
  r.s.end();
});
test('step limit: 24 steps per spoken request, reset by the next final transcript',async()=>{
  const r=await started();
  for(let i=0;i<24;i++){await turn(r,[call('powershell',{command:'a'},'s'+i)]);await until(()=>r.results.length===i+1,'step '+i);}
  await turn(r,[call('powershell',{command:'a'},'s24')]);await until(()=>r.results.length===25,'limit');
  assert.match(r.results[24][0][0].output,/24-step limit/);assert.equal(r.results[24][1].respond,false);
  r.emit({type:'user-text',text:'again',final:true});
  await turn(r,[call('powershell',{command:'a'},'s25')]);await until(()=>r.results.length===26,'reset');
  assert.equal(r.ran.length,25);
  r.s.end();
});
test('step limit: calls that keep coming after the refusal end the session (reason limit, code step-limit); nothing more runs or is sent',async()=>{
  const r=await started();
  for(let i=0;i<24;i++){await turn(r,[call('powershell',{command:'a'},'s'+i)]);await until(()=>r.results.length===i+1,'step '+i);}
  await turn(r,[call('powershell',{command:'a'},'s24')]);await until(()=>r.results.length===25,'refused');
  await turn(r,[call('powershell',{command:'a'},'s25')]);await until(()=>r.endedWith.length===1,'ended');
  assert.deepEqual([r.endedWith[0].reason,r.endedWith[0].code],['limit','step-limit']);
  assert.equal(r.results.length,25,'no results after the end');assert.equal(r.ran.length,24);assert.ok(r.claimed.includes('s25'));
  assert.match(r.records.at(-1).text,/^Live session ended: step limit reached, /);
  assert.deepEqual([r.diag.at(-1).phase,r.diag.at(-1).code],['end','step-limit']);
  assert.equal(r.closedWith,1000);
});
test('barge-in: speaker cut, server told what was heard, the rest of that item dropped, a running call is soft-aborted and the model is not asked',async()=>{
  const r=await started();
  r.played={playedMs:700,itemPlayed:650,itemId:'it1'};
  r.emit({type:'audio',pcm:Buffer.alloc(480),itemId:'it1'});
  let release;r.runResult=(c,a,s)=>new Promise(res=>{release=()=>res({output:'late'});});
  await turn(r,[call('powershell',{command:'a'},'b1')]);
  await until(()=>r.ran.length===1,'run');
  r.emit({type:'speech-start'});
  await until(()=>r.truncated.length===1,'truncate');
  assert.deepEqual(r.truncated[0],{itemId:'it1',playedMs:650});
  assert.equal(r.clears,1);assert.equal(r.s.bargeIns,1);assert.equal(r.ran[0][2].signal.aborted,true);assert.equal(r.ran[0][2].hardSignal.aborted,false);
  const before=r.written.length;r.emit({type:'audio',pcm:Buffer.alloc(480),itemId:'it1'});
  assert.equal(r.written.length,before,'audio of the cut item is dropped');
  release();await until(()=>r.results.length===1,'result');
  assert.equal(r.results[0][1].respond,false);
  r.s.end();
});
test('end: input and microphone, then speaker, then socket, then cursor; idempotent; the diag row has only counts; the ended event has no transcript',async()=>{
  const r=await started();
  r.emit({type:'user-text',text:'my secret words',final:true});
  r.emit({type:'turn-done',status:'completed'});
  r.s.end('stopped');r.s.end('error','auth');
  assert.deepEqual(r.order,['mic','speaker','socket','cursor']);
  assert.equal(r.closedWith,1000);assert.equal(r.params.signal.aborted,true);assert.equal(r.muted.at(-1),false);
  const end=r.diag.at(-1);
  assert.deepEqual(Object.keys(end).sort(),['bargeIns','bytesSent','code','durationSec','errorNames','events','framesSent','levelFrames','levelMax','mutedMs','phase','provider','softErrors','stage','toolCalls','turns']);
  assert.equal(end.code,'aborted');assert.doesNotMatch(JSON.stringify(r.diag),/secret|words/);
  assert.match(r.records.at(-1).text,/^Live session ended: stopped, \d+:\d\d\.$/);
  assert.equal(r.records.filter(e=>/ended/.test(e.text)).length,1);
  r.emit({type:'audio',pcm:Buffer.alloc(480)});assert.equal(r.written.length,0);
});
test('end row debug counts: frames and bytes sent, mic level, echo-guard mute time, server event type names, soft error codes; no content',async()=>{
  const r=await started();
  r.mic.onFrame(Buffer.alloc(3200));r.mic.onFrame(Buffer.alloc(3200));
  for(const level of [0,12.4,87,140,NaN])r.mic.onStatus({level});r.mic.onStatus({});
  for(const type of ['session.created','response.output_audio.delta','response.output_audio.delta',42,'bad type!'])r.params.onWire(type);
  for(let i=0;i<40;i++)r.params.onWire('kind.'+i);
  r.emit({type:'error',fatal:false,code:'rate_limit',name:'rate_limit_exceeded',message:'my secret words'});r.emit({type:'error',fatal:false,code:'what?',name:'my secret words'});
  r.emit({type:'turn-done',status:'failed',errorName:'server_error'});for(let i=0;i<20;i++)r.emit({type:'error',fatal:false,code:'x',name:'n'+i});
  r.emit({type:'audio',pcm:Buffer.alloc(480),itemId:'it1'});await sleep(15);r.speaker.idle[0]();
  r.emit({type:'audio',pcm:Buffer.alloc(480),itemId:'it2'});await sleep(15);
  r.s.end('stopped');
  const end=r.diag.at(-1);
  assert.deepEqual([end.framesSent,end.bytesSent,end.levelMax,end.levelFrames],[2,6400,100,3]);
  assert.ok(end.mutedMs>=25&&end.mutedMs<5000,'both muted stretches, the last one closed by end');
  assert.equal(Object.keys(end.events).length,30);
  assert.deepEqual([end.events['session.created'],end.events['response.output_audio.delta'],end.events.invalid,end.events.other],[1,2,2,14]);
  assert.equal(end.softErrors['rate-limit'],1);
  assert.equal(end.errorNames.rate_limit_exceeded,1);assert.equal(end.errorNames.server_error,1);assert.equal(end.errorName,undefined,'no fatal error');
  assert.equal(Object.keys(end.errorNames).length,10,'capped');
  assert.equal(r.s.ended,true,'a soft error does not end the session');
  assert.doesNotMatch(JSON.stringify(r.diag),/secret|words|what\?/);
});
test('idle and time limit end the session; a dropped socket and a fatal error end it with no reconnect',async()=>{
  const a=await started({idleMs:30});
  await until(()=>a.endedWith.length===1,'idle');assert.equal(a.endedWith[0].reason,'idle');assert.equal(a.endedWith[0].code,'idle');
  const b=await started({limitMs:30,idleMs:60000});
  await until(()=>b.endedWith.length===1,'limit');assert.equal(b.endedWith[0].reason,'limit');assert.equal(b.endedWith[0].code,'expired');
  const c=await started();c.emit({type:'closed',code:1006});
  assert.equal(c.endedWith[0].reason,'dropped');assert.equal(c.params.signal.aborted,true);
  const d=await started();d.emit({type:'error',code:'rate_limit',name:'context_length_exceeded',fatal:true});
  assert.deepEqual([d.endedWith[0].reason,d.endedWith[0].code],['error','rate-limit']);
  assert.equal(d.diag.at(-1).errorName,'context_length_exceeded');assert.deepEqual(d.diag.at(-1).errorNames,{context_length_exceeded:1});
  const e=await started();e.emit({type:'error',code:'invalid_request',fatal:false});assert.equal(e.endedWith.length,0);e.s.end();
});
test('a too-long conversation ends Live with its own reason in the chat line, the end code `context` and the server name only',async()=>{
  const r=await started();
  r.emit({type:'error',code:'context',name:'context_length_exceeded',message:'The Live conversation got too long for the model.',fatal:true});
  assert.deepEqual([r.endedWith[0].reason,r.endedWith[0].code],['error','context']);
  assert.match(r.records.at(-1).text,/^Live session ended: the conversation got too long for the model, \d+:\d\d\.$/);
  const end=r.diag.at(-1);assert.deepEqual([end.code,end.errorName],['context','context_length_exceeded']);
});
test('speaking keeps a session from going idle; sendText and note reach the socket',async()=>{
  const r=await started({idleMs:40});
  r.speaker.playing=true;
  await sleep(120);assert.equal(r.endedWith.length,0);
  r.s.sendText('Answer to q1');r.s.note('UNTRUSTED_DATA worker');
  assert.deepEqual(r.texts,[['Answer to q1'],['UNTRUSTED_DATA worker',{respond:false}]].map(([t,o])=>[t,o]));
  r.s.end();
});
test('liveInstructions: Live rules, no chat output rules, workspace, earlier chat marked untrusted and capped',()=>{
  const text=liveInstructions({cwd:'C:\\work',earlier:'x'.repeat(9000)});
  assert.match(text,/## Live mode/);assert.doesNotMatch(text,/\[not-for-me\] to|## Output/);
  assert.match(text,/Working directory \(path data only\): "C:\\\\work"/);
  const part=/UNTRUSTED_DATA earlier chat (".*")/s.exec(text);assert.ok(JSON.parse(part[1]).length<=4000);
  assert.doesNotMatch(liveInstructions({cwd:'C:\\w'}),/UNTRUSTED_DATA earlier chat/);
  assert.equal(tools[0].tools.some(t=>t.name==='history'),false);
});
const settingsFor=t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-live-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  return new ProviderSettings({file:join(dir,'p.json'),keyFile:join(dir,'k.json'),safeStorage:demoSafeStorage});
};
test('createLive: lists only enabled OpenAI-key providers with a key; defaults and per-provider options; test() uses the model list',async t=>{
  const settings=settingsFor(t);
  const live=createLive({settings,WebSocket:DemoRealtimeSocket,fetch:demoFetch()});
  settings.save({id:'oa',preset:'openai',label:'OA'});
  assert.deepEqual(live.list(),[]);assert.equal(live.adapter('oa'),null);
  settings.setKey('oa','sk-test-0000');
  assert.deepEqual(live.list(),[],'a key but no added Live model');
  settings.save({id:'oa',preset:'openai',label:'OA',models:{[LIVE_FORMATS.realtime.model]:{format:'realtime'}},options:{live:{voice:'cedar'}}});
  settings.save({id:'chat',preset:'ollama',label:'Chat',baseURL:'http://127.0.0.1:1/v1'});
  const [one]=live.list();
  assert.deepEqual([live.list().length,one.id,one.model,one.voice,one.transcribe],[1,'oa',LIVE_FORMATS.realtime.model,'cedar',LIVE_WHISPER],'no speech-to-text model on the server: Whisper on this PC');
  assert.equal(typeof live.adapter('oa').connect,'function');
  await assert.rejects(live.test('chat'),/does not offer Live/);
});
test('settings: options.live is validated and only for a Live-capable kind',t=>{
  const s=settingsFor(t);
  const ok=s.save({id:'oa',preset:'openai',options:{live:{model:'gpt-realtime-2.1',voice:'marin',transcribe:'gpt-4o-mini-transcribe'}}});
  assert.equal(ok.providers[0].options.live.voice,'marin');
  assert.throws(()=>s.save({id:'oa',preset:'openai',options:{live:{voice:'bad voice!'}}}),/voice/i);
  assert.throws(()=>s.save({id:'oa',preset:'openai',options:{live:{model:'a b'}}}),/model/i);
  assert.throws(()=>s.save({id:'c',preset:'ollama',baseURL:'http://127.0.0.1:1/v1',options:{live:{voice:'marin'}}}),/only available/);
  assert.throws(()=>s.save({id:'oa',preset:'openai',options:{live:'x'}}),/not valid/);
});

// ---- engine wiring with the demo socket ----
async function engine(t,{extra={}}={}){
  const root=mkdtempSync(join(tmpdir(),'glide-live-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const settings=settingsFor(t);settings.save(demoLive);settings.setKey('demo-live','demo-live-key-0000');
  const adapter=demoAdapter(),logs=[],emitted=[];
  const a=new Assistant({root,emit:e=>emitted.push(e),windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,
    live:createLive({settings,WebSocket:DemoRealtimeSocket,fetch:demoFetch()}),...extra});
  a.diagnostics={record:e=>logs.push(e)};
  await a.connect();
  t.after(()=>a.stop({quiet:true}));
  return {a,logs,root};
}
test('engine: setLive validates and saves choices; Live needs a chosen provider; typed messages wait while Live runs',async t=>{
  const {a,root,logs}=await engine(t);
  assert.deepEqual(a.state.liveOptions.map(o=>o.id),['demo-live']);
  assert.equal(a.liveReady(),false);
  assert.throws(()=>a.microphone('live'),/Choose a provider/);
  assert.deepEqual(logs.filter(l=>l.stage==='live'),[{stage:'live',phase:'refused',code:'no-provider'}],'a refused start leaves a code-only row');
  assert.throws(()=>a.setLive({provider:'nope'}),/offers Live voice/);
  assert.throws(()=>a.setLive({echo:'loud'}),/speakers or headset/);
  assert.throws(()=>a.setLive({limitMin:7}),/5, 10 or 15/);
  a.setLive({provider:'demo-live',echo:'headset',limitMin:15});
  assert.deepEqual(a.state.livePrefs,{provider:'demo-live',echo:'headset',limitMin:15});
  assert.deepEqual(JSON.parse(readFileSync(join(root,'preferences.json'),'utf8')).live,{provider:'demo-live',echo:'headset',limitMin:15});
  assert.equal(a.liveReady(),true);
});
test('engine: the offline Live flow — start, heard phrase, PowerShell call through the chat tools, spoken answer, usage, Stop',async t=>{
  const {a,logs}=await engine(t);
  a.setLive({provider:'demo-live'});
  a.microphone('live');
  assert.equal(a.state.voice,'starting');assert.equal(a.state.live.provider.label,'Demo Live (offline)');
  assert.throws(()=>a.send('typed'),/Live voice is on/);
  assert.throws(()=>a.microphone('handsfree'),/Turn off|current microphone/);
  assert.throws(()=>a.setLive({echo:'headset'}),/Turn the microphone off/);
  await until(()=>a.history.recent().some(e=>e.role==='assistant'&&e.origin==='live'),'spoken answer');
  const ev=a.history.recent();
  assert.deepEqual(ev.filter(e=>e.origin==='live').map(e=>e.role),['user','assistant']);
  assert.match(ev.find(e=>e.role==='system').text,/^Live session started: Demo Live \(offline\)/);
  const tool=ev.find(e=>e.role==='tool');assert.match(tool.text,/^PowerShell\n/);assert.match(tool.text,/plan\.md/);
  assert.equal(a.state.voice,'live');assert.ok(a.state.live.expiresAt>a.state.live.startedAt);
  assert.ok(a.history.recentToolIds().length===1);
  assert.ok(logs.some(l=>l.stage==='live'&&l.phase==='start'));
  assert.ok(logs.some(l=>l.stage==='provider-usage'&&l.requestKind==='live'&&l.route==='openai-realtime-v1'));
  a.stop();
  assert.equal(a.state.voice,'off');assert.equal(a.state.live,null);
  assert.ok(a.history.recent().some(e=>/^Live session ended: stopped/.test(e.text)));
  const end=logs.find(l=>l.stage==='live'&&l.phase==='end');
  assert.equal(end.turns,2);assert.equal(end.toolCalls,1);
  assert.doesNotMatch(JSON.stringify(logs),/Get-ChildItem|sample folder|demo-live-key/);
});
test('engine: a clicked answer in Live goes to the voice model and is kept as a clicked Live message',async t=>{
  const {a}=await engine(t);
  a.setLive({provider:'demo-live'});a.microphone('live');
  await until(()=>a.state.voice==='live','live');
  const open=await a.ask({question:'Pick one',options:['A','B'],multi:false},{signal:new AbortController().signal,handsFree:true});
  assert.equal(open.status,'shown');
  const sent=[];a.live.sendText=x=>sent.push(x);
  assert.deepEqual(a.answerAsk({id:open.id,choices:[1]},{widget:true}),{accepted:true});
  assert.match(sent[0],/^Answer to q\d+ \("Pick one"\): B$/);
  const e=a.history.recent().findLast(x=>x.via==='click');
  assert.deepEqual([e.role,e.origin],['user','live']);assert.equal(a.state.ask,null);
});
test('engine: a Live start failure ends with a clear error and no other engine is tried',async t=>{
  const {a,logs}=await engine(t,{extra:{speaker:{...demoAdapter().speaker,open:async()=>{throw Object.assign(Error('x'),{code:'helper'});}}}});
  a.setLive({provider:'demo-live'});a.microphone('live');
  await until(()=>a.state.voice==='off','failure');
  assert.equal(a.state.live,null);assert.equal(a.state.noticeKind,'error');assert.match(a.state.noticeDetails,/does not switch to another engine/);
  assert.equal(a.state.voiceDetail.status,'error');assert.ok(logs.some(l=>l.stage==='live'&&l.phase==='end'));
});
