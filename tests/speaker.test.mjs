// #19 Speaker adapter: GBPLAY01 protocol with a fake child. No PowerShell, no sound.
import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {setImmediate as tick} from 'node:timers/promises';
import {join} from 'node:path';
import {Speaker} from '../app/speaker.mjs';

const child=()=>Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true;this.emit('close',1);}});
const grab=c=>{const got=[];c.stdin.on('data',d=>got.push(Buffer.from(d)));return got;};
async function until(check,what){for(let i=0;i<2000;i++){if(check())return;await tick();}throw Error('Timed out: '+what);}
const opened=async(extra={})=>{
  let c,env;
  const speaker=new Speaker({nativeDir:'/n',launch:(_h,_a,o)=>{env=o.env;c=child();return c;},...extra});
  const ready=speaker.open();const got=grab(c);
  c.stdout.write('GBPLAY01\n');
  await ready;
  return {speaker,c,got,env};
};

test('constructing starts nothing; open boots on GBPLAY01 and points at native/Play.cs',async()=>{
  let launched=0;
  const s=new Speaker({nativeDir:'/n',launch:()=>{launched++;return child();}});
  assert.equal(launched,0);s.close();assert.equal(launched,0);
  const {speaker,env}=await opened();
  assert.equal(env.GLIDE_PLAY_SOURCE,join('/n','Play.cs'));
  assert.equal(speaker.playing,false);
  speaker.close();
});
test('a wrong hello is bad-response; no hello is startup-timeout',async()=>{
  let c;
  const bad=new Speaker({nativeDir:'/n',launch:()=>c=child()});
  const p=bad.open();c.stdout.write('HELLO\n');
  await assert.rejects(p,{code:'bad-response'});
  const slow=new Speaker({nativeDir:'/n',launch:()=>child(),bootTimeout:20});
  await assert.rejects(slow.open(),{code:'startup-timeout'});
});
test('write sends an A frame, mark an M frame; playing follows the helper idle line',async()=>{
  const {speaker,c,got}=await opened();
  const idle=[];speaker.onIdle(()=>idle.push(1));
  const audio=Buffer.alloc(4800);                       // 100 ms
  speaker.write(audio);speaker.mark('item_1');
  await until(()=>got.length>=2,'frames');
  const first=got[0];
  assert.equal(first.toString('ascii',0,1),'A');assert.equal(first.readUInt32LE(1),4800);
  assert.equal(got[1].toString('ascii',0,1),'M');
  assert.equal(speaker.playing,true);
  c.stdout.write('I 10\n');await tick();
  assert.equal(speaker.playing,true,'an idle line older than the written audio is ignored');
  assert.equal(idle.length,0);
  c.stdout.write('I 100\n');await until(()=>idle.length===1,'idle');
  assert.equal(speaker.playing,false);
  speaker.close();
});
test('clear resolves what was heard; a silent helper is killed after the cancel timeout',async()=>{
  const {speaker,c,got}=await opened();
  speaker.write(Buffer.alloc(4800));
  const cleared=speaker.clear();
  await until(()=>got.some(g=>g.toString('ascii',0,1)==='C'),'C frame');
  c.stdout.write('C 40 35 item_1\n');
  assert.deepEqual(await cleared,{playedMs:40,itemPlayed:35,itemId:'item_1'});
  assert.equal(speaker.playing,false);
  const quiet=await opened({cancelTimeout:20});
  assert.deepEqual(await quiet.speaker.clear(),{playedMs:0,itemPlayed:0,itemId:null});
  assert.equal(quiet.c.killed,true);
  speaker.close();
});
test('queue-full, odd buffers, junk lines and a lost child',async()=>{
  const {speaker,c}=await opened({maxBufferMs:150});
  speaker.write(Buffer.alloc(4800));
  assert.throws(()=>speaker.write(Buffer.alloc(4800)),{code:'queue-full'});
  assert.throws(()=>speaker.write(Buffer.alloc(3)),{code:'bad-response'});
  c.stdout.write('X nonsense\n');await until(()=>c.killed,'killed');
  assert.throws(()=>speaker.write(Buffer.alloc(480)),{code:'helper'});
  assert.deepEqual(await speaker.clear(),{playedMs:0,itemPlayed:0,itemId:null});
});
