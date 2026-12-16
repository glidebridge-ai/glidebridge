import { spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { basename, dirname, join, win32 } from 'node:path'
import { openDecoder, readTranscript } from './voice-worker.mjs'
import { SpeechQueue } from './speech-queue.mjs'

const runtimeHashes = Object.freeze({
  'ggml-base.dll': '61c9c57f49f380896ed54ed3f71735e10a2d986f482c2b0a55e72b47f731b193',
  'ggml-cpu.dll': 'eb2f1d023e51c40b27463b5ab165600eb48cb60323740f400b1b62e1c8706c56',
  'ggml.dll': 'bcfeaf6e5b59c315fc36e290715aa7a84b22461e968543c13dfcf57df7b1b81d',
  'whisper.dll': '4037a6567fbb08fc7efda18e4d128a95df9c31ba171af20439d1a93b785d007e',
  'whisper-cli.exe': '0ff971e410240a0b97117432d771245698f376e06105c011959d2bfc4bb23311',
  'ggml-base.bin': '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',
  'ggml-silero-v6.2.0.bin': '2aa269b785eeb53a82983a20501ddf7c1d9c48e33ab63a41391ac6c9f7fb6987'
})
const systemRoot = process.env.SystemRoot || 'C:\\Windows'
const system32 = win32.join(systemRoot, 'System32')
const windowsEnv = { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: system32 }
async function verifyRuntime(dir,signal) {
  for (const [name, want] of Object.entries(runtimeHashes)) {
    signal?.throwIfAborted()
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(join(dir, name),{signal})) hash.update(chunk)
    if (hash.digest('hex') !== want) throw failure('model')
  }
}
const LANG = ['auto', 'en', 'fa']
const DRY = 4                   // keep 400 ms before detected sound
const MIN = 4                   // require at least 400 ms of sound
const END = 8                   // end after 800 ms of relative silence
const MAX = 200                 // cap individual local job at twenty seconds
const FRAME = 3200              // 100 ms of mono signed PCM16 LE at 16 kHz
const MAGIC = Buffer.from('GBMIC01\n')
const MIC_SCRIPT = `$ErrorActionPreference='Stop'
try {
  Add-Type -LiteralPath $env:GLIDE_MIC_SOURCE
  [GlideMic]::Capture()
} catch { exit 1 }`
const errors = {
  model: 'The local Whisper files are missing or damaged. Reinstall Glidebridge to restore local dictation.',
  microphone: 'Could not open the default Windows microphone. Check Sound → Input and desktop microphone permissions.',
  cpu: 'The bundled local Whisper engine needs an x64 processor with AVX2, FMA and F16C support. You can still type or use optional Windows online dictation (Win+H).',
  runtime: 'Local Whisper could not load its Windows runtime. Install or repair the Microsoft Visual C++ v14 x64 Redistributable, then restart Glidebridge.',
  language: 'Choose Automatic, English, or Persian for local dictation.',
  helper: 'The local Whisper speech helper stopped. Try typing or press Win+H for optional Windows online dictation.'
}
function failure(code) { return Object.assign(new Error(errors[code]), { code }) }

