// #13 speech latency switches: today's defaults, allowlists and plumbing.
// No real decoder, microphone or network; benches are in speech-real.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {setImmediate as tick} from 'node:timers/promises'
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Voice,segmenter,transcribe,speechTuning,speechThreads,SPEECH_TUNING} from '../app/voice.mjs'
import {openDecoder} from '../app/voice-worker.mjs'
import {Assistant} from '../app/engine.mjs'
import {demoAdapter} from '../app/demo.mjs'

const block=rms=>{const f=Buffer.alloc(3200);for(let i=0;i<3200;i+=2)f.writeInt16LE(i%4?rms:-rms,i);return f}
const child=()=>Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true}})

test('defaults: 800 ms end and beam search as before #13, threads auto; unknown or out-of-range switches are dropped',()=>{
  assert.deepEqual({...SPEECH_TUNING},{handsFreeEnd:8,strategy:'beam',threads:'auto'})
  assert.ok(Object.isFrozen(SPEECH_TUNING))
  for(const bad of [undefined,null,'greedy',[1],{}])assert.deepEqual(speechTuning(bad),{})
  assert.deepEqual(speechTuning({handsFreeEnd:6,strategy:'greedy',threads:'auto',model:'x.bin'}),{handsFreeEnd:6,strategy:'greedy',threads:'auto'})
  assert.deepEqual(speechTuning({handsFreeEnd:5,strategy:'sample',threads:9}),{})
  assert.deepEqual(speechTuning({handsFreeEnd:9,threads:0}),{})
  assert.deepEqual(speechTuning({handsFreeEnd:6.5,threads:'8'}),{})
  assert.equal(speechThreads(4,()=>36),4)
  assert.equal(speechThreads('auto',()=>36),8)
  assert.equal(speechThreads('auto',()=>12),6)
  assert.equal(speechThreads('auto',()=>8),4)
  assert.equal(speechThreads('auto',()=>2),4,'never fewer threads than before #13')
})
test('segmenter end: default 800 ms with the draft at 400 ms quiet; 600 ms ends two frames sooner',()=>{
  for(const [end,draft] of [[undefined,4],[6,2]]){
    const jobs=[],drafts=[],quiet=[]
    const consume=segmenter({onAudio(){},onSpeech(){},onUtterance:p=>jobs.push(p),onCandidate:p=>drafts.push(quiet.length),end})
    for(let i=0;i<8;i++)consume(block(1200))
    for(let i=0;i<(end??8)-1;i++){consume(block(0));quiet.push(1)}
    assert.deepEqual(drafts,[draft-1],'draft decode starts at the expected quiet frame')
    assert.equal(jobs.length,0)
    consume(block(0))
    assert.equal(jobs.length,1)
  }
})
test('CLI fallback flags: beam search with 4 threads by default; greedy is -bs 1 with the chosen threads',async()=>{
  const runs=[]
  const launch=(_exe,args)=>{const c=child();runs.push(args)
    c.stdin.on('finish',()=>{c.stdout.write('Hello');setImmediate(()=>c.emit('close',0))});return c}
  const base={launch,executable:'w.exe',model:'m.bin',vad:'v.bin',pcm:block(900),culture:'en',signal:new AbortController().signal}
  assert.equal(await transcribe(base),'Hello')
  assert.equal(await transcribe({...base,strategy:'greedy',threads:8}),'Hello')
  const flag=(args,name)=>args.includes(name)?args[args.indexOf(name)+1]:null
  assert.equal(flag(runs[0],'-t'),'4');assert.equal(flag(runs[0],'-bs'),null)
  assert.equal(flag(runs[1],'-t'),'8');assert.equal(flag(runs[1],'-bs'),'1')
})
test('resident decoder receives strategy and threads through its environment; defaults beam and 4',async()=>{
  for(const [opts,want] of [[{},['beam','4']],[{strategy:'greedy',threads:8},['greedy','8']]]){
    const ctrl=new AbortController();let env
    const opening=openDecoder({...opts,signal:ctrl.signal,culture:'en',env:{},launch:(_h,_a,o)=>{env=o.env;return child()}})
    assert.deepEqual([env.GLIDE_STRATEGY,env.GLIDE_THREADS],want)
    ctrl.abort();await assert.rejects(opening,{code:'aborted'})
  }
})
async function listen(t,{handsFree,tuning}){
  const c=child(),ctrl=new AbortController(),events=[],resident=[]
  const v=new Voice({nativeDir:'/fixture',launch:()=>c,verify:async()=>{},check:async()=>{},cores:()=>36,
    resident:async o=>{resident.push(o);return {decode:async()=>'Hello'}}})
  const done=v.start({signal:ctrl.signal,handsFree,tuning,onStatus:e=>events.push(e)})
  t.after(async()=>{ctrl.abort();await done.catch(()=>{})})
  await tick()
  c.stdout.write(Buffer.from('GBMIC01\n'))
  for(let i=0;i<8;i++)c.stdout.write(block(1200))
  for(let i=0;i<8;i++)c.stdout.write(block(0))
  await tick()
  return {final:events.find(e=>e.status==='recognized'),resident:resident[0]}
}
test('Voice: shorter end only for hands-free; strategy and threads reach the decoder and status',async t=>{
  const tuning={handsFreeEnd:6,strategy:'greedy',threads:'auto'}
  const hands=await listen(t,{handsFree:true,tuning})
  assert.equal(hands.final.endpointMs,600)
  assert.equal(hands.final.afterSpeechMs,hands.final.afterQuietMs+600)
  assert.deepEqual([hands.resident.strategy,hands.resident.threads,hands.final.strategy,hands.final.threads],['greedy',8,'greedy',8])
  const dictation=await listen(t,{handsFree:false,tuning})
  assert.equal(dictation.final.endpointMs,800)
  assert.equal(dictation.final.afterSpeechMs,dictation.final.afterQuietMs+800)
  const plain=await listen(t,{handsFree:true})
  assert.deepEqual([plain.final.endpointMs,plain.resident.strategy,plain.resident.threads],[800,'beam',8])
  const before=await listen(t,{handsFree:true,tuning:{threads:4}})
  assert.equal(before.resident.threads,4,'preferences can restore the earlier 4 threads')
})
test('preferences.json speechTuning reaches voice.start (and the dictation conversion) and is written back only when set',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-tuning-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const make=()=>{const seen=[],adapter=demoAdapter()
    const a=new Assistant({root,emit:()=>{},provider:adapter.provider,windows:adapter.windows,voice:{async start(o){
      seen.push(o);o.onReady(o.culture);await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}))},
      async record(o){o.onReady(Date.now()+300000);await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}));return {pcm:Buffer.alloc(3200)}},
      async transcribeRecording(o){seen.push(o);return 'Words.'}}})
    return {a,seen}}
  const plain=make()
  await plain.a.connect();plain.a.microphone('dictate');await tick();await plain.a.dictationAdd()
  assert.deepEqual(plain.seen[0].tuning,{})
  plain.a.persist();plain.a.stop()
  assert.equal(Object.hasOwn(JSON.parse(readFileSync(join(root,'preferences.json'),'utf8')),'speechTuning'),false)
  writeFileSync(join(root,'preferences.json'),JSON.stringify({speechTuning:{strategy:'greedy',threads:99,extra:'x'}}))
  const set=make()
  await set.a.connect();set.a.microphone('handsfree',{firstScreenshot:true});await tick()
  assert.deepEqual(set.seen[0].tuning,{strategy:'greedy'})
  assert.equal(set.seen[0].handsFree,true)
  set.a.persist();set.a.stop()
  assert.deepEqual(JSON.parse(readFileSync(join(root,'preferences.json'),'utf8')).speechTuning,{strategy:'greedy'})
})
