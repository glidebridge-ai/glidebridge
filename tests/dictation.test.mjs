// Main-app dictation, record first, then convert: Voice.record / splitRecording / transcribeRecording and the engine recorder
// (microphone('dictate'), dictationAdd, dictationCancel). Fake microphone child, fake decoders and a fake speech server only.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setTimeout as sleep} from 'node:timers/promises';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Voice,splitRecording,DICTATION_LIMIT_MS} from '../app/voice.mjs';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {SttError} from '../app/stt.mjs';

const FRAME=3200;
const block=rms=>{const frame=Buffer.alloc(FRAME);for(let i=0;i<FRAME;i+=2)frame.writeInt16LE(i%4?rms:-rms,i);return frame;};
const audio=list=>Buffer.concat(list.flatMap(([rms,n])=>Array.from({length:n},()=>block(rms))));
const child=()=>Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true;}});
const tick=()=>new Promise(r=>setImmediate(r));
async function until(check,what){for(let i=0;i<2000;i++){if(check())return;await sleep(1);}throw Error('Timed out: '+what);}
const fixtureVoice=extra=>new Voice({nativeDir:'/fixture',verify:async()=>{},check:async()=>{},...extra});

// ---- splitRecording: pieces of at most 20 s, cut at a quiet frame, silence skipped ----
test('splitRecording: no piece is over 640000 bytes, a cut lands on the quietest frame, silence and very short sounds are not decoded',()=>{
  // 65 s of speech with one quiet frame at 17 s: the first piece ends right after it.
  const pcm=audio([[1500,170],[0,1],[1500,479]]);
  const pieces=splitRecording(pcm);
  assert.ok(pieces.every(p=>p.length<=640000&&p.length%FRAME===0));
  assert.equal(pieces[0].length,171*FRAME,'the cut is after the quiet frame');
  assert.equal(pieces.reduce((n,p)=>n+p.length,0),pcm.length,'nothing is lost between pieces');
  assert.deepEqual(splitRecording(audio([[0,300]])),[],'silence');
  assert.deepEqual(splitRecording(audio([[0,50],[1500,3],[0,50]])),[],'under 400 ms of sound');
  assert.equal(splitRecording(audio([[0,50],[1500,4],[0,50]])).length,1);
  // A silent middle piece is skipped; the two spoken pieces stay.
  const gap=splitRecording(audio([[1500,200],[0,200],[1500,100]]));
  assert.equal(gap.length,2);
});

// ---- Voice.record: the microphone into memory ----
test('Voice.record keeps every frame until the signal aborts, then returns the whole buffer; levels go to onStatus',async()=>{
  const c=child(),ctrl=new AbortController(),levels=[];let ready=0;
  const v=fixtureVoice({launch:()=>c});
  const run=v.record({signal:ctrl.signal,onReady:()=>ready++,onStatus:s=>{if(s.status==='audio')levels.push(s.level);}});
  await sleep(1);
  c.stdout.write(Buffer.from('GBMIC01\n'));
  for(let i=0;i<5;i++)c.stdout.write(block(i?900:0));
  await until(()=>levels.length===5,'five frames');
  assert.equal(ready,1);assert.equal(levels[0],0);assert.ok(levels[1]>0);
  ctrl.abort();
  const {pcm,reason}=await run;
  assert.equal(pcm.length,5*FRAME);assert.equal(reason,undefined);
  assert.equal(pcm.readInt16LE(FRAME),-900,'the copy is kept although capture zeroes its own frame');
  assert.ok(c.killed);
  // The duration is never above the dictation limit.
  let asked;v.capture=async o=>{asked=o.duration;o.onFrame(block(1));return 'expired';};
  const capped=await v.record({signal:new AbortController().signal,duration:DICTATION_LIMIT_MS*9});
  assert.equal(asked,DICTATION_LIMIT_MS);assert.equal(capped.reason,'expired');assert.equal(capped.pcm.length,FRAME);
});

