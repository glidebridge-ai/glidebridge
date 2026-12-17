import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {TurnTiming} from '../app/turn-timing.mjs';

const deferred=()=>Promise.withResolvers();
async function sample(t,run){
  const root=mkdtempSync(join(tmpdir(),'gb-timing-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const adapters=demoAdapter(),events=[],clock={at:100};
  adapters.provider.run=run;
  const assistant=new Assistant({root,...adapters,emit:e=>events.push(e),clock:()=>clock.at});
  await assistant.connect();
  return {assistant,events,clock};
}
test('a renderer receives the draft ID before streamed chunks, and can show text during the request',async t=>{
  const first=deferred(),finish=deferred();
  const f=await sample(t,async req=>{
    assert.equal(f.assistant.snapshot().timing.requestMs,0);
    f.clock.at=140;
    req.onDelta('This is live');
    first.resolve();
    await finish.promise;
    f.clock.at=175;
    req.onDelta(' text.');
    return {text:'This is live text.'};
  });
  const {assistant,events}=f;
  assistant.send('sample');
  await first.promise;
  assert.equal(assistant.snapshot().busy,true);
  const firstChunk=events.findIndex(e=>e.type==='delta');
  assert.ok(firstChunk>=0);
  const chunk=events[firstChunk];
  assert.ok(events.slice(0,firstChunk).some(e=>e.type==='state'&&e.state.messages.some(m=>m.id===chunk.id)));
  assert.equal(assistant.messages.some(m=>m.role==='assistant'),false);
  assert.deepEqual(assistant.snapshot().timing,{status:'working',elapsedMs:40,requestMs:0,firstTextMs:40});
  finish.resolve();
  await assistant.pending;
  assert.deepEqual(assistant.snapshot().timing,{status:'completed',elapsedMs:75,requestMs:0,firstTextMs:40});
  assert.doesNotMatch(readFileSync(join(assistant.history.dir,'00000001.json'),'utf8'),/firstTextMs|elapsedMs|requestMs/);
});
test('timing stops at local Stop and ignores late output from a provider',async t=>{
  const first=deferred(),finish=deferred();
  const f=await sample(t,async req=>{
    first.resolve();
    await finish.promise;
    req.onDelta('late output');
    return {text:'late output'};
  });
  f.assistant.send('test');
  await first.promise;
  f.clock.at=132;f.assistant.stop();
  f.clock.at=700;finish.resolve();await f.assistant.pending;
  assert.deepEqual(f.assistant.snapshot().timing,{status:'stopped',elapsedMs:32,requestMs:0});
  assert.equal(f.events.some(e=>e.type==='delta'),false);
});
test('hands-free timing adds the end-of-speech lead without changing turn-relative times',()=>{
  const clock={at:1000};
  const timing=new TurnTiming({start:1000,clock:()=>clock.at,speechLeadMs:950});
  clock.at=1400;timing.mark('first-desktop-input');
  assert.deepEqual(timing.snapshot(),{status:'working',elapsedMs:400,firstDesktopMs:400,speechToSubmitMs:950,speechToDesktopMs:1350});
  clock.at=1900;timing.mark('first-final-view');timing.finish('completed');
  clock.at=5000;
  assert.deepEqual(timing.snapshot(),{status:'completed',elapsedMs:900,firstDesktopMs:400,firstViewMs:900,
    speechToSubmitMs:950,speechToDesktopMs:1350,speechToViewMs:1850,speechToEndMs:1850});
  for(const speechLeadMs of [-1,1.5,300001,'800',undefined])
    assert.equal(Object.keys(new TurnTiming({start:0,clock:()=>0,speechLeadMs}).snapshot()).some(k=>k.startsWith('speechTo')),false);
});
test('turn timing does not enter sent tool payloads or accumulate through a second turn',async t=>{
  const payloads=[];
  const f=await sample(t,async req=>{
    payloads.push(req);
    f.clock.at+=30;
    if(payloads.length===1)throw Error('Unavailable');
    return {text:'No streamed deltas'};
  });
  f.assistant.send('first');await f.assistant.pending;
  assert.deepEqual(f.assistant.snapshot().timing,{status:'error',elapsedMs:30,requestMs:0});
  f.assistant.send('second');await f.assistant.pending;
  assert.deepEqual(f.assistant.snapshot().timing,{status:'completed',elapsedMs:30,requestMs:0,firstTextMs:30});
  assert.doesNotMatch(JSON.stringify(payloads),/firstTextMs|elapsedMs|voiceDecodeMs|requestMs/);
});
test('a turn can finish as ignored once; later finishes do not change it',()=>{
  const timing=new TurnTiming({clock:()=>100,start:100});
  timing.finish('ignored');timing.finish('completed');
  assert.equal(timing.status,'ignored');
});
