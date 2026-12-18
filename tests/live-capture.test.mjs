// #19 Voice.capture: raw 16 kHz frames for Live, with the same mic lock and mute gate as dictation. Fake child, no microphone.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {Voice} from '../app/voice.mjs';
import {Diagnostics} from '../app/diag.mjs';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

const mic=()=>Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill(){this.killed=true;}});
const frame=v=>{const b=Buffer.alloc(3200);for(let i=0;i<3200;i+=2)b.writeInt16LE(v,i);return b;};

test('capture: raw frames go to onFrame, the mute gate zeroes and drops them, a second capture is refused, abort ends it',async()=>{
  const source=mic(),c=new AbortController(),frames=[],events=[],levels=[];
  const voice=new Voice({nativeDir:'/n',verify:async()=>{},check:async()=>{},launch:()=>source});
  const run=voice.capture({signal:c.signal,duration:60000,onReady:()=>events.push('ready'),onFrame:f=>frames.push(Buffer.from(f)),onStatus:s=>{events.push(s.status);if(s.level!==undefined)levels.push(s.level);}});
  await tick();
  await assert.rejects(voice.capture({signal:new AbortController().signal,onFrame(){}}),/already active/);
  source.stdout.write(Buffer.concat([Buffer.from('GBMIC01\n'),frame(500)]));
  await tick();
  voice.mute(true);source.stdout.write(frame(700));await tick();
  voice.mute(false);
  assert.equal(frames.length,1);assert.equal(frames[0].readInt16LE(0),500);
  assert.ok(events.includes('ready'));
  assert.deepEqual(levels,[23,0],'the mic level reaches Live (20*log10(500/35)), and the mute gate drops it to 0');
  c.abort();
  assert.equal(await run,undefined);assert.equal(source.killed,true);
});
test('capture: the duration cap ends it with expired; a wrong hello is a microphone failure',async()=>{
  const source=mic();
  const voice=new Voice({nativeDir:'/n',verify:async()=>{},check:async()=>{},launch:()=>source});
  const run=voice.capture({signal:new AbortController().signal,duration:30,onFrame(){}});
  await tick();source.stdout.write('GBMIC01\n');
  assert.equal(await run,'expired');
  const other=mic(),v2=new Voice({nativeDir:'/n',verify:async()=>{},check:async()=>{},launch:()=>other});
  const bad=v2.capture({signal:new AbortController().signal,duration:1000,onFrame(){}});
  await tick();other.stdout.write('NOPE0000\n');
  await assert.rejects(bad,{code:'microphone'});
});
test('diagnostics: stage live keeps only provider, phase, duration and counts; unknown values are dropped',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-diag-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const d=new Diagnostics({dir});
  d.record({stage:'live',provider:'openai',phase:'end',durationSec:61,turns:3,toolCalls:2,bargeIns:1,code:'expired',transcript:'secret words',key:'sk-1'});
  d.record({stage:'live',provider:'evil',phase:'x',durationSec:-4,turns:1e9});
  d.record({stage:'provider-usage',route:'openai-realtime-v1',requestKind:'live',usage:{input_tokens:1,output_tokens:1}});
  const rows=readFileSync(d.path,'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.deepEqual([rows[0].stage,rows[0].provider,rows[0].phase,rows[0].durationSec,rows[0].turns,rows[0].toolCalls,rows[0].bargeIns,rows[0].code],['live','openai','end',61,3,2,1,'expired']);
  assert.equal(rows[1].provider,undefined);assert.equal(rows[1].durationSec,undefined);assert.equal(rows[1].turns,undefined);
  assert.doesNotMatch(JSON.stringify(rows),/secret|sk-1/);
  assert.equal(rows[2].route,'openai-realtime-v1');assert.equal(rows[2].requestKind,'live');
});
test('diagnostics: the Live end row keeps debug counts (frames, bytes, level, mute time, event type names, soft codes) and a refused row keeps only its code',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-diag-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const d=new Diagnostics({dir});
  const events={'session.started':1,'session.output_audio.delta':40,'nested.response.created':2,'bad type!':3,'sk-1 secret':1,zero:0,neg:-2,frac:1.5};
  for(let i=0;i<40;i++)events['kind.'+i]=1;
  d.record({stage:'live',provider:'gpt-live',phase:'end',code:'aborted',framesSent:120,bytesSent:384000,levelMax:57,levelFrames:90,mutedMs:4200,
    events,softErrors:{'rate-limit':2,'my secret':1,unexpected:1},errorName:'context_length_exceeded',errorNames:{context_length_exceeded:1,invalid_request_error:2,'sk-1 secret':1},transcript:'secret words'});
  d.record({stage:'live',provider:'openai',phase:'end',framesSent:-1,bytesSent:1.5,levelMax:101,levelFrames:'9',mutedMs:4e6,events:['a'],softErrors:{nope:1},errorName:'my secret words',errorNames:['a']});
  d.record({stage:'live',phase:'refused',code:'no-provider',text:'Choose a provider for Live voice'});
  d.record({stage:'live',phase:'refused',code:'my words'});
  const rows=readFileSync(d.path,'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.deepEqual([rows[0].framesSent,rows[0].bytesSent,rows[0].levelMax,rows[0].levelFrames,rows[0].mutedMs],[120,384000,57,90,4200]);
  assert.equal(Object.keys(rows[0].events).length,30);
  assert.deepEqual([rows[0].events['session.started'],rows[0].events['session.output_audio.delta'],rows[0].events['nested.response.created']],[1,40,2]);
  for(const k of ['bad type!','sk-1 secret','zero','neg','frac'])assert.equal(rows[0].events[k],undefined);
  assert.deepEqual(rows[0].softErrors,{'rate-limit':2,unexpected:1});
  assert.equal(rows[0].errorName,'context_length_exceeded');assert.deepEqual(rows[0].errorNames,{context_length_exceeded:1,invalid_request_error:2});
  for(const k of ['framesSent','bytesSent','levelMax','levelFrames','mutedMs','events','softErrors','errorName','errorNames'])assert.equal(rows[1][k],undefined,k);
  assert.deepEqual([rows[2].stage,rows[2].phase,rows[2].code,rows[2].provider],['live','refused','no-provider',undefined]);
  assert.equal(rows[3].code,undefined);
  assert.doesNotMatch(JSON.stringify(rows),/secret|sk-1|Choose a provider|my words/);
});
