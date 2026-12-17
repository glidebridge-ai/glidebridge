// Live mode playback (#19). Reply audio (24 kHz mono PCM16) plays through native/Play.cs in one resident Windows PowerShell child.
// Nothing starts until open(): importing or constructing this adapter has no side effects. Protocol GBPLAY01 (see native/Play.cs).
import {spawn} from 'node:child_process'
import {join,win32} from 'node:path'

const HELLO = 'GBPLAY01'
const systemRoot = process.env.SystemRoot || 'C:\\Windows'
const system32 = win32.join(systemRoot, 'System32')
const script = `$ErrorActionPreference='Stop'
try {
  Add-Type -LiteralPath $env:GLIDE_PLAY_SOURCE
  exit [GlidePlay]::Run()
} catch { exit 1 }`
const fault = (code = 'helper') => Object.assign(new Error('Live playback stopped.'), {code})
const frame = (op, payload = Buffer.alloc(0)) => {
  const head = Buffer.alloc(5)
  head.write(op, 0, 'ascii')
  head.writeUInt32LE(payload.length, 1)
  return Buffer.concat([head, payload])
}

export class Speaker {
  constructor({nativeDir, launch = spawn, rate = 24000, maxBufferMs = 60000, bootTimeout = 20000, cancelTimeout = 1500}) {
    Object.assign(this, {launch, rate, maxBufferMs, bootTimeout, cancelTimeout})
    this.source = join(nativeDir, 'Play.cs')
    this.child = null; this.ready = null; this.idle = new Set(); this.clears = []
    this.reset()
  }
  reset() { this.writtenMs = 0; this.positionMs = 0; this.busy = false }
  // True while audio is queued or playing (the session adds its own tail).
  get playing() { return this.busy }
  onIdle(cb) { this.idle.add(cb); return () => this.idle.delete(cb) }
  // Resolves {startMs} when the helper says GBPLAY01. Rejects with code 'startup-timeout', 'bad-response' or 'helper'.
  open() {
    if (this.ready) return this.ready
    const host = win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const env = {SystemRoot: systemRoot, WINDIR: systemRoot, PATH: system32, TEMP: process.env.TEMP, TMP: process.env.TMP, GLIDE_PLAY_SOURCE: this.source}
    const started = Date.now()
    this.ready = new Promise((resolve, reject) => {
      let child
      try { child = this.launch(host, ['-NoLogo','-NoProfile','-NonInteractive','-Command',script], {windowsHide: true, stdio: ['pipe','pipe','ignore'], env}) }
      catch { this.ready = null; return reject(fault()) }
      this.child = child
      let pending = '', booted = false
      const timer = setTimeout(() => end(fault('startup-timeout')), this.bootTimeout)
      const end = error => {
        clearTimeout(timer)
        if (!booted) { booted = true; reject(error) }
        if (this.child !== child) return
        this.child = null; this.ready = null
        try { child.kill() } catch {}
        this.settle(null)
        this.reset()
      }
      for (const stream of [child, child.stdin, child.stdout]) stream.on('error', () => end(fault()))
      child.on('close', () => end(fault()))
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', data => {
        if (this.child !== child) return
        pending += data
        if (pending.length > 4096) return end(fault('bad-response'))
        let index
        while ((index = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, index).trim()
          pending = pending.slice(index + 1)
          if (!booted) {
            if (line !== HELLO) return end(fault('bad-response'))
            booted = true; clearTimeout(timer)
            resolve({startMs: Date.now() - started})
            continue
          }
          const [kind, a, b, c] = line.split(' '), n = Number(a)
          if (kind === 'P' && Number.isFinite(n) && n >= 0) { this.positionMs = n; continue }
          if (kind === 'I' && Number.isFinite(n) && n >= 0) {
            // Idle is real only when nothing was written after the helper decided it.
            if (Math.floor(this.writtenMs) <= n + 1) { this.busy = false; this.positionMs = this.writtenMs; for (const cb of [...this.idle]) { try { cb() } catch {} } }
            continue
          }
          if (kind === 'C' && Number.isFinite(n) && n >= 0 && Number.isFinite(Number(b)) && /^(?:-|[A-Za-z0-9_-]{1,64})$/.test(c ?? '')) {
            this.reset()
            this.settle({playedMs: n, itemPlayed: Number(b), itemId: c === '-' ? null : c})
            continue
          }
          return end(fault('bad-response'))
        }
      })
    })
    return this.ready
  }
  settle(result) {
    const waiting = this.clears.splice(0)
    for (const done of waiting) done(result ?? {playedMs: 0, itemPlayed: 0, itemId: null})
  }
  // Queues PCM16 mono audio. Throws code 'queue-full' when more than maxBufferMs of audio would be waiting, 'helper' when the helper is not running.
  write(pcm) {
    if (!this.child) throw fault()
    if (!Buffer.isBuffer(pcm) || !pcm.length || pcm.length % 2) throw fault('bad-response')
    const ms = pcm.length / 2 / this.rate * 1000
    if (this.writtenMs - this.positionMs + ms > this.maxBufferMs) throw fault('queue-full')
    this.writtenMs += ms; this.busy = true
    this.send(frame('A', pcm))
  }
  // Starts a new reply item at the next written audio; clear() then says how far into it playback got.
  mark(id) {
    if (!this.child || !/^[A-Za-z0-9_-]{1,64}$/.test(String(id))) return
    this.send(frame('M', Buffer.from(String(id), 'ascii')))
  }
  // Stops sound at once. Resolves what was heard: {playedMs, itemPlayed, itemId}. Without a helper, or when it does not answer in time, zeros (the child is killed).
  clear() {
    if (!this.child) return Promise.resolve({playedMs: 0, itemPlayed: 0, itemId: null})
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.close() }, this.cancelTimeout)
      this.clears.push(result => { clearTimeout(timer); resolve(result) })
      this.send(frame('C'))
    })
  }
  send(data) {
    try { this.child.stdin.write(data) } catch { this.close() }
  }
  // Ends the child. Safe when nothing was started.
  close() {
    const child = this.child
    this.child = null; this.ready = null
    this.settle(null)
    this.reset()
    if (child) { try { child.stdin.end() } catch {} try { child.kill() } catch {} }
  }
}
