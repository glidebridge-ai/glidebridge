// #15 optional spoken replies: text shaping, GBTTS01 protocol, microphone gate and engine flow.
// No real PowerShell, SAPI or sound; the passive WAV check is described in docs/TESTING.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {SpeechOut,spokenText,speechLanguage,SPOKEN_CHARS} from '../app/speech-out.mjs';
import {Voice,OUTPUT_TAIL_MS} from '../app/voice.mjs';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';

const child=()=>Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true;this.emit('close',1);}});
const lines=c=>{const seen=[];c.stdin.on('data',d=>seen.push(...String(d).split('\n').filter(Boolean)));return seen;};
const block=rms=>{const f=Buffer.alloc(3200);for(let i=0;i<3200;i+=2)f.writeInt16LE(i%4?rms:-rms,i);return f;};
async function until(check,what){for(let i=0;i<2000;i++){if(check())return;await tick();}throw Error('Timed out: '+what);}

test('spokenText: no code, links, images or Markdown marks; capped at a sentence end',()=>{
  assert.equal(spokenText('## Done\n**Saved** [the file](https://x.test/a) and ran `npm test`.\n```js\nsecret()\n```\n- See https://x.test/b ![p](data:x)'),
    'Done Saved the file and ran npm test. See');
  const long='The first sentence of this reply is long enough to keep. '+'Word '.repeat(80);
  assert.equal(spokenText(long),'The first sentence of this reply is long enough to keep.');
  assert.ok(spokenText('Short. '+'Word '.repeat(80)).endsWith('Word…'),'a very short first sentence is not the whole reply');
  const words='word '.repeat(100),cut=spokenText(words);
  assert.ok(cut.length<=SPOKEN_CHARS+1&&cut.endsWith('…'));
  assert.equal(SPOKEN_CHARS,250);
  assert.equal(speechLanguage('Opened Notepad.'),'en');
  assert.equal(speechLanguage('سلام، فایل Notepad باز شد.'),'fa');
  assert.equal(speechLanguage('123 …'),null);
});
test('SpeechOut: constructing starts nothing; GBTTS01 boot, speak, no-voice, cancel and close',async()=>{
  let launched=0,c,env;
  const out=new SpeechOut({nativeDir:'/n',launch:(_h,_a,o)=>{launched++;env=o.env;c=child();return c;}});
  assert.equal(launched,0,'no process before open or speak');
  out.close();assert.equal(launched,0,'close without a process is safe');
  const opening=out.open();const sent=lines(c);
  assert.equal(env.GLIDE_SPEAK_SOURCE,join('/n','Speak.cs'));assert.equal(env.GLIDE_SPEAK_WAV,undefined);
  c.stdout.write('GBTTS01 en\n');
  assert.deepEqual((await opening).langs,['en']);
  const first=out.speak('Hello there.',{lang:'en'});await until(()=>sent.length===1,'speak line');
  const [kind,id,lang,b64]=sent[0].split(' ');
  assert.deepEqual([kind,lang,Buffer.from(b64,'base64').toString('utf8')],['S','en','Hello there.']);
  c.stdout.write('B '+id+'\nE '+id+'\n');
  assert.equal(await first,'done');
  const fa=out.speak('سلام',{lang:'fa'});await until(()=>sent.length===2,'fa line');
  c.stdout.write('N '+sent[1].split(' ')[1]+'\n');assert.equal(await fa,'no-voice');
  const long=out.speak('A long reply.',{lang:'en'});await until(()=>sent.length===3,'long line');
  const cancelling=out.cancel();await until(()=>sent.length===4,'cancel line');
  assert.equal(sent[3],'C');
  c.stdout.write('X '+sent[2].split(' ')[1]+'\n');
  await cancelling;assert.equal(await long,'cancelled');
  const cut=out.speak('Cut by close.',{lang:'en'});await until(()=>sent.length===5,'last line');
  out.close();assert.equal(await cut,'cancelled');assert.equal(c.killed,true);
  assert.equal(launched,1,'one resident process for the run');
});
test('SpeechOut: a child that ignores cancel is killed; a bad first line fails the start',async()=>{
  let c;const out=new SpeechOut({nativeDir:'/n',cancelTimeout:5,launch:()=>(c=child())});
  const opening=out.open();c.stdout.write('GBTTS01 en\n');await opening;
  const said=out.speak('Hi.',{lang:'en'});await tick();await tick();
  await out.cancel();assert.equal(await said,'cancelled');assert.equal(c.killed,true);
  const bad=new SpeechOut({nativeDir:'/n',launch:()=>(c=child())});
  const failed=bad.open();c.stdout.write('HELLO\n');
  await assert.rejects(failed,{code:'bad-response'});
  assert.equal(bad.child,null,'the failed child is dropped; the next speak starts a fresh one');
});
test('Voice gate: frames heard while muted and in the tail never become a phrase',async t=>{
  const c=child(),ctrl=new AbortController(),texts=[];
  const v=new Voice({nativeDir:'/fixture',launch:()=>c,verify:async()=>{},check:async()=>{},cores:()=>8,
    resident:async()=>({decode:async()=>'heard'})});
  const done=v.start({signal:ctrl.signal,handsFree:true,onText:x=>texts.push(x),onStatus:()=>{}});
  t.after(async()=>{ctrl.abort();await done.catch(()=>{});});
  await tick();c.stdout.write(Buffer.from('GBMIC01\n'));
  // Speech starts, then the reply begins speaking mid-phrase: the partial phrase is dropped.
  for(let i=0;i<5;i++)c.stdout.write(block(1200));
  v.mute(true);
  for(let i=0;i<8;i++)c.stdout.write(block(1200));
  for(let i=0;i<10;i++)c.stdout.write(block(0));
  await tick();await tick();
  assert.deepEqual(texts,[],'own voice and the cut phrase are not sent');
  v.mute(false);
  assert.ok(v.mutedUntil>Date.now()&&v.mutedUntil<=Date.now()+OUTPUT_TAIL_MS,'tail after output ends');
  for(let i=0;i<8;i++)c.stdout.write(block(1200));
  for(let i=0;i<10;i++)c.stdout.write(block(0));
  await tick();await tick();
  assert.deepEqual(texts,[],'echo inside the tail is ignored');
  v.mutedUntil=0;
  for(let i=0;i<8;i++)c.stdout.write(block(1200));
  for(let i=0;i<10;i++)c.stdout.write(block(0));
  await until(()=>texts.length===1,'phrase after the gate');
  assert.deepEqual(texts,['heard']);
});