// ---- Voice.transcribeRecording: one recording, piece by piece ----
test('transcribeRecording: the resident decoder gets each piece once (never over 640000 bytes) and the texts are joined in order',async()=>{
  const sizes=[],progress=[];let opened;
  const v=fixtureVoice({resident:async o=>{opened=o;return {decode:async pcm=>{sizes.push(pcm.length);return 'part '+sizes.length;}};}});
  const pcm=audio([[1500,450]]);
  const text=await v.transcribeRecording({pcm,signal:new AbortController().signal,culture:'en',onProgress:p=>progress.push(p)});
  assert.equal(text,'part 1 part 2 part 3');
  assert.equal(sizes.length,3);assert.ok(sizes.every(n=>n<=640000));assert.equal(sizes.reduce((a,b)=>a+b),pcm.length);
  assert.deepEqual(progress,[{done:0,total:3},{done:1,total:3},{done:2,total:3}]);
  assert.equal(opened.culture,'en');assert.equal(opened.model,'');assert.ok(opened.signal.aborted,'the decoder is closed after the last piece');
  assert.equal(await v.transcribeRecording({pcm:audio([[0,100]]),signal:new AbortController().signal}),'','silence: no decode');
  assert.equal(sizes.length,3);
});
test('transcribeRecording: no resident decoder means the CLI; runtime and cpu stop it; missing files are "model"; bad language is refused',async()=>{
  const cli=[];
  const v=fixtureVoice({resident:async()=>{throw Object.assign(Error('x'),{code:'helper'});},recognize:async o=>{cli.push(o);return 'from cli';}});
  assert.equal(await v.transcribeRecording({pcm:audio([[1500,10]]),signal:new AbortController().signal,model:'C:\\m\\ggml-large-v3-turbo.bin',tuning:{strategy:'greedy'}}),'from cli');
  assert.equal(cli.length,1);assert.equal(cli[0].strategy,'greedy');
  for(const code of ['runtime','cpu'])
    await assert.rejects(fixtureVoice({resident:async()=>{throw Object.assign(Error('x'),{code});}}).transcribeRecording({pcm:audio([[1500,10]]),signal:new AbortController().signal}),{code});
  await assert.rejects(fixtureVoice({check:async()=>{throw Error('gone');}}).transcribeRecording({pcm:audio([[1500,10]]),signal:new AbortController().signal}),{code:'model'});
  await assert.rejects(v.transcribeRecording({pcm:audio([[1500,10]]),signal:new AbortController().signal,culture:'de'}),{code:'language'});
  // A decoder that fails mid-way: no partial text, the helper error.
  let n=0;
  const broken=fixtureVoice({resident:async()=>({decode:async()=>{if(++n===2)throw Object.assign(Error('x'),{code:'helper'});return 'ok';}})});
  await assert.rejects(broken.transcribeRecording({pcm:audio([[1500,450]]),signal:new AbortController().signal}),{code:'helper'});
});
test('transcribeRecording with a speech server: each piece goes there, its error is passed on, nothing local runs; an abort returns ""',async()=>{
  const sent=[];
  const v=fixtureVoice({verify:async()=>{throw Error('local Whisper must not be checked');},resident:async()=>{throw Error('no local decoder');}});
  const stt={transcribe:async(pcm,{language})=>{sent.push([pcm.length,language]);return 'cloud '+sent.length;}};
  assert.equal(await v.transcribeRecording({pcm:audio([[1500,250]]),signal:new AbortController().signal,culture:'fa',stt}),'cloud 1 cloud 2');
  assert.ok(sent.every(([n,l])=>n<=640000&&l==='fa'));
  const err=Object.assign(Error('Server refused the audio.'),{code:'auth',stt:true});
  await assert.rejects(v.transcribeRecording({pcm:audio([[1500,10]]),signal:new AbortController().signal,stt:{transcribe:async()=>{throw err;}}}),e=>e===err);
  const ctrl=new AbortController();
  const slow={transcribe:async()=>{ctrl.abort();return 'late';}};
  assert.equal(await v.transcribeRecording({pcm:audio([[1500,450]]),signal:ctrl.signal,stt:slow}),'');
});