export function wav(pcm) {
  const data = Buffer.alloc(44 + pcm.length)
  data.write('RIFF')
  data.writeUInt32LE(36 + pcm.length, 4)
  data.write('WAVEfmt ', 8)
  data.writeUInt32LE(16, 16)
  data.writeUInt16LE(1, 20)
  data.writeUInt16LE(1, 22)
  data.writeUInt32LE(16000, 24)
  data.writeUInt32LE(32000, 28)
  data.writeUInt16LE(2, 32)
  data.writeUInt16LE(16, 34)
  data.write('data', 36)
  data.writeUInt32LE(pcm.length, 40)
  pcm.copy(data, 44)
  return data
}
function level(frame) {
  let sum = 0
  for (let i = 0; i < frame.length; i += 2) sum += frame.readInt16LE(i) ** 2
  return Math.sqrt(sum / (frame.length / 2))
}
export function segmenter({ onAudio, onSpeech, onUtterance, onTooShort = () => {}, onTooLong = () => {},
  onCandidate = null, onResumed = () => {}, onUncertain = null }) {
  let before = [], active = [], quiet = 0, loud = 0, floor = 55, discard = false
  let recent = [], peak = 0, attempted = false, quietPeak = 0, softLimit = null
  const wipe = list => { for(const item of list)item.fill(0) }
  const valid = () => loud >= MIN && loud / active.length >= .12
  function consume(frame) {
    const rms = level(frame)
    let voiced = rms > Math.max(130, floor * 2.4)
    onAudio(rms < 35 ? 0 : Math.min(100, Math.round(20 * Math.log10(rms / 35))))
    if (discard) {
      frame.fill(0)
      quiet = voiced ? 0 : quiet + 1
      if (quiet >= END) { discard = false; quiet = 0 }
      return
    }
    if (!active.length) {
      if (voiced) {
        active = [...before, frame]
        before = []
        loud = 1
        quiet = 0
        peak = rms
        attempted = false
        quietPeak = 0
        softLimit = null
        recent = [rms]
        onSpeech()
      } else {
        floor = Math.min(350, floor * .96 + rms * .04)
        before.push(frame)
        if (before.length > DRY) before.shift().fill(0)
      }
      return
    }
    active.push(frame)
    recent.push(rms)
    if(recent.length>6) recent.shift()
    // A steady low fan can keep a plain RMS gate permanently open. A
    // sustained near-flat tail well below speech is ambient, not a command.
    // Do not shorten the pause retrospectively; Silero still gates Whisper.
    if(voiced && recent.length===6 && rms<700 && Math.max(...recent)<Math.min(...recent)*1.10 &&
      (peak>3*rms || active.length<=10)) {
      floor=Math.min(350,Math.max(floor, rms*.7))
      voiced=false
    }
    peak=Math.max(rms,peak)
    // A quieter trailing word ("not", a correction, etc.) can sit below the
    // normal start threshold. Watch for renewed energy relative to THIS
    // pause. Discard the draft and require a new full quiet interval. If the
    // return never reached clear speech, do not act on an ambiguous prefix.
    const limit=softLimit??Math.max(40,quietPeak*1.14+12)
    const soft=!voiced && (softLimit!==null||quiet>=2) && rms>limit
    if (voiced || soft) {
      if(quiet && attempted)onResumed()
      if(voiced){loud++;softLimit=null}
      else softLimit=limit
      quiet=0
      quietPeak=0
    } else {
      quiet++
      quietPeak=Math.max(quietPeak,rms)
    }
    if (active.length >= MAX && quiet < END) {
      wipe(active)
      active = []
      discard = true
      onTooLong()
      return
    }
    if (quiet===4 && !attempted && softLimit===null && onCandidate && valid()) {
      attempted=true
      onCandidate(Buffer.concat(active))
    }
    if (quiet >= END) {
      const uncertain=softLimit!==null && !!onUncertain
      const pcm = !uncertain && valid() ? Buffer.concat(active) : null
      wipe(active)
      active = []
      if (uncertain) onUncertain()
      else if (pcm) onUtterance(pcm)
      else onTooShort()
    }
  }
  consume.clear=()=>{wipe(before);wipe(active);before=[];active=[]}
  return consume
}

