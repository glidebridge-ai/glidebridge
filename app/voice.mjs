import { spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import { createHash } from 'node:crypto'
import { availableParallelism } from 'node:os'
import { basename, dirname, join, win32 } from 'node:path'
import { openDecoder, readTranscript } from './voice-worker.mjs'
import { SpeechQueue } from './speech-queue.mjs'
import { TURBO } from './whisper-models.mjs'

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
// #15 spoken replies: microphone frames are dropped while the app speaks and for this
// tail after it stops (device buffer and room echo), so the app never hears itself.
export const OUTPUT_TAIL_MS = 300
// Speech latency switches (#13), each measured alone; anything unknown falls back
// to these defaults. Only threads changed (4 -> 'auto'): it passed every gate in
// the Windows bench (docs/TESTING.md). handsFreeEnd 6 and greedy did not.
export const SPEECH_TUNING = Object.freeze({ handsFreeEnd: END, strategy: 'beam', threads: 'auto' })
export function speechTuning(input) {
  const out = {}
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out
  if (Number.isInteger(input.handsFreeEnd) && input.handsFreeEnd >= 6 && input.handsFreeEnd <= END) out.handsFreeEnd = input.handsFreeEnd
  if (['beam', 'greedy'].includes(input.strategy)) out.strategy = input.strategy
  if (input.threads === 'auto' || Number.isInteger(input.threads) && input.threads >= 1 && input.threads <= 8) out.threads = input.threads
  return out
}
// 'auto' = half the logical processors (about the physical cores), clamped to 4..8 (fewer than 4 threads was not measured).
// Half the logical processors never exceeds the physical cores on 2-way SMT.
export const speechThreads = (threads, cores = availableParallelism) =>
  threads === 'auto' ? Math.max(4, Math.min(8, Math.floor(cores() / 2))) : threads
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
  onCandidate = null, onResumed = () => {}, onUncertain = null, end = END }) {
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
      if (quiet >= end) { discard = false; quiet = 0 }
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
    if (active.length >= MAX && quiet < end) {
      wipe(active)
      active = []
      discard = true
      onTooLong()
      return
    }
    // The draft decode starts 400 ms before the end (at 400 ms quiet when end is 800 ms).
    if (quiet===Math.max(2,end-4) && !attempted && softLimit===null && onCandidate && valid()) {
      attempted=true
      onCandidate(Buffer.concat(active))
    }
    if (quiet >= end) {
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
  // Ends the phrase being heard now (Live with Whisper on this PC: the app starts to speak, so the user's turn is over): a valid phrase goes to onUtterance.
  consume.flush=()=>{
    wipe(before);before=[]
    if(!active.length)return
    const pcm=valid()?Buffer.concat(active):null
    wipe(active);active=[];quiet=0;softLimit=null
    if(pcm)onUtterance(pcm);else onTooShort()
  }
  return consume
}

// Voice passes the resolved strategy and thread count; these defaults match Decoder.cs Run(culture).
export function transcribe({ launch = spawn, executable, model, vad, pcm, cwd, culture = 'auto', signal,
  strategy = 'beam', threads = 4 }) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return resolve('')
    // '-f -' defaults the output basename to '-' upstream, disabling its normal
    // stdout callback. Override that basename without enabling any file format.
    // Greedy is beam size 1 in whisper-cli, the same as whisper_full_default_params(0) in native/Decoder.cs.
    // The bundled model is named relative to cwd; the downloaded turbo model keeps its full path and runs without flash attention (as Decoder.cs).
    const bundled = cwd && dirname(model) === cwd, turbo = basename(model) === TURBO.file
    const args = ['-m', bundled ? basename(model) : model, '-f', '-', '-l', culture, '-ng', '-t', String(threads), ...strategy === 'greedy' ? ['-bs', '1'] : [], ...turbo ? ['-nfa'] : [], '-np', '-nt',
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
// Main-app dictation (record first, then convert): the longest recording. 5 minutes of 16 kHz PCM16 is 9.6 MB in memory.
export const DICTATION_LIMIT_MS = 5 * 60 * 1000
// One decode gets at most MAX frames (20 s): the resident decoder and Decoder.cs refuse more than 640000 bytes, and the CLI (60 s),
// the resident decoder (60 s) and a speech server (30 s, 2000 characters) keep the limits they have for one phrase today.
// A piece ends at the quietest 100 ms of its last LOOK frames (the latest one on a tie, so pieces stay long), so a cut rarely splits a word. A piece with fewer than MIN frames
// above the segmenter's lowest speech level (130) is silence and is not decoded (Whisper can invent words in silence).
const LOOK = 80
export function splitRecording(pcm, { piece = MAX, look = LOOK } = {}) {
  const frames = Math.floor(pcm.length / FRAME), out = []
  const rms = i => level(pcm.subarray(i * FRAME, (i + 1) * FRAME))
  for (let start = 0; start < frames;) {
    let end = Math.min(frames, start + piece)
    if (end < frames) {
      let best = end - 1, low = Infinity
      for (let i = Math.max(start + 1, end - look); i < end; i++) { const r = rms(i); if (r <= low) { low = r; best = i } }
      end = best + 1
    }
    let loud = 0
    for (let i = start; i < end && loud < MIN; i++) if (rms(i) > 130) loud++
    if (loud >= MIN) out.push(pcm.subarray(start * FRAME, end * FRAME))
    start = end
  }
  return out
}

export class Voice {
  constructor({ nativeDir, launch = spawn, recognize = transcribe, check = access, verify = verifyRuntime,
    resident = recognize === transcribe ? openDecoder : null, duration = VOICE_LIMIT_MS, cores = availableParallelism }) {
    this.launch = launch
    this.cores = cores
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
    this.muted = false
    this.mutedUntil = 0
  }
  // #15 microphone gate: on while a spoken reply plays; off starts the OUTPUT_TAIL_MS tail.
  mute(on) {
    if (on) this.muted = true
    else if (this.muted) { this.muted = false; this.mutedUntil = Date.now() + OUTPUT_TAIL_MS }
  }
  async listLanguages({ signal } = {}) {
    if (signal?.aborted) throw Object.assign(new Error('Speech language lookup cancelled.'), { name: 'AbortError' })
    return { cultures: [...LANG], defaultCulture: 'auto' }
  }
  // The microphone child (Mic.cs) shared by start() and capture(): 100 ms frames, the mute gate (frames are zeroed and dropped while
  // muted and during the tail), the duration cap. `setup(stop)` runs once the child exists and returns the hooks
  // {onFrame(frame), onGate(), onStop(), onReady(expiresAt)}. Resolves the reason ('expired', or undefined after abort); rejects with failure('microphone').
  openMic({ host, env, signal, local, duration, setup }) {
    return new Promise((resolve, reject) => {
      let mic
      try { mic = this.launch(host, ['-NoLogo','-NoProfile','-NonInteractive','-Command',MIC_SCRIPT], {
        windowsHide: true, stdio: ['ignore','pipe','ignore'],
        cwd: dirname(this.source), env: { ...env, GLIDE_MIC_SOURCE: this.source }
      }) } catch { return reject(failure('microphone')) }
      let ready = false, finished = false, pending = Buffer.alloc(0), gated = false, expiresAt, hooks = {}
      let timer = setTimeout(() => stop(failure('microphone')), 30000)
      function stop(error, reason) {
        if (finished) return
        finished = true
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        pending.fill(0)
        pending = Buffer.alloc(0)
        hooks.onStop?.()
        local.abort()
        mic.kill()
        if (error) reject(error)
        else resolve(reason)
      }
      const abort = () => stop()
      hooks = setup(stop) ?? {}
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
            expiresAt = Date.now()+duration
            clearTimeout(timer)
            timer = setTimeout(()=>stop(null,'expired'),duration)
            hooks.onReady?.(expiresAt)
          }
          while (!finished && ready && pending.length >= FRAME) {
            const frame = Buffer.from(pending.subarray(0, FRAME))
            pending.fill(0,0,FRAME)
            pending = pending.subarray(FRAME)
            if (this.muted || Date.now() < this.mutedUntil) {
              frame.fill(0)
              if (!gated) { gated = true; hooks.onGate?.() }
              continue
            }
            gated = false
            hooks.onFrame?.(frame)
          }
        } catch { stop(failure('helper')) }
      })
      if (signal.aborted) abort()
    })
  }
  // Live mode (#19): raw 16 kHz mono PCM16 frames of 3200 bytes, no speech server. Same child, same single-microphone
  // lock, same mute gate and tail, same 'expired' end as start(). Each frame is zeroed after onFrame returns. Resolves the end reason.
  // `words` (realtime with Whisper on this PC): the same frames also go to liveWords (after the mute gate, so muted frames never reach Whisper).
  async capture({ signal, onReady = () => {}, onFrame, onStatus = () => {}, duration, words = null }) {
    if (signal.aborted) return
    if (this.active && !this.active.aborted) throw Error('Microphone already active.')
    this.active = signal
    this.muted = false
    this.mutedUntil = 0
    const local = new AbortController()
    const cancel = () => local.abort()
    signal.addEventListener('abort',cancel,{once:true})
    const host = win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const env = { ...windowsEnv, TEMP:process.env.TEMP, TMP:process.env.TMP }
    const limit = Math.max(1, Math.min(VOICE_LIMIT_MS, duration ?? this.duration))
    const heard = words ? this.liveWords({ ...words, signal: local.signal }) : null
    try {
      onStatus({ status: 'starting' })
      const reason = await this.openMic({ host, env, signal, local, duration: limit, setup: () => ({
        onFrame: frame => { try { const rms = level(frame); onStatus({ status: 'audio', level: rms < 35 ? 0 : Math.min(100, Math.round(20 * Math.log10(rms / 35))) }); onFrame(frame); heard?.frame(frame) } finally { frame.fill(0) } },
        onGate: () => { heard?.gate(); onStatus({ status: 'audio', level: 0 }) },
        onStop: () => heard?.stop(),
        onReady: at => { onStatus({ status: 'waiting', expiresAt: at }); onReady(at) }
      }) })
      if (!signal.aborted) onStatus({ status: 'stopped', code: reason })
      return reason
    } catch (error) {
      if (signal.aborted) return
      onStatus({ status: 'error', code: error.code ?? 'helper' })
      throw error
    } finally {
      signal.removeEventListener('abort',cancel)
      local.abort()
      if (this.active === signal) this.active = null
    }
  }
  // Main-app dictation (record first, then convert): the microphone into memory; nothing is decoded while it records. Same child, lock,
  // mute gate and level events as capture(). Resolves {pcm, reason} when the signal aborts (Add, Cancel, Stop) or at the limit ('expired').
  async record({ signal, onReady = () => {}, onStatus = () => {}, duration = DICTATION_LIMIT_MS }) {
    const frames = []
    try {
      const reason = await this.capture({ signal, onReady, onStatus, duration: Math.min(DICTATION_LIMIT_MS, duration), onFrame: frame => { frames.push(Buffer.from(frame)) } })
      return { pcm: Buffer.concat(frames), reason }
    } finally { for (const frame of frames) frame.fill(0) }
  }
  // Main-app dictation: one whole recording to text, in pieces (splitRecording), one after another, joined with spaces. `stt`: a speech
  // server (no local fallback; its SttError is passed on). Else Whisper on this PC: `model` is the verified turbo path or null (base);
  // resident decoder, else the CLI, as in start(). onProgress({done,total}) before each piece. An abort resolves ''.
  async transcribeRecording({ pcm, signal, culture = 'auto', stt = null, model = null, tuning, onProgress = () => {} }) {
    if (!LANG.includes(culture)) throw failure('language')
    const pieces = splitRecording(pcm)
    if (!pieces.length || signal.aborted) return ''
    const local = new AbortController(), cancel = () => local.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const tune = { ...SPEECH_TUNING, ...speechTuning(tuning) }, strategy = tune.strategy, threads = speechThreads(tune.threads, this.cores)
    const texts = []
    try {
      let decode = piece => stt.transcribe(piece, { signal: local.signal, language: culture })
      if (!stt) {
        const host = win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        const env = { ...windowsEnv, TEMP:process.env.TEMP, TMP:process.env.TMP }
        const cwd = dirname(this.executable), turbo = typeof model === 'string' && basename(model) === TURBO.file, modelPath = turbo ? model : this.model
        try {
          await this.verify(cwd, local.signal)
          await Promise.all([this.executable, modelPath, this.vad].map(path => this.check(path)))
        } catch { if (signal.aborted) return ''; throw failure('model') }
        let worker = null
        if (this.resident && !signal.aborted) {
          try {
            worker = await this.resident({ launch:this.launch, host, source:this.decoder, cwd, culture, env, strategy, threads, model: turbo ? model : '',
              signal: local.signal, onFailure: () => {} })
          } catch (err) {
            if (signal.aborted) return ''
            if (['runtime','cpu'].includes(err?.code)) throw failure(err.code)
          }
        }
        decode = piece => worker ? worker.decode(piece) : this.recognize({ launch:this.launch, executable:this.executable, model:modelPath, vad:this.vad,
          cwd, pcm:piece, culture, strategy, threads, signal:local.signal })
      }
      for (const [done, piece] of pieces.entries()) {
        if (signal.aborted) return ''
        onProgress({ done, total: pieces.length })
        const text = await decode(piece)
        if (typeof text === 'string' && text.trim()) texts.push(text.trim())
      }
      return signal.aborted ? '' : texts.join(' ')
    } catch (error) {
      if (signal.aborted) return ''
      if (error?.stt) throw error
      throw failure(['model','runtime','cpu','language'].includes(error?.code) ? error.code : 'helper')
    } finally {
      signal.removeEventListener('abort', cancel)
      local.abort()
    }
  }
  // Live with Whisper on this PC: a local segmenter + Whisper decoder (resident, else the CLI, as in start()) over copies of the Live frames. Nothing is sent.
  // A Whisper failure never stops the microphone or Live: onFailure(error) is called once (codes model, cpu, runtime, language, queue-full, helper) and
  // Whisper stops. onBusy(true|false): a phrase is being heard or written. `model`: the verified turbo path or a promise of it (null = base).
  // The gate (the app speaks) ends the phrase being heard: it is written, not dropped. Returns {frame, gate, stop}.
  liveWords({ signal, culture = 'auto', model = null, onText = () => {}, onBusy = () => {}, onFailure = () => {} }) {
    const local = new AbortController(), cancel = () => local.abort()
    signal.addEventListener('abort', cancel, { once: true })
    const host = win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const env = { ...windowsEnv, TEMP:process.env.TEMP, TMP:process.env.TMP }
    const cwd = dirname(this.executable), strategy = SPEECH_TUNING.strategy, threads = speechThreads(SPEECH_TUNING.threads, this.cores)
    let dead = false, busy = false, worker = null, modelPath = this.model, jobs = null, consume = null
    const update = () => { const now = !dead && !!jobs && (jobs.speaking || jobs.depth > 0); if (now !== busy) { busy = now; onBusy(now) } }
    const fail = error => {
      if (dead || local.signal.aborted) return
      dead = true
      local.abort()
      consume?.clear()
      update()
      onFailure(Object.assign(new Error('Whisper on this PC stopped.'), { code: ['model','cpu','runtime','language','queue-full'].includes(error?.code) ? error.code : 'helper' }))
    }
    const ready = (async () => {
      if (!LANG.includes(culture)) throw failure('language')
      const path = await model
      const turbo = typeof path === 'string' && basename(path) === TURBO.file
      if (turbo) modelPath = path
      try {
        await this.verify(cwd, local.signal)
        await Promise.all([this.executable, modelPath, this.vad].map(file => this.check(file)))
      } catch { throw failure('model') }
      if (!this.resident || local.signal.aborted) return
      try {
        worker = await this.resident({ launch:this.launch, host, source:this.decoder, cwd, culture, env, strategy, threads, model: turbo ? path : '',
          signal: local.signal, onFailure: fail })
      } catch (err) {
        // As in start(): no resident decoder means the CLI, except for these two.
        if (['runtime','cpu'].includes(err?.code)) throw failure(err.code)
      }
    })()
    ready.catch(fail)
    jobs = new SpeechQueue({ signal: local.signal, endpointMs: END * 100, onStatus: update, onFailure: fail,
      onText: text => { if (!dead) onText(text); update() },
      onOverflow: () => fail({ code: 'queue-full' }),
      decode: pcm => ready.then(() => worker ? worker.decode(pcm) : this.recognize({ launch:this.launch, executable:this.executable,
        model:modelPath, vad:this.vad, cwd, pcm, culture, strategy, threads, signal:local.signal })) })
    consume = segmenter({ end: END, onAudio: () => {},
      onSpeech: () => jobs.speech(),
      onCandidate: pcm => worker ? jobs.speculate(pcm) : pcm.fill(0),
      onResumed: () => jobs.invalidate(),
      onTooLong: () => jobs.reject('too-long'),
      onTooShort: () => jobs.reject(),
      onUtterance: pcm => jobs.finalize(pcm) })
    const guard = run => { if (dead || local.signal.aborted) return; try { run() } catch (error) { fail(error) } }
    return {
      frame: frame => guard(() => consume(Buffer.from(frame))),
      gate: () => guard(() => consume.flush()),
      stop: () => { signal.removeEventListener('abort', cancel); consume.clear(); local.abort() }
    }
  }
  // `stt` (#25): an optional speech server {transcribe(pcm,{signal,language})}. With it the phrases are sent there instead of to local Whisper; there is no local fallback, and a failure stops the microphone with the server's error.
  // `model` (Phase 3): the full path of the downloaded large-v3-turbo file that main verified (app/whisper-models.mjs resolve); else the bundled base.
  async start({ signal, onReady = () => {}, onText = () => {}, onStatus = () => {}, culture = 'auto', handsFree=false, tuning, stt = null, model = null }) {
    if (signal.aborted) return
    if (!LANG.includes(culture)) throw failure('language')
    if (this.active && !this.active.aborted) throw Error('Microphone already active.')
    this.active = signal
    this.muted = false
    this.mutedUntil = 0
    const start = Date.now(), local = new AbortController()
    const cancel = () => local.abort()
    signal.addEventListener('abort',cancel,{once:true})
    const host = win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const env = { ...windowsEnv, TEMP:process.env.TEMP, TMP:process.env.TMP }
    const cwd = dirname(this.executable)
    let backend=stt ? 'cloud' : 'cli', expiresAt, warmupMs
    // Only hands-free uses a shorter end of speech; dictation keeps END.
    const tune = { ...SPEECH_TUNING, ...speechTuning(tuning) }, end = handsFree ? tune.handsFreeEnd : END
    const strategy = tune.strategy, threads = speechThreads(tune.threads, this.cores), endpointMs = end*100
    const turbo = !stt && typeof model === 'string' && basename(model) === TURBO.file, modelPath = turbo ? model : this.model
    const modelName = stt ? undefined : turbo ? 'large-v3-turbo' : 'base'
    const status = event => {
      if (!signal.aborted) onStatus({backend,expiresAt,warmupMs,endpointMs,strategy,threads,model:modelName,...event})
    }
    try {
      onStatus({ status: 'starting' })
      if (!stt) {
        try {
          await this.verify(cwd,local.signal)
          if (signal.aborted) return
          await Promise.all([this.executable, modelPath, this.vad].map(path => this.check(path)))
        }
        catch { throw failure('model') }
      }
      if (signal.aborted) return
      let worker, workerDied, rejectWorker
      if (this.resident && !stt) {
        try {
          worker = await this.resident({launch:this.launch,host,source:this.decoder,cwd,culture,env,strategy,threads,model:turbo?model:'',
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
      const reason=await this.openMic({ host, env, signal, local, duration: this.duration, setup: stop => {
        rejectWorker = error => stop(error?.stt ? error : failure(['runtime','cpu'].includes(error?.code) ? error.code : 'helper'))
        const jobs=new SpeechQueue({signal:local.signal,onText,onStatus:status,onFailure:rejectWorker,endpointMs,
          onOverflow:()=>stop(null,'queue-full'),
          decode:pcm=>stt ? stt.transcribe(pcm,{signal:local.signal,language:culture}) : worker ? worker.decode(pcm) : this.recognize({launch:this.launch,executable:this.executable,
            model:modelPath,vad:this.vad,cwd,pcm,culture,strategy,threads,signal:local.signal})})
        const consume = segmenter({
          end,
          onAudio: level => onStatus({ status: 'audio', level }),
          onSpeech: () => jobs.speech(),
          onCandidate: worker ? pcm=>jobs.speculate(pcm) : null,
          onResumed: () => jobs.invalidate(),
          onUncertain: handsFree ? ()=>jobs.reject('soft-tail') : null,
          onTooLong: () => jobs.reject('too-long'),
          onTooShort: () => jobs.reject(),
          onUtterance: pcm => jobs.finalize(pcm)
        })
        return {
          onFrame: consume,
          // Gate: a phrase cut by the gate is discarded, not sent.
          onGate: () => { consume.clear(); jobs.reject(); onStatus({ status: 'audio', level: 0 }) },
          onStop: () => consume.clear(),
          onReady: at => {
            expiresAt = at
            warmupMs = Date.now()-start
            onReady(culture)
            status({ status:'waiting', culture })
          }
        }
      } })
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