function fakeOut(){
  const log=[];let finish=null;
  return {log,end:r=>finish?.(r),
    async open(){log.push('open');return {langs:['en'],startMs:5};},
    speak(text,{lang}){log.push(['speak',text,lang]);return new Promise(r=>{finish=r;});},
    cancel(){log.push('cancel');finish?.('cancelled');},close(){log.push('close');finish?.('cancelled');}};
}
async function fixture(t,{prefs,reply='**Done.** Opened [Notepad](https://x.test).'}={}){
  const root=mkdtempSync(join(tmpdir(),'glide-speak-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  if(prefs)writeFileSync(join(root,'preferences.json'),JSON.stringify(prefs));
  const adapter=demoAdapter(),out=fakeOut(),mutes=[],logs=[];let voice;
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,speechOut:out,
    provider:{...adapter.provider,run:async()=>({text:reply,calls:[]})},
    voice:{mute:on=>mutes.push(on),async start(o){voice=o;o.onReady(o.culture);await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}));}}});
  a.diagnostics={record:e=>logs.push(e)};
  await a.connect();
  t.after(()=>a.stop({quiet:true}));
  return {a,out,mutes,logs,root,get voice(){return voice;}};
}
test('engine: off by default — hands-free replies start no speech helper and no gate',async t=>{
  const f=await fixture(t);
  assert.equal(f.a.snapshot().spokenReplies,false);
  f.a.microphone('handsfree',{firstScreenshot:true});await tick();
  f.voice.onText('Open Notepad.');await f.a.pending;
  assert.deepEqual(f.out.log.filter(x=>x!=='close'),[],'only the harmless close at the end of hands-free');
  assert.deepEqual(f.mutes,[]);
  f.a.persist();
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(f.root,'preferences.json'),'utf8')),'spokenReplies'),false);
});
test('engine: on — opens with hands-free, speaks the short reply with the gate, Stop cuts it',async t=>{
  const f=await fixture(t,{prefs:{spokenReplies:true}});
  assert.equal(f.a.snapshot().spokenReplies,true);
  f.a.send('typed in chat');await f.a.pending;
  assert.equal(f.out.log.filter(x=>x[0]==='speak').length,0,'chat replies are never spoken');
  f.out.log.splice(0);
  f.a.microphone('handsfree',{firstScreenshot:true});await tick();await tick();
  assert.equal(f.out.log[0],'open','the helper starts with hands-free');
  f.voice.onText('Open Notepad.');await f.a.pending;
  await until(()=>f.out.log.some(x=>x[0]==='speak'),'speak');
  assert.deepEqual(f.out.log.find(x=>x[0]==='speak'),['speak','Done. Opened Notepad.','en']);
  assert.deepEqual(f.mutes,[true]);assert.equal(f.a.snapshot().speaking,true);
  f.a.stop();
  assert.equal(f.a.snapshot().speaking,false);assert.deepEqual(f.mutes,[true,false]);
  assert.ok(f.out.log.includes('cancel')&&f.out.log.includes('close'),'Stop cancels and ends the helper');
  await tick();await tick();
  assert.ok(f.logs.some(e=>e.stage==='speech-out'&&e.code==='aborted'));
});
test('engine: a finished reply lifts the gate; a new phrase cuts speech; turning the setting off closes the helper',async t=>{
  const f=await fixture(t,{prefs:{spokenReplies:true}});
  f.a.microphone('handsfree',{firstScreenshot:true});await tick();
  f.voice.onText('First.');await f.a.pending;
  await until(()=>f.mutes.length===1,'gate on');
  f.out.end('done');await tick();await tick();
  assert.deepEqual(f.mutes,[true,false]);assert.equal(f.a.snapshot().speaking,false);
  assert.ok(f.logs.some(e=>e.stage==='speech-out'&&e.code===undefined));
  f.voice.onText('Second.');await f.a.pending;
  await until(()=>f.mutes.length===3,'gate on again');
  f.voice.onText('Third, a new phrase.');
  assert.equal(f.a.snapshot().speaking,false,'a new message cuts the reply');
  assert.ok(f.out.log.includes('cancel'));
  await f.a.pending;
  f.a.setSpokenReplies(false);
  assert.equal(f.a.snapshot().speaking,false);assert.ok(f.out.log.at(-1)==='close');
  assert.throws(()=>f.a.setSpokenReplies('yes'),/Invalid toggle/);
  f.a.setSpokenReplies(true);
  assert.equal(JSON.parse(readFileSync(join(f.root,'preferences.json'),'utf8')).spokenReplies,true);
});
test('engine: nothing is spoken while a new phrase is being heard, or for text with no letters',async t=>{
  const f=await fixture(t,{prefs:{spokenReplies:true},reply:'42 …'});
  f.a.microphone('handsfree',{firstScreenshot:true});await tick();
  f.voice.onText('Count.');await f.a.pending;await tick();
  assert.equal(f.out.log.filter(x=>x[0]==='speak').length,0);
  f.a.state.voiceDetail={status:'speech'};
  await f.a.speakReply('Hello.');
  assert.equal(f.out.log.filter(x=>x[0]==='speak').length,0);
});
test('demo speech stand-in: silent, cancellable, English only',async()=>{
  const {speechOut}=demoAdapter();
  assert.equal(await speechOut.speak('Hi.',{lang:'fa'}),'no-voice');
  const said=speechOut.speak('A reply.',{lang:'en'});speechOut.cancel();
  assert.equal(await said,'cancelled');
});
