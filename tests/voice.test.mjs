import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { execFileSync } from 'node:child_process'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Voice, transcribe, wav, segmenter } from '../app/voice.mjs'

function frame(strength) {
  const b = Buffer.alloc(3200)
  for (let i=0; i<b.length; i+=2) b.writeInt16LE(i % 4 ? strength : -strength, i)
  return b
}
function mic() {
  return Object.assign(new EventEmitter(), { stdout: new PassThrough(), kill() { this.killed = true } })
}
test('PCM→WAV gives 16kHz mono PCM16 with a bounded declared length', () => {
  const audio = wav(frame(500))
  assert.equal(audio.readUInt32LE(24),16000)
  assert.equal(audio.readUInt16LE(22),1)
  assert.equal(audio.readUInt16LE(34),16)
  assert.equal(audio.readUInt32LE(40),3200)
  assert.equal(audio.length,3244)
})
test('silence and a short spike do not make an utterance', () => {
  const jobs = []
  const consume = segmenter({onAudio() {}, onSpeech() {}, onUtterance: a => jobs.push(a)})
  for (let i=0; i<40; i++) consume(frame(0))
  consume(frame(900))
  for (let i=0; i<20; i++) consume(frame(0))
  assert.equal(jobs.length,0)
  for (let i=0; i<9; i++) consume(frame(900))
  for (let i=0; i<9; i++) consume(frame(0))
  assert.equal(jobs.length,1)
  assert.ok(jobs[0].length < 32000 * 3)
})
test('Voice lists local languages, meters real frames, passes selected Persian and cancels', async () => {
  const source = mic(), controller = new AbortController(), events = [], jobs = []
  const voice = new Voice({nativeDir:'/native', verify: async () => {}, check: async () => {}, launch: () => source,
    recognize: async opts => { jobs.push(opts.culture); return 'سلام دنیا' }})
  assert.deepEqual(await voice.listLanguages(), {cultures:['auto','en','fa'],defaultCulture:'auto'})
  const listening = voice.start({signal:controller.signal, culture:'fa',
    onStatus: s => events.push(s), onText: t => events.push(t)})
  await new Promise(setImmediate)
  const stream = Buffer.concat([Buffer.from('GBMIC01\n'), ...Array.from({length:8},()=>frame(800)),
    ...Array.from({length:9},()=>frame(0))])
  source.stdout.write(stream.subarray(0,5))
  source.stdout.write(stream.subarray(5))
  await new Promise(setImmediate)
  controller.abort()
  await listening
  assert.deepEqual(jobs,['fa'])
  assert.ok(events.some(e => e.status === 'audio' && e.level > 0))
  assert.ok(events.some(e => e.status === 'transcribing'))
  assert.ok(events.includes('سلام دنیا'))
  assert.equal(source.killed,true)
})
test('no microphone starts with missing backend files or invalid language', async () => {
  const voice = new Voice({nativeDir:'/missing', launch: () => assert.fail(), check: async () => {throw Error()}})
  const signal = new AbortController().signal
  await assert.rejects(voice.start({signal,culture:'en-CA'}), {code:'language'})
  await assert.rejects(voice.start({signal,culture:'en'}), {code:'model'})
})

const executable=process.env.GLIDE_TEST_WHISPER
test('pinned Linux Whisper hears synthetic English and suppresses silence', {skip: !executable}, async () => {
  const model = process.env.GLIDE_TEST_MODEL, vad = process.env.GLIDE_TEST_VAD
  const signal = new AbortController().signal
  const pcm = execFileSync('ffmpeg',['-v','error','-f','lavfi','-i',
    'flite=text=The library is open today:voice=slt','-ar','16000','-ac','1','-f','s16le','pipe:1'])
  const text = await transcribe({executable,model,vad,signal,pcm,culture:'en'})
  assert.match(text,/library.*open/i)
  const tonal = Buffer.alloc(64000)
  for (let i=0; i<32000; i++) tonal.writeInt16LE(Math.round(1200*Math.sin(2*Math.PI*1000*i/16000)),i*2)
  const noise = await transcribe({executable,model,vad,signal,pcm:tonal,culture:'en'})
  assert.equal(noise,'')
  const silent = await transcribe({executable,model,vad,signal,pcm:Buffer.alloc(64000),culture:'en'})
  assert.equal(silent,'')
})

test('overlong speech is discarded, including spillover up to an actual silence', () => {
  const jobs = [], rejected = []
  const consume = segmenter({onAudio() {},onSpeech() {},onUtterance: a => jobs.push(a),
    onTooLong: () => rejected.push('too-long')})
  for (let i=0; i<245; i++) consume(frame(900))
  for (let i=0; i<11; i++) consume(frame(0))
  assert.deepEqual(rejected,['too-long'])
  assert.deepEqual(jobs,[])
  for (let i=0; i<7; i++) consume(frame(900))
  for (let i=0; i<9; i++) consume(frame(0))
  assert.equal(jobs.length,1)
})
