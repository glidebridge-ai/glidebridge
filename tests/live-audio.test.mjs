// #19 Live audio helpers: pure 16 -> 24 kHz upsampling and base64 chunking.
import test from 'node:test';
import assert from 'node:assert/strict';
import {MIC_RATE,LIVE_RATE,pcmMs,upsampleState,upsample16to24,toBase64Chunks} from '../app/live-audio.mjs';

const pcm=values=>{const b=Buffer.alloc(values.length*2);values.forEach((v,i)=>b.writeInt16LE(v,i*2));return b;};
const samples=b=>Array.from({length:b.length/2},(_,i)=>b.readInt16LE(i*2));

test('rates and durations',()=>{
  assert.deepEqual([MIC_RATE,LIVE_RATE],[16000,24000]);
  assert.equal(pcmMs(48000),1000);
  assert.equal(pcmMs(0),0);
  assert.equal(pcmMs(NaN),0);
});
test('one 100 ms frame (1600 samples) gives about 2400 samples; silence stays silence',()=>{
  const out=upsample16to24(Buffer.alloc(3200),upsampleState());
  assert.equal(out.length/2,2399);
  assert.ok(out.every(x=>x===0));
});
test('linear 2:3 values: 0, 2/3, 4/3 of the way between input samples',()=>{
  const out=samples(upsample16to24(pcm([0,300,600,900]),upsampleState()));
  assert.deepEqual(out,[0,200,400,600,800]);
});
test('chunks of any size give the same stream as one big chunk (state carries over)',()=>{
  const input=Array.from({length:1000},(_,i)=>Math.round(Math.sin(i/7)*12000));
  const whole=upsample16to24(pcm(input),upsampleState());
  for(const size of [1,3,7,160,999]){
    const state=upsampleState(),parts=[];
    for(let i=0;i<input.length;i+=size)parts.push(upsample16to24(pcm(input.slice(i,i+size)),state));
    assert.deepEqual(Buffer.concat(parts),whole,'chunk size '+size);
  }
  assert.equal(upsample16to24(Buffer.alloc(0),upsampleState()).length,0);
});
test('toBase64Chunks: even-sized pieces, lossless',()=>{
  const data=Buffer.from(Array.from({length:100},(_,i)=>i));
  const parts=toBase64Chunks(data,31);
  assert.ok(parts.every(p=>Buffer.from(p,'base64').length%2===0));
  assert.deepEqual(Buffer.concat(parts.map(p=>Buffer.from(p,'base64'))),data);
  assert.equal(toBase64Chunks(Buffer.alloc(0)).length,0);
});
