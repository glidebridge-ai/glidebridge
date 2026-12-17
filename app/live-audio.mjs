// Pure audio helpers for Live mode (#19). No I/O. The microphone gives 16 kHz mono PCM16; OpenAI Realtime wants 24 kHz.
export const MIC_RATE=16000,LIVE_RATE=24000;
export const pcmMs=(bytes,rate=LIVE_RATE)=>Number.isFinite(bytes)&&bytes>0?Math.round(bytes/2/rate*1000):0;
// Fresh state for upsample16to24; one per connection. `tail` is the last input sample, `read` the input samples seen, `next` the next output index.
export const upsampleState=()=>({tail:0,read:0,next:0});
// Linear 2:3 upsample (16 → 24 kHz) of PCM16 LE. Output n sits at input position n·2/3 and needs the next input sample when it falls between two.
// A sample that needs input that has not arrived yet waits in the state, so chunks of any size give the same stream as one big chunk.
export function upsample16to24(pcm,state){
  const count=pcm.length>>1;
  if(!count)return Buffer.alloc(0);
  const total=state.read+count,out=[];
  const at=k=>k<state.read?state.tail:pcm.readInt16LE((k-state.read)*2);
  for(;;){
    const n=state.next,pos=n*2,i=Math.floor(pos/3),frac=pos%3;
    if(frac===0?i>total-1:i+1>total-1)break;
    out.push(frac===0?at(i):Math.round(at(i)+(at(i+1)-at(i))*frac/3));
    state.next++;
  }
  state.tail=pcm.readInt16LE((count-1)*2);state.read=total;
  const buf=Buffer.alloc(out.length*2);
  out.forEach((v,j)=>buf.writeInt16LE(v,j*2));
  return buf;
}
// Base64 pieces of at most `max` bytes (an even number), so one WebSocket message stays small.
export function toBase64Chunks(pcm,max=32000){
  const size=Math.max(2,max&~1),out=[];
  for(let i=0;i<pcm.length;i+=size)out.push(pcm.subarray(i,i+size).toString('base64'));
  return out;
}