export function transcribe({ launch = spawn, executable, model, vad, pcm, cwd, culture = 'auto', signal }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve('')
    // '-f -' defaults the output basename to '-' upstream, disabling its normal
    // stdout callback. Override that basename without enabling any file format.
    const args = ['-m', cwd ? basename(model) : model, '-f', '-', '-l', culture, '-ng', '-t', '4', '-np', '-nt',
      '-nf', '-of', 'no-output-files', '--vad', '-vm', cwd ? basename(vad) : vad, '-vt', '0.55', '-vspd', '300', '-nth', '0.5']
    let child
    try { child = launch(executable, args, { cwd, env: process.platform === 'win32' ? windowsEnv : undefined, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }) }
    catch { return reject(failure('helper')) }
    let settled = false, bytes = 0, chunks = []
    const timer = setTimeout(() => finish(failure('helper')), 60000)
    const abort = () => finish(null, '')
    function finish(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      child.kill()
      chunks = []
      if (error) reject(error)
      else resolve(value)
    }
    signal.addEventListener('abort', abort, { once: true })
    child.on('error', () => finish(failure('helper')))
    child.stdin.on('error', () => {}) // close decides whether VAD produced zero segments
    child.stdout.on('error', () => finish(failure('helper')))
    child.stdout.on('data', data => {
      if (settled) return
      bytes += data.length
      if (bytes > 12000) return finish(failure('helper'))
      chunks.push(data)
    })
    child.on('close', code => {
      if (settled) return
      if ((code >>> 0) === 0xc000001d) return finish(failure('cpu'))
      if ((code >>> 0) === 0xc0000135) return finish(failure('runtime'))
      if (code !== 0) return finish(failure('helper'))
      try {
        finish(null, readTranscript(Buffer.concat(chunks)))
      } catch { finish(failure('helper')) }
    })
    if (signal.aborted) return abort()
    const audio = wav(pcm)
    child.stdin.end(audio, () => audio.fill(0))
  })
}

// One microphone activation (dictation or hands-free). Keep in sync with native/Mic.cs.
export const VOICE_LIMIT_MS = 20 * 60 * 1000

