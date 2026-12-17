// One resident desktop helper for all chats (#9). Windows PowerShell compiles Desktop.cs,
// Host.cs, Hooks.cs, Editable.cs and Elements.cs (#10) once; requests then travel as frames over stdin/stdout:
// ASCII hello GBDESK01, then a 4-byte little-endian length + UTF-8 JSON, both ways.
// Request {id, op, ...}; reply {id, ok, value | error, code?, effect?}; a frame without id
// is an event ({event:'user-input'} from the #11 takeover hooks), passed to onEvent and to
// subscribe() listeners. One request at a time, FIFO.
// Input that may have reached the helper is never retried: a crash, timeout or protocol
// fault during act is dispatch-unverified. Only a request that was never sent, or a
// read-only one that lost its helper, is rejected with fallback:true (Windows then uses
// its one-shot process). After more than 3 failures in a minute, one-shot mode stays on.
import { spawn } from 'node:child_process'
import { abortError, childEnv, hostArgs, powershell } from './windows.mjs'

export const HELLO = Buffer.from('GBDESK01')
export const MAX_FRAME = 12_000_000
const text = new TextDecoder('utf-8', { fatal:true })

// Fixed text; paths and limits come from the environment, never the command line.
const hostScript = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$WarningPreference = 'SilentlyContinue'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 126 }
$dir = $env:GLIDE_DESKTOP_DIR
try {
  Add-Type -LiteralPath @((Join-Path $dir 'Desktop.cs'), (Join-Path $dir 'Host.cs'), (Join-Path $dir 'Hooks.cs')) -ReferencedAssemblies 'System.Drawing.dll','System.Web.Extensions.dll'
} catch { exit 3 }
$editable = $null
try {
  Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
  $refs = @([System.Windows.Automation.AutomationElement].Assembly.Location,
            [System.Windows.Automation.AutomationProperty].Assembly.Location,
            [System.Windows.Point].Assembly.Location)
  Add-Type -LiteralPath (Join-Path $dir 'Editable.cs') -ReferencedAssemblies $refs
  $editable = [GlideEditable]::Open()
} catch { $editable = $null } # Guarded text then fails closed, as in the one-shot script.
$elements = $null
try {
  Add-Type -LiteralPath (Join-Path $dir 'Elements.cs') -ReferencedAssemblies $refs
  $elements = [GlideElements]::Open()
} catch { $elements = $null } # A capture with elements then returns elementsError and the image.
exit ([GlideHost]::Run($editable, $elements, [int]$env:GLIDE_DESKTOP_IDLE_MS))
`

export function encodeFrame(value) {
  const body = Buffer.from(JSON.stringify(value), 'utf8')
  if (body.length > MAX_FRAME) throw Error('Desktop request too large.')
  const frame = Buffer.alloc(4 + body.length)
  frame.writeUInt32LE(body.length)
  body.copy(frame, 4)
  return frame
}

// Joins split chunks without copying until a whole frame is there. Throws on a bad length or JSON.
export class FrameReader {
  #parts = []
  #size = 0
  constructor(limit = MAX_FRAME) { this.limit = limit }
  push(chunk) {
    this.#parts.push(chunk); this.#size += chunk.length
    const frames = []
    while (this.#size >= 4) {
      if (this.#parts[0].length < 4) this.#parts = [Buffer.concat(this.#parts)]
      const n = this.#parts[0].readUInt32LE(0)
      if (n < 2 || n > this.limit) throw Error('Invalid desktop helper frame.')
      if (this.#size < 4 + n) break
      const all = this.#parts.length === 1 ? this.#parts[0] : Buffer.concat(this.#parts)
      frames.push(JSON.parse(text.decode(all.subarray(4, 4 + n))))
      const rest = all.subarray(4 + n)
      this.#parts = rest.length ? [rest] : []; this.#size = rest.length
    }
    return frames
  }
}

const unavailable = () => Object.assign(Error('The desktop helper is unavailable.'), { fallback:true })
const unverified = why => Object.assign(Error(why + ' Windows input may have partly taken effect. Check the visible result before doing anything else.'),
  { code:'dispatch-unverified', effect:'unverified' })

export class DesktopHost {
  #spawn; #nativeDir; #platform; #now; #opMs; #idleMs; #bootMs; #maxOps; #crashLimit; #crashWindowMs; #onEvent; #log
  #proc = null // {child, ready, dead, retiring, hooked, frames, hello, at, boot}
  #listeners = new Set()
  #queue = []
  #current = null
  #seq = 0
  #ops = 0
  #starts = 0
  #crashes = []
  #fallback = false
  #closed = false
  #idle = null
  constructor({ nativeDir, spawnImpl = spawn, platform = process.platform, now = Date.now, opTimeoutMs = 20_000,
    idleMs = 600_000, bootTimeoutMs = 30_000, maxOps = 500, crashLimit = 3, crashWindowMs = 60_000,
    onEvent = () => {}, log = () => {} }) {
    this.#nativeDir = nativeDir; this.#spawn = spawnImpl; this.#platform = platform; this.#now = now
    this.#opMs = opTimeoutMs; this.#idleMs = idleMs; this.#bootMs = bootTimeoutMs; this.#maxOps = maxOps
    this.#crashLimit = crashLimit; this.#crashWindowMs = crashWindowMs; this.#onEvent = onEvent; this.#log = log
  }

  get usable() { return this.#platform === 'win32' && !this.#fallback && !this.#closed }
  get mode() { return this.usable ? 'host' : 'spawn' }
  get running() { return Boolean(this.#proc?.ready) }
  get pid() { return this.#proc?.child.pid ?? null }

  warm() { if (this.usable && !this.#proc) this.#start() }

  // Event listener (user-input frames); returns the unsubscribe function.
  subscribe(fn) { this.#listeners.add(fn); return () => this.#listeners.delete(fn) }

  request(payload, { signal, isAct = false } = {}) {
    if (signal?.aborted) return Promise.reject(abortError())
    if (!this.usable) return Promise.reject(unavailable())
    return new Promise((resolve, reject) => {
      const job = { id:++this.#seq, payload, isAct, signal, resolve, reject, sent:false, dropped:false, timer:null, proc:null }
      job.onAbort = () => this.#abort(job)
      signal?.addEventListener('abort', job.onAbort, { once:true })
      this.#queue.push(job)
      this.#pump()
    })
  }

  // App quit: no new requests; the helper ends with its stdin and is killed.
  close() {
    this.#closed = true
    clearTimeout(this.#idle)
    for (const job of this.#queue.splice(0)) this.#settle(job, unavailable())
    if (this.#current) { const job = this.#current; this.#current = null; this.#settle(job, job.isAct ? unverified('The desktop helper was closed.') : unavailable()) }
    if (this.#proc) this.#kill(this.#proc)
  }

  #settle(job, error, value) {
    clearTimeout(job.timer)
    job.signal?.removeEventListener('abort', job.onAbort)
    if (job.dropped) return
    job.dropped = true
    if (error) job.reject(error); else job.resolve(value)
  }

  #abort(job) {
    if (job.dropped) return
    const queued = this.#queue.indexOf(job)
    if (queued >= 0) { this.#queue.splice(queued, 1); return this.#settle(job, abortError()) }
    if (job !== this.#current) return
    // Stop must end pending input at once, as the one-shot kill did. A read-only request
    // just loses its caller; its late reply is dropped and the helper stays warm.
    if (job.isAct) {
      this.#current = null
      this.#settle(job, abortError())
      this.#kill(job.proc)
      this.#pump()
    } else {
      job.signal?.removeEventListener('abort', job.onAbort)
      job.dropped = true
      job.reject(abortError())
    }
  }

  #pump() {
    if (this.#current || this.#closed) return
    while (this.#queue.length && this.#queue[0].signal?.aborted) this.#abort(this.#queue[0])
    if (!this.#queue.length) return this.#touch()
    if (!this.usable) { for (const job of this.#queue.splice(0)) this.#settle(job, unavailable()); return }
    if (!this.#proc) this.#start()
    const proc = this.#proc
    if (!proc?.ready) return
    const job = this.#queue.shift()
    clearTimeout(this.#idle)
    this.#current = job
    job.proc = proc
    let frame
    try { frame = encodeFrame({ ...job.payload, id:job.id }) } catch (err) {
      this.#current = null; this.#settle(job, Object.assign(err, { fallback:false })); return this.#pump()
    }
    job.sent = true // From here on, input may reach Windows.
    job.timer = setTimeout(() => this.#timeout(job), this.#opMs)
    try { proc.child.stdin.write(frame, error => { if (error) this.#fail(proc, 'helper') }) }
    catch { this.#fail(proc, 'helper') }
  }

  #start() {
    const nth = ++this.#starts
    let child
    const proc = { child:null, ready:false, dead:false, retiring:false, hooked:false, frames:new FrameReader(), hello:Buffer.alloc(0), at:this.#now(), boot:null }
    this.#proc = proc
    try {
      child = proc.child = this.#spawn(powershell, [...hostArgs, '-Mta', '-Command', hostScript], {
        windowsHide:true, shell:false, cwd:this.#nativeDir, stdio:['pipe','pipe','ignore'],
        env:{ ...childEnv(), GLIDE_DESKTOP_DIR:this.#nativeDir, GLIDE_DESKTOP_IDLE_MS:String(this.#idleMs + 30_000) } })
    } catch { return this.#fail(proc, 'helper') }
    proc.boot = setTimeout(() => this.#fail(proc, 'startup-timeout'), this.#bootMs)
    proc.boot.unref?.()
    child.on('error', () => this.#fail(proc, 'helper'))
    child.stdin.on('error', () => this.#fail(proc, 'helper'))
    child.stdout.on('error', () => this.#fail(proc, 'helper'))
    child.on('close', code => this.#exited(proc, code))
    child.stdout.on('data', chunk => this.#data(proc, chunk, nth))
  }

  #data(proc, chunk, nth) {
    if (proc.dead) return
    try {
      if (!proc.ready) {
        proc.hello = Buffer.concat([proc.hello, chunk])
        const n = Math.min(proc.hello.length, HELLO.length)
        if (!proc.hello.subarray(0, n).equals(HELLO.subarray(0, n))) throw Error('Unexpected desktop helper output.')
        if (proc.hello.length < HELLO.length) return
        chunk = proc.hello.subarray(HELLO.length)
        proc.hello = null
        proc.ready = true
        clearTimeout(proc.boot)
        this.#log({ code:nth === 1 ? 'start' : 'restart', startMs:Math.max(0, this.#now() - proc.at) })
        this.#pump()
        if (!chunk.length) return
      }
      for (const frame of proc.frames.push(chunk)) this.#frame(proc, frame)
    } catch { this.#fail(proc, 'bad-response') }
  }

  #frame(proc, frame) {
    if (frame?.id == null) {
      if (typeof frame?.event !== 'string') return
      for (const fn of [this.#onEvent, ...this.#listeners]) try { fn(frame) } catch { /* an event never affects requests */ }
      return
    }
    const job = this.#current
    if (!job || job.proc !== proc || frame.id !== job.id) throw Error('Unexpected desktop helper reply.')
    this.#current = null
    // A new helper would have no hooks: never retire one that watches for a takeover.
    if (job.payload?.op === 'hooks' && frame.ok) proc.hooked = Number(frame.value?.refs) > 0
    this.#settle(job, null, frame)
    if (++this.#ops >= this.#maxOps && !proc.hooked) { this.#ops = 0; this.#retire(proc) }
    this.#pump()
  }

  // Ends an idle helper through its stdin (it exits by itself, too, a little later).
  #retire(proc) {
    if (proc.dead || proc.retiring) return
    proc.retiring = true
    if (this.#proc === proc) this.#proc = null
    try { proc.child.stdin.end() } catch { /* the process may already be gone */ }
    const kill = setTimeout(() => this.#kill(proc), 5000)
    kill.unref?.()
  }

  #touch() {
    clearTimeout(this.#idle)
    const proc = this.#proc
    if (!proc?.ready || this.#current || this.#queue.length) return
    this.#idle = setTimeout(() => { if (!this.#current && !this.#queue.length && this.#proc === proc && !proc.hooked) this.#retire(proc) }, this.#idleMs)
    this.#idle.unref?.()
  }

  #timeout(job) {
    if (job !== this.#current) return
    this.#current = null
    this.#settle(job, job.isAct ? unverified('The desktop helper did not answer in time.') :
      Error('Windows operation timed out. Check the current state before retrying.'))
    this.#log({ code:'timeout' })
    this.#crash()
    this.#kill(job.proc)
    this.#pump()
  }

  #kill(proc) {
    if (!proc) return
    if (this.#proc === proc) this.#proc = null
    proc.dead = true
    clearTimeout(proc.boot)
    const child = proc.child
    if (child && child.exitCode == null && child.signalCode == null) try { child.kill() } catch { /* already gone */ }
  }

  #exited(proc, code) {
    if (proc.dead) return
    const job = this.#current?.proc === proc ? this.#current : null
    // Administrator: the helper refuses to run, so does every later start. The one-shot process reports why.
    if (!proc.ready && code === 126) { this.#kill(proc); this.#fallback = true; this.#log({ code:'fallback' }); return this.#pump() }
    if (proc.ready && !job) { this.#kill(proc); return this.#pump() } // Idle exit, retire or end of stdin.
    this.#fail(proc, 'helper')
  }

  #fail(proc, code) {
    if (proc.dead) return
    this.#kill(proc)
    this.#log({ code:code === 'helper' ? 'crash' : code })
    this.#crash()
    const job = this.#current?.proc === proc ? this.#current : null
    if (job) {
      this.#current = null
      this.#settle(job, job.isAct ? unverified('The desktop helper stopped during input.') : unavailable())
    }
    // Queued requests were never sent. A helper that cannot start sends them to the one-shot path.
    if (!proc.ready) for (const queued of this.#queue.splice(0)) this.#settle(queued, unavailable())
    this.#pump()
  }

  #crash() {
    const now = this.#now()
    this.#crashes = [...this.#crashes.filter(t => now - t < this.#crashWindowMs), now]
    if (this.#crashes.length > this.#crashLimit && !this.#fallback) { this.#fallback = true; this.#log({ code:'fallback' }) }
  }
}
