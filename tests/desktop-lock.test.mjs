import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {existsSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DesktopLock} from '../app/desktop-lock.mjs';
import {Windows} from '../app/windows.mjs';
import {runBatch} from '../app/batch.mjs';

test('the lock runs one owner at a time, in order; the owner may enter again; an aborted wait leaves the queue',async()=>{
  const lock=new DesktopLock(),log=[],a={},b={},c={};
  const job=(owner,name,ms)=>lock.run(async()=>{log.push(name+'+');await sleep(ms);log.push(name+'-');return name;},{owner});
  const first=lock.run(async()=>{log.push('a+');await lock.run(async()=>log.push('a again'),{owner:a});await sleep(20);log.push('a-');},{owner:a});
  const second=job(b,'b',5);
  const control=new AbortController();
  const third=lock.run(async()=>log.push('never'),{owner:c,signal:control.signal});
  const fourth=job(c,'c',1);
  assert.equal(lock.busy,true);assert.equal(lock.waiting,3);
  control.abort(Error('stopped'));
  await assert.rejects(third,/stopped/);
  assert.equal(lock.waiting,2);
  await Promise.all([first,second,fourth]);
  assert.deepEqual(log,['a+','a again','a-','b+','b-','c+','c-']);
  assert.equal(lock.busy,false);
  await assert.rejects(lock.run(async()=>1,{signal:AbortSignal.abort(Error('gone'))}),/gone/);
  await assert.rejects(lock.run(async()=>{throw Error('failed inside');},{owner:a}),/failed inside/);
  assert.equal(lock.busy,false,'an error releases the lock');
});

test('two chats\' desktop batches never overlap; a Windows adapter re-enters its own lock',async()=>{
  const lock=new DesktopLock(),log=[];
  // Two real Windows adapters share the lock (exclusive only; nothing native runs).
  const w1=new Windows({nativeDir:'.',platform:'linux',lock}),w2=new Windows({nativeDir:'.',platform:'linux',lock});
  assert.equal(await w1.exclusive(()=>w1.exclusive(async()=>'nested')),'nested');
  const fake=(name,exclusive)=>({exclusive,
    async inspect(){return {};},
    async act(o){log.push(name+'+');await sleep(8);log.push(name+'-');return {message:'sent',frame:o.frame};}});
  const frame={id:'F1',width:800,height:600,foreground:'w1/f1',pointedTarget:''};
  const steps=[{kind:'click',x:1,y:1},{kind:'click',x:2,y:2},{kind:'click',x:3,y:3}];
  const batch=name=>runBatch({args:{frame:'F1',steps},frame,signal:new AbortController().signal,delay:async()=>{},
    observe:async()=>({frame:'view'}),windows:fake(name,(fn,o)=>(name==='one'?w1:w2).exclusive(fn,o))});
  const [r1,r2]=await Promise.all([batch('one'),batch('two')]);
  assert.equal(r1.status,'complete');assert.equal(r2.status,'complete');
  assert.deepEqual(log,['one+','one-','one+','one-','one+','one-','two+','two-','two+','two-','two+','two-']);
});

test('the pointer restore runs inside the batch lock; a chat that did not set the pointer never resets another chat\'s batch',async t=>{
  const lock=new DesktopLock(),log=[];
  const w1=new Windows({nativeDir:'.',platform:'linux',lock}),w2=new Windows({nativeDir:'.',platform:'linux',lock});
  const frame={id:'F1',width:800,height:600,foreground:'w1/f1',pointedTarget:''};
  const fake=(name,w)=>({exclusive:(fn,o)=>w.exclusive(fn,o),async inspect(){return {};},
    async act(o){log.push(name);await sleep(5);return {message:'sent',frame:o.frame};},
    async restoreCursor(){log.push(name+' restore, owner '+(lock.owner===w?'self':lock.owner?'other':'none'));}});
  const batch=(name,w)=>runBatch({args:{frame:'F1',steps:[{kind:'click',x:1,y:1}]},frame,signal:new AbortController().signal,delay:async()=>{},
    observe:async()=>({frame:'view'}),windows:fake(name,w)});
  await Promise.all([batch('one',w1),batch('two',w2)]);
  assert.deepEqual(log,['one','one restore, owner self','two','two restore, owner self']);
  // The profile marker: a marker-only repair waits for no one, but never runs while another chat holds the lock.
  const dir=mkdtempSync(join(tmpdir(),'gb-cursor-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const marker=join(dir,'cursor-marker.json'),runs=[];
  const execFileSyncImpl=()=>{runs.push(1);return '';};
  const a=new Windows({nativeDir:'.',platform:'win32',lock,cursorMarker:marker,execFileSyncImpl});
  const b=new Windows({nativeDir:'.',platform:'win32',lock,cursorMarker:marker,execFileSyncImpl});
  writeFileSync(marker,'{}');
  await a.exclusive(async()=>{
    assert.equal(b.restoreCursorSync(),false);
    assert.equal(await b.restoreCursor(),false,'no process starts');
  });
  assert.equal(runs.length,0);assert.ok(existsSync(marker),'the marker stays while the batch acts');
  assert.equal(b.restoreCursorSync(),true,'crash repair still works when no batch runs');
  assert.equal(runs.length,1);assert.ok(!existsSync(marker));
});
