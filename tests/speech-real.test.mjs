// Optional test of the same C# source, framing, CPU decoder, model and VAD.
// Linux uses a Mono test entry point, not the Windows PowerShell host. Only
// locally synthesized fixtures are accepted; nothing contacts the network.
import test from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {EventEmitter,once} from 'node:events'
import {PassThrough} from 'node:stream'
import {resolve} from 'node:path'
import {performance} from 'node:perf_hooks'
import {Voice,transcribe} from '../app/voice.mjs'
import {openDecoder} from '../app/voice-worker.mjs'

const {GLIDE_TEST_MONO:mono,GLIDE_TEST_DECODER:binary,GLIDE_TEST_ESPEAK:espeak,
  GLIDE_TEST_WHISPER:executable,GLIDE_TEST_MODEL:model,GLIDE_TEST_VAD:vad}=process.env
const available=mono&&binary&&executable&&model&&vad
const nativeDir=resolve('native'),cwd=resolve(nativeDir,'whisper')
// #13 switches for a per-setting bench: GLIDE_SPEECH_STRATEGY=beam|greedy, GLIDE_SPEECH_THREADS=1-8 (defaults beam, 4).
const tune={strategy:process.env.GLIDE_SPEECH_STRATEGY||'beam',threads:Number(process.env.GLIDE_SPEECH_THREADS||4)}
function host(culture,options){
  return spawn(mono,[binary,culture,options.env?.GLIDE_STRATEGY??tune.strategy,options.env?.GLIDE_THREADS??String(tune.threads)],{...options,env:process.env})
}
function fixture(language){
  const input=language==='fa'?execFileSync(espeak,['--stdout','-v','fa','-s','140','سلام، حال شما چطور است؟']):undefined
  const source=input?['-i','pipe:0']:['-f','lavfi','-i','flite=text=The library is open today:voice=slt']
  return execFileSync('ffmpeg',['-v','error',...source,'-ar','16000','-ac','1','-f','s16le','pipe:1'],{input})
}
const scrub=text=>text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim()
const time=async fn=>{const start=performance.now(),value=await fn();return {ms:Math.round(performance.now()-start),value}}
const median=s=>s.slice().sort((a,b)=>a-b)[Math.floor(s.length/2)]
test('resident C# CPU decoder: repeat English, no stale transcripts on silence, optional timing run',
  {skip:!available,timeout:180000},async t=>{
  const ctrl=new AbortController(),signal=ctrl.signal
  t.after(()=>ctrl.abort())
  const pcm=fixture('en'),speech={executable,model,vad,signal,pcm,culture:'en',...tune}
  const startup=await time(()=>openDecoder({launch:(_h,_args,o)=>host('en',o),culture:'en',cwd,signal,...tune}))
  const worker=startup.value
  const first=await time(()=>worker.decode(pcm))
  assert.match(first.value,/library.*open/i)
  const hum=Buffer.alloc(64000)
  for(let i=0;i<32000;i++)hum.writeInt16LE(Math.round(260*Math.sin(2*Math.PI*120*i/16000)),i*2)
  assert.equal(await worker.decode(hum),'')
  assert.equal(await worker.decode(Buffer.alloc(64000)),'')
  const residentMs=[],cliMs=[]
  const n=process.env.GLIDE_SPEECH_BENCH==='1'?5:1
  for(let i=0;i<n;i++){
    const warm=await time(()=>worker.decode(pcm))
    assert.match(warm.value,/library.*open/i)
    residentMs.push(warm.ms)
    if(n>1){
      const cold=await time(()=>transcribe(speech))
      assert.match(cold.value,/library.*open/i)
      cliMs.push(cold.ms)
    }
  }
  t.diagnostic(JSON.stringify({synthetic:'en',...tune,clipMs:pcm.length/32,startupMs:startup.ms,firstDecodeMs:first.ms,
    residentMs,medianMs:median(residentMs),cliMs,cliMedianMs:median(cliMs)}))
})
test('Persian synthesis passes UTF-8 through the CPU decoder; report exact text match separately',
  {skip:!available||!espeak,timeout:90000},async t=>{
  const ctrl=new AbortController()
  t.after(()=>ctrl.abort())
  const decoder=await openDecoder({launch:(_h,_args,o)=>host('fa',o),culture:'fa',cwd,signal:ctrl.signal,...tune})
  const result=await decoder.decode(fixture('fa'))
  assert.match(result,/\p{Script=Arabic}/u)
  t.diagnostic(JSON.stringify({synthetic:'fa',...tune,actual:result,expected:'سلام، حال شما چطور است؟',
    exactIgnoringPunctuation:scrub(result)===scrub('سلام، حال شما چطور است؟')}))
  assert.equal(await decoder.decode(Buffer.alloc(64000)),'')
})
test('actual Voice entry point → synthetic microphone → C# → ordered text, one resident process',
  {skip:!available,timeout:90000},async t=>{
  const pcm=fixture('en'),ctrl=new AbortController(),events=new EventEmitter(),heard=[],states=[]
  let decoders=0
  const mic=Object.assign(new EventEmitter(),{stdout:new PassThrough(),kill(){this.killed=true}})
  const voice=new Voice({nativeDir,launch:(_host,_args,opts)=>{
    if(opts.env.GLIDE_DECODER_SOURCE){decoders++;return host(opts.env.GLIDE_LANGUAGE,opts)}
    if(opts.env.GLIDE_MIC_SOURCE){setImmediate(()=>mic.stdout.write(Buffer.from('GBMIC01\n')));return mic}
    throw Error('Unexpected process launch')
  }})
  const done=voice.start({signal:ctrl.signal,culture:'en',onReady:()=>events.emit('ready'),
    onStatus:s=>states.push(s),onText:s=>{heard.push(s);if(heard.length===2)events.emit('finished')}})
  t.after(async()=>{ctrl.abort();await done})
  const until=async name=>{
    const signal=AbortSignal.timeout(30000)
    await Promise.race([once(events,name,{signal}),done.then(()=>assert.fail('mic ended unexpectedly'))])
  }
  await until('ready')
  const full=Buffer.concat([pcm,Buffer.alloc((3200-pcm.length%3200)%3200+32000)])
  const finished=until('finished')
  mic.stdout.write(full)
  mic.stdout.write(full)
  await finished
  ctrl.abort();await done
  assert.ok(mic.killed)
  assert.equal(decoders,1)
  assert.equal(heard.length,2)
  assert.ok(heard.every(v=>/library.*open/i.test(v)))
  assert.ok(states.some(s=>s.status==='queued'&&s.depth===2))
  const results=states.filter(s=>s.status==='recognized')
  assert.equal(results.length,2)
  assert.ok(results.every(s=>s.backend==='resident'))
})