// ---- The engine recorder ----
function recorder(t,{text='Hello from the recording.',fail=null}={}){
  const root=mkdtempSync(join(tmpdir(),'glide-dictation-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const adapter=demoAdapter(),events=[],f={events,records:[],converts:[],text,fail};
  f.voice={
    record(o){
      const r={o,frames:[block(1200),block(1300)],end:null};f.records.push(r);
      return new Promise((resolve,reject)=>{
        r.end=reason=>resolve({pcm:Buffer.concat(r.frames),reason});r.fail=reject;
        o.signal.addEventListener('abort',()=>resolve({pcm:Buffer.concat(r.frames)}),{once:true});
        setImmediate(()=>{if(!o.signal.aborted)o.onReady(Date.now()+DICTATION_LIMIT_MS);});
      });
    },
    async transcribeRecording(o){
      f.converts.push(o);
      if(f.hold)await f.hold(o);
      if(f.fail)throw f.fail;
      return o.signal.aborted?'':f.text;
    },
    start(o){f.started=o;o.onReady(o.culture);return new Promise(r=>o.signal.addEventListener('abort',r,{once:true}));}
  };
  f.a=new Assistant({root,emit:e=>events.push(e),voice:f.voice,provider:adapter.provider,windows:adapter.windows});
  t.after(()=>f.a.stop({quiet:true}));
  f.dictated=()=>events.filter(e=>e.type==='dictation').map(e=>e.text);
  return f;
}
const recording=async f=>{f.a.microphone('dictate');await until(()=>f.a.state.voice==='dictate','recording');};

test('dictate records first: no speech engine runs while recording; Add converts the whole buffer once and appends one text',async t=>{
  const f=recorder(t);
  f.a.microphone('dictate');
  assert.equal(f.a.state.voice,'starting');assert.equal(f.a.state.voiceDetail.dictation,true);
  await assert.rejects(f.a.dictationAdd(),/Wait for the microphone/);
  await until(()=>f.a.state.voice==='dictate','recording');
  assert.equal(f.started,undefined,'the phrase recognizer is not used');
  assert.equal(f.a.state.voiceDetail.status,'recording');assert.ok(Number.isFinite(f.a.state.voiceDetail.startedAt));
  f.records[0].o.onStatus({status:'audio',level:37});
  assert.equal(f.a.state.voiceDetail.level,37);
  assert.ok(f.events.some(e=>e.type==='voice'&&e.detail.level===37&&e.detail.status==='recording'));
  const add=f.a.dictationAdd();
  assert.equal(f.a.state.voiceDetail.status,'transcribing');assert.ok(f.records[0].o.signal.aborted,'Add stops the microphone first');
  await assert.rejects(f.a.dictationAdd(),/already being turned into text/);
  assert.deepEqual(await add,{added:true});
  assert.equal(f.converts.length,1);assert.equal(f.converts[0].pcm.length,2*FRAME,'the whole recording, once');
  assert.equal(f.converts[0].stt,null);assert.equal(f.converts[0].model,null);assert.equal(f.converts[0].culture,'auto');
  assert.ok(f.converts[0].pcm.every(b=>b===0),'the audio is zeroed after the conversion');
  assert.deepEqual(f.dictated(),['Hello from the recording.']);
  assert.equal(f.a.state.voice,'off');assert.equal(f.a.messages.length,0,'nothing is sent');
  // Record again to add more.
  f.text='And a second part.';
  await recording(f);
  assert.deepEqual(await f.a.dictationAdd(),{added:true});
  assert.deepEqual(f.dictated(),['Hello from the recording.','And a second part.']);
});
test('Cancel and Stop discard the recording; Cancel never stops hands-free; Stop during converting drops the late text',async t=>{
  const f=recorder(t);
  await recording(f);
  assert.deepEqual(f.a.dictationCancel(),{cancelled:true});
  assert.ok(f.records[0].o.signal.aborted);assert.equal(f.a.state.voice,'off');assert.equal(f.converts.length,0);assert.equal(f.a.dictation,null);
  await recording(f);
  f.a.stop({quiet:true});
  assert.ok(f.records[1].o.signal.aborted);assert.equal(f.a.state.voice,'off');assert.equal(f.converts.length,0);
  await assert.rejects(f.a.dictationAdd(),/Start a recording first/);
  // Stop while converting: the conversion is cancelled and nothing is added.
  await recording(f);
  let release;f.hold=()=>new Promise(r=>release=r);
  const add=f.a.dictationAdd();
  await until(()=>f.converts.length===1,'converting');
  f.a.stop({quiet:true});assert.ok(f.converts[0].signal.aborted);
  release();
  assert.deepEqual(await add,{added:false});assert.deepEqual(f.dictated(),[]);
  f.hold=null;
  // Cancel is only for dictation.
  await f.a.connect();
  f.a.microphone('handsfree',{firstScreenshot:true});await tick();
  assert.equal(f.a.state.voice,'handsfree');
  assert.deepEqual(f.a.dictationCancel(),{cancelled:false});assert.equal(f.a.state.voice,'handsfree');
});
test('the time limit stops the microphone but keeps the recording for Add; an empty result or an error adds nothing',async t=>{
  const f=recorder(t);
  await recording(f);
  f.records[0].end('expired');
  await until(()=>f.a.state.voiceDetail.status==='recorded','recorded');
  assert.equal(f.a.state.voice,'dictate');assert.match(f.a.state.notice,/Recording stopped at 5 minutes/);
  assert.throws(()=>f.a.microphone('dictate'),/Turn off the current microphone mode first/,'the kept recording still holds the microphone mode');
  assert.deepEqual(await f.a.dictationAdd(),{added:true});assert.equal(f.converts[0].pcm.length,2*FRAME);
  f.text='';
  await recording(f);
  assert.deepEqual(await f.a.dictationAdd(),{added:false});
  assert.match(f.a.state.notice,/No speech was found/);assert.equal(f.dictated().length,1);assert.equal(f.a.state.voice,'off');
  f.fail=Object.assign(Error('The local Whisper speech helper stopped.'),{code:'helper'});
  await recording(f);
  assert.deepEqual(await f.a.dictationAdd(),{added:false});
  assert.equal(f.a.state.voice,'off');assert.equal(f.a.state.voiceDetail.status,'error');assert.equal(f.a.state.voiceDetail.dictation,true);
  assert.match(f.a.state.notice,/speech helper stopped/);assert.equal(f.dictated().length,1);
  // A microphone failure while recording: the recording is gone, the mic is off.
  f.fail=null;
  await recording(f);
  f.records.at(-1).fail(Object.assign(Error('Could not open the default Windows microphone.'),{code:'microphone'}));
  await until(()=>f.a.state.voice==='off','mic failure');
  assert.equal(f.a.state.voiceDetail.code,'microphone');assert.equal(f.a.dictation,null);
});
test('a recording holds the microphone: hands-free, Live, the speech engine and the language cannot change until Add or Cancel',async t=>{
  const f=recorder(t);
  await f.a.connect();
  await recording(f);
  assert.throws(()=>f.a.microphone('handsfree',{firstScreenshot:true}),/Turn off the current microphone mode first/);
  assert.throws(()=>f.a.microphone('dictate'),/Turn off the current microphone mode first/);
  assert.throws(()=>f.a.microphone('live'));
  assert.throws(()=>f.a.setSttProvider('whisper'),/Stop the microphone/);
  assert.throws(()=>f.a.setVoiceLanguage('en'),/Stop dictation/);
  f.a.dictationCancel();
  f.a.microphone('handsfree',{firstScreenshot:true});await tick();
  assert.equal(f.a.state.voice,'handsfree','hands-free starts as before once the recording is gone');
});
// The user's case: a speech-to-text model that is not deployed (HTTP 404). An error notice, never an empty success or "No speech was found".
const notDeployed=()=>new SttError('bad-response','The model "gpt-4o-transcribe" was not found on Azure (HTTP 404). Check that it is deployed there and takes audio files.',{status:404});
test('a speech server error on Add is shown as "Speech-to-text failed" and nothing is added; the same error twice is shown twice',async t=>{
  const f=recorder(t);
  f.fail=notDeployed();
  await recording(f);
  assert.deepEqual(await f.a.dictationAdd(),{added:false});
  assert.equal(f.a.state.notice,'Speech-to-text failed: The model "gpt-4o-transcribe" was not found on Azure (HTTP 404). Check that it is deployed there and takes audio files. Nothing was added.');
  assert.equal(f.a.state.noticeKind,'error');assert.doesNotMatch(f.a.state.notice,/No speech was found/);
  assert.equal(f.a.state.voice,'off');assert.equal(f.a.state.voiceDetail.status,'error');assert.deepEqual(f.dictated(),[]);
  const seq=f.a.state.noticeSeq;
  await recording(f);
  await f.a.dictationAdd();
  assert.equal(f.a.state.noticeSeq,seq+1,'a new number, so the page shows the same text again after Dismiss');
});
test('hands-free: a speech server error stops the microphone with "Speech-to-text failed" in the notice and in the voice detail (widget)',async t=>{
  const f=recorder(t);
  await f.a.connect();
  f.voice.start=async o=>{o.onReady(o.culture);await tick();throw notDeployed();};
  f.a.microphone('handsfree',{firstScreenshot:true});
  await until(()=>f.a.state.voice==='off','hands-free stopped');
  assert.match(f.a.state.notice,/^Speech-to-text failed: The model "gpt-4o-transcribe" was not found/);assert.equal(f.a.state.noticeKind,'error');
  assert.equal(f.a.state.voiceDetail.status,'error');assert.equal(f.a.state.voiceDetail.message,f.a.state.notice);
});
test('a selected speech server that is switched off before Add refuses and discards the recording (no switch to Whisper)',async t=>{
  const f=recorder(t);
  await recording(f);
  f.a.state.sttProvider='server/whisper-1';
  await assert.rejects(f.a.dictationAdd(),/speech-to-text model is off|not available/);
  assert.equal(f.a.state.voice,'off');assert.equal(f.converts.length,0);
});