export class Voice {
  constructor({ nativeDir, launch = spawn, recognize = transcribe, check = access, verify = verifyRuntime,
    resident = recognize === transcribe ? openDecoder : null, duration = VOICE_LIMIT_MS }) {
    this.launch = launch
    this.recognize = recognize
    this.check = check
    this.verify = verify
    this.resident = resident
    this.duration = Math.max(1,Math.min(VOICE_LIMIT_MS,duration))
    this.source = join(nativeDir, 'Mic.cs')
    this.decoder = join(nativeDir, 'Decoder.cs')
    this.executable = join(nativeDir, 'whisper', 'whisper-cli.exe')
    this.model = join(nativeDir, 'whisper', 'ggml-base.bin')
    this.vad = join(nativeDir, 'whisper', 'ggml-silero-v6.2.0.bin')
  }
  async listLanguages({ signal } = {}) {
    if (signal?.aborted) throw Object.assign(new Error('Speech language lookup cancelled.'), { name: 'AbortError' })
    return { cultures: [...LANG], defaultCulture: 'auto' }
  }
  async start({ signal, onReady = () => {}, onText = () => {}, onStatus = () => {}, culture = 'auto', handsFree=false }) {
    if (signal.aborted) return
    if (!LANG.includes(culture)) throw failure('language')
    if (this.active && !this.active.aborted) throw Error('Microphone already active.')
    this.active = signal
    const start = Date.now(), local = new AbortController()
    const cancel = () => local.abort()
    signal.addEventListener('abort',cancel,{once:true})
    const host = win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const env = { ...windowsEnv, TEMP:process.env.TEMP, TMP:process.env.TMP }
    const cwd = dirname(this.executable)
    let backend='cli', expiresAt, warmupMs
    const status = event => {
      if (!signal.aborted) onStatus({backend,expiresAt,warmupMs,...event})
    }
    try {
      onStatus({ status: 'starting' })
      try {
        await this.verify(cwd,local.signal)
        if (signal.aborted) return
        await Promise.all([this.executable, this.model, this.vad].map(path => this.check(path)))
      }
      catch { throw failure('model') }
      if (signal.aborted) return
      let worker, workerDied, rejectWorker
      if (this.resident) {
        try {
          worker = await this.resident({launch:this.launch,host,source:this.decoder,cwd,culture,env,
            signal:local.signal,onFailure:error=>{ workerDied=error; rejectWorker?.(error) }})
          backend='resident'
        } catch (err) {
          // Only fall back before capture. Never replay a partial decode.
          if (signal.aborted) return
          if (['runtime','cpu'].includes(err?.code)) throw failure(err.code)
          backend='cli'
        }
      }
      if (signal.aborted) return
      if (workerDied) throw failure('helper')
      const reason=await new Promise((resolve, reject) => {
        let mic
        try { mic = this.launch(host, ['-NoLogo','-NoProfile','-NonInteractive','-Command',MIC_SCRIPT], {
          windowsHide: true, stdio: ['ignore','pipe','ignore'],
          cwd: dirname(this.source), env: { ...env, GLIDE_MIC_SOURCE: this.source }
        }) } catch { return reject(failure('microphone')) }
        let ready = false, finished = false, pending = Buffer.alloc(0)
        let timer = setTimeout(() => stop(failure('microphone')), 30000)
        function stop(error, reason) {
          if (finished) return
          finished = true
          clearTimeout(timer)
          signal.removeEventListener('abort', abort)
          pending.fill(0)
          pending = Buffer.alloc(0)
          consume.clear()
          local.abort()
          mic.kill()
          if (error) reject(error)
          else resolve(reason)
        }
        const abort = () => stop()
        rejectWorker = error => stop(failure(['runtime','cpu'].includes(error?.code) ? error.code : 'helper'))
        const jobs=new SpeechQueue({signal:local.signal,onText,onStatus:status,onFailure:rejectWorker,endpointMs:END*100,
          onOverflow:()=>stop(null,'queue-full'),
          decode:pcm=>worker ? worker.decode(pcm) : this.recognize({launch:this.launch,executable:this.executable,
            model:this.model,vad:this.vad,cwd,pcm,culture,signal:local.signal})})
        const consume = segmenter({
          onAudio: level => onStatus({ status: 'audio', level }),
          onSpeech: () => jobs.speech(),
          onCandidate: worker ? pcm=>jobs.speculate(pcm) : null,
          onResumed: () => jobs.invalidate(),
          onUncertain: handsFree ? ()=>jobs.reject('soft-tail') : null,
          onTooLong: () => jobs.reject('too-long'),
          onTooShort: () => jobs.reject(),
          onUtterance: pcm => jobs.finalize(pcm)
        })
        signal.addEventListener('abort', abort, { once: true })
        mic.on('error', () => stop(failure('microphone')))
        mic.stdout.on('error', () => stop(failure('microphone')))
        mic.on('close', code => ready && code === 0 && Date.now() >= expiresAt-1000 ?
          stop(null, 'expired') : stop(failure('microphone')))
        mic.stdout.on('data', data => {
          if (finished) return
          try {
            if (data.length > 131072) return stop(failure('microphone'))
            pending = Buffer.concat([pending, data])
            if (!ready && pending.length >= MAGIC.length) {
              if (!pending.subarray(0, MAGIC.length).equals(MAGIC)) return stop(failure('microphone'))
              ready = true
              pending = pending.subarray(MAGIC.length)
              warmupMs = Date.now()-start
              expiresAt = Date.now()+this.duration
              clearTimeout(timer)
              timer = setTimeout(()=>stop(null,'expired'),this.duration)
              onReady(culture)
              if (!finished) status({ status:'waiting', culture })
            }
            while (!finished && ready && pending.length >= FRAME) {
              const frame = Buffer.from(pending.subarray(0, FRAME))
              pending.fill(0,0,FRAME)
              pending = pending.subarray(FRAME)
              consume(frame)
            }
          } catch { stop(failure('helper')) }
        })
        if (signal.aborted) abort()
      })
      status({status:'stopped',code:reason})
    } catch (error) {
      if (signal.aborted) return
      status({status:'error',code:error.code??'helper'})
      throw error
    } finally {
      signal.removeEventListener('abort',cancel)
      local.abort()
      if(this.active===signal)this.active=null
    }
  }
}
