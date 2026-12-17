import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DesktopHost, FrameReader, HELLO, encodeFrame, MAX_FRAME } from '../app/desktop-host.mjs'
import { Windows, DESKTOP_PROBE_EDGE } from '../app/windows.mjs'

// Fake helper processes only: no PowerShell, screenshots or input. The last test is a
// passive real-helper check that runs only with GLIDE_TEST_DESKTOP_HOST=1 on Windows.
const tick = async (n = 6) => { for (let i = 0; i < n; i++) await new Promise(resolve => setImmediate(resolve)) }
const isHost = args => String(args.at(-1)).includes('[GlideHost]::Run')

function fakes({ oneShot } = {}) {
  const hosts = [], shots = []
  function spawnImpl(exe, args, opts) {
    const child = Object.assign(new EventEmitter(), {
      pid:4000 + hosts.length + shots.length, exe, args, opts, stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
      exitCode:null, signalCode:null, requests:[], raw:'', ended:false,
      kill() { if (this.exitCode != null || this.signalCode != null) return; this.killed = true; this.signalCode = 'SIGTERM'; this.emit('close', null) },
      exit(code = 0) { this.exitCode = code; this.emit('close', code) },
      hello() { this.stdout.write(HELLO) },
      send(value) { this.stdout.write(encodeFrame(value)) },
      answer(value, i = -1) { this.send({ id:this.requests.at(i).id, ok:true, value }) }
    })
    if (isHost(args)) {
      const reader = new FrameReader()
      child.stdin.on('data', b => { for (const f of reader.push(b)) child.requests.push(f) })
      child.stdin.on('finish', () => { child.ended = true })
      hosts.push(child)
    } else {
      child.stdin.on('data', b => { child.raw += b.toString('utf8') })
      if (oneShot) child.stdin.once('finish', () => { const [body, code = 0] = oneShot(JSON.parse(child.raw)); child.stdout.write(JSON.stringify(body)); child.exitCode = code; child.emit('close', code) })
      shots.push(child)
    }
    return child
  }
  return { hosts, shots, spawnImpl }
}

function makeHost(options = {}) {
  const f = fakes(options)
  const logs = [], events = []
  let now = 1_750_000_000_000
  const host = new DesktopHost({ nativeDir:'C:\\App\\native', spawnImpl:f.spawnImpl, platform:'win32', now:() => now,
    log:e => logs.push(e), onEvent:e => events.push(e), ...options.host })
  return { ...f, host, logs, events, advance:ms => { now += ms } }
}

// Same transport shape as tests/windows.test.mjs: a JPEG marker skeleton and a fake pixel hash.
const primary = { id:'display-1', left:0, top:0, width:2880, height:1620, dpiX:144, dpiY:144, primary:true }
function fakeFrame(at, color = 1) {
  const size = Buffer.alloc(4); size.writeUInt16BE(810, 0); size.writeUInt16BE(1440, 2)
  const jpeg = Buffer.concat([Buffer.from('ffd8ffc0000b08', 'hex'), size, Buffer.from('01011100ffda000801010000003f00', 'hex'), Buffer.from([color, 0, 0xff, 0xd9])])
  return { at, width:1440, height:810, display:primary, region:{ x:0, y:0, width:2880, height:1620 }, cursor:{ x:154, y:162 }, focusOutsideAssistant:true,
    excludedRegions:[], foreground:'127:22:1:2:0:0:1440:900:144', displayState:'display-1:stamp', desktopState:'stable-layout',
    mime:'image/jpeg', data:jpeg.toString('base64'), pixelHash:createHash('sha256').update('pixels:' + color).digest('hex'), encodeMs:3 }
}

test('frames: split byte by byte, joined, split UTF-8, oversize and bad JSON', () => {
  const a = encodeFrame({ id:1, ok:true, value:{ text:'سلام ✓' } }), b = encodeFrame({ event:'later' })
  const reader = new FrameReader(), got = []
  for (const byte of Buffer.concat([a, b])) got.push(...reader.push(Buffer.from([byte])))
  assert.deepEqual(got, [{ id:1, ok:true, value:{ text:'سلام ✓' } }, { event:'later' }])
  assert.deepEqual(new FrameReader().push(Buffer.concat([a, b, a.subarray(0, 3)])).length, 2)
  assert.equal(a.readUInt32LE(0), a.length - 4)
  const big = Buffer.alloc(4); big.writeUInt32LE(MAX_FRAME + 1)
  assert.throws(() => new FrameReader().push(big), /Invalid desktop helper frame/)
  const bad = Buffer.from('xx{'), head = Buffer.alloc(4); head.writeUInt32LE(bad.length)
  assert.throws(() => new FrameReader().push(Buffer.concat([head, bad])))
  const broken = Buffer.from([0xff, 0xfe]), h2 = Buffer.alloc(4); h2.writeUInt32LE(2)
  assert.throws(() => new FrameReader().push(Buffer.concat([h2, broken])), 'invalid UTF-8 fails closed')
})

test('one process; hello split over chunks, then requests and replies in order', async () => {
  const { host, hosts, logs } = makeHost()
  const first = host.request({ op:'list' }), second = host.request({ op:'list' })
  assert.equal(hosts.length, 1)
  const [child] = hosts
  assert.ok(child.args.includes('-Mta') && child.args.includes('-NonInteractive'))
  assert.equal(child.opts.env.GLIDE_DESKTOP_DIR, 'C:\\App\\native')
  assert.equal(child.opts.env.GLIDE_DESKTOP_IDLE_MS, '630000')
  assert.deepEqual(child.opts.stdio, ['pipe', 'pipe', 'ignore'])
  child.stdout.write(HELLO.subarray(0, 3)); await tick()
  assert.equal(child.requests.length, 0)
  // The rest of the hello and an early event arrive in the same chunk.
  child.stdout.write(Buffer.concat([HELLO.subarray(3), encodeFrame({ event:'ready-later' })])); await tick()
  assert.equal(child.requests.length, 1, 'one request at a time')
  assert.deepEqual(child.requests[0], { op:'list', id:1 })
  child.answer({ displays:[1] }); await tick()
  assert.deepEqual(await first, { id:1, ok:true, value:{ displays:[1] } })
  assert.equal(child.requests.length, 2)
  child.send({ id:2, ok:false, error:'Nope.' })
  assert.deepEqual(await second, { id:2, ok:false, error:'Nope.' })
  assert.equal(logs[0].code, 'start')
  host.close()
})

test('a wrong hello or no hello sends the request to the one-shot path, never to a half-started helper', async () => {
  const { host, hosts } = makeHost({ host:{ bootTimeoutMs:30 } })
  const p = host.request({ op:'act' }, { isAct:true })
  hosts[0].stdout.write('{"error":"Restart"}')
  await assert.rejects(p, e => e.fallback === true && e.code === undefined)
  assert.equal(hosts[0].requests.length, 0)
  const q = host.request({ op:'act' }, { isAct:true })
  await assert.rejects(q, e => e.fallback === true, 'boot timeout: nothing was sent, so a one-shot run is safe')
  assert.equal(hosts[1].requests.length, 0)
  assert.equal(host.mode, 'host')
  host.close()
})

test('timeout: read request fails without fallback; act is dispatch-unverified; both kill the helper', async () => {
  const { host, hosts, logs } = makeHost({ host:{ opTimeoutMs:20 } })
  const read = host.request({ op:'capture' })
  hosts[0].hello()
  await assert.rejects(read, e => /timed out/.test(e.message) && e.fallback !== true && e.code === undefined)
  assert.ok(hosts[0].killed)
  const act = host.request({ op:'act' }, { isAct:true })
  hosts[1].hello()
  await assert.rejects(act, e => e.code === 'dispatch-unverified' && e.effect === 'unverified' && e.fallback !== true)
  assert.ok(hosts[1].killed)
  assert.equal(logs.filter(l => l.code === 'timeout').length, 2)
  host.close()
})

test('helper dies during act: dispatch-unverified through Windows, and the input is never sent again', async () => {
  const { host, hosts, shots, spawnImpl } = makeHost()
  let now = 1_750_000_000_000
  const w = new Windows({ nativeDir:'C:\\App\\native', spawnImpl, platform:'win32', now:() => now, host })
  const shot = w.capture()
  hosts[0].hello(); await tick()
  assert.equal(hosts[0].requests[0].op, 'capture')
  assert.equal(hosts[0].requests[0].ownPid, process.pid)
  assert.equal(hosts[0].requests[0].source, undefined, 'the helper already knows its sources')
  hosts[0].answer(fakeFrame(now))
  const frame = await shot
  const act = w.act({ frame, action:{ kind:'click', x:10, y:10 } })
  await tick()
  assert.equal(hosts[0].requests[1].op, 'act')
  hosts[0].exit(3221225477)
  await assert.rejects(act, e => e.code === 'dispatch-unverified' && e.effect === 'unverified')
  await tick()
  assert.equal(shots.length, 0, 'no one-shot retry of input')
  assert.equal(hosts.length, 1, 'no new helper for the same input')
  host.close()
})

test('helper dies during a read request: Windows falls back to one one-shot process', async () => {
  const at = 1_750_000_000_000
  const { host, hosts, shots, spawnImpl } = makeHost({ oneShot:q => [fakeFrame(at, 2)] })
  const w = new Windows({ nativeDir:'C:\\App\\native', spawnImpl, platform:'win32', now:() => at, host })
  const shot = w.capture()
  hosts[0].hello(); await tick()
  hosts[0].exit(1)
  const frame = await shot
  assert.equal(frame.width, 1440)
  assert.equal(shots.length, 1)
  assert.equal(JSON.parse(shots[0].raw).op, 'capture')
  assert.ok(String(shots[0].args.at(-1)).includes('Add-Type -LiteralPath $q.source'))
  host.close()
})

test('native error replies keep the one-shot classification', async () => {
  const { host, hosts, spawnImpl } = makeHost()
  let now = 1_750_000_000_000
  const w = new Windows({ nativeDir:'C:\\App\\native', spawnImpl, platform:'win32', now:() => now, host })
  const shot = w.capture(); hosts[0].hello(); await tick(); hosts[0].answer(fakeFrame(now))
  const frame = await shot
  const act = w.act({ frame, action:{ kind:'click', x:10, y:10 } }); await tick()
  hosts[0].send({ id:hosts[0].requests[1].id, ok:false, error:'Cursor moved after capture. Capture again.', code:'cursor-stale', effect:'none' })
  await assert.rejects(act, e => e.code === 'cursor-stale' && e.effect === 'none')
  const read = w.listDisplays(); await tick()
  hosts[0].send({ id:hosts[0].requests[2].id, ok:false, error:'Bad.', code:'cursor-stale', effect:'none' })
  await assert.rejects(read, e => e.message === 'Bad.' && e.code === undefined, 'only act certifies a code')
  host.close()
})

test('more than 3 failures within a minute: one-shot mode for the rest of the session', async () => {
  const { host, hosts, logs, advance } = makeHost()
  for (let i = 0; i < 3; i++) {
    const p = host.request({ op:'list' }); hosts[i].exit(1)
    await assert.rejects(p, e => e.fallback === true)
    advance(1000)
  }
  assert.equal(host.mode, 'host', 'three failures are tolerated')
  advance(60_000)
  const p = host.request({ op:'list' }); hosts[3].exit(1)
  await assert.rejects(p, e => e.fallback === true)
  assert.equal(host.mode, 'host', 'old failures leave the window')
  for (let i = 4; i < 7; i++) { const q = host.request({ op:'list' }); hosts[i].exit(1); await assert.rejects(q); advance(1000) }
  assert.equal(host.mode, 'spawn')
  assert.equal(logs.filter(l => l.code === 'fallback').length, 1)
  await assert.rejects(host.request({ op:'list' }), e => e.fallback === true)
  host.warm()
  assert.equal(hosts.length, 7, 'no more helper starts')
})

test('administrator refusal switches to the one-shot path at once', async () => {
  const { host, hosts } = makeHost()
  const p = host.request({ op:'list' }); hosts[0].exit(126)
  await assert.rejects(p, e => e.fallback === true)
  assert.equal(host.mode, 'spawn')
})

test('idle: the app retires the helper through stdin; a self exit while idle is no crash', async () => {
  const { host, hosts, logs } = makeHost({ host:{ idleMs:15 } })
  host.warm(); hosts[0].hello(); await tick()
  assert.equal(host.running, true)
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(hosts[0].ended, true, 'stdin closed after the idle limit')
  hosts[0].exit(0)
  assert.equal(host.running, false)
  const p = host.request({ op:'list' })
  assert.equal(hosts.length, 2)
  hosts[1].hello(); await tick(); hosts[1].answer({ displays:[] })
  assert.equal((await p).ok, true)
  hosts[1].exit(0) // The helper's own idle limit.
  const q = host.request({ op:'list' }); hosts[2].hello(); await tick(); hosts[2].answer({ displays:[] })
  await q
  assert.equal(logs.filter(l => l.code === 'crash').length, 0)
  assert.deepEqual(logs.map(l => l.code), ['start', 'restart', 'restart'])
  host.close()
})

test('the helper is recycled after maxOps replies', async () => {
  const { host, hosts } = makeHost({ host:{ maxOps:2 } })
  for (let i = 0; i < 2; i++) { const p = host.request({ op:'list' }); if (!i) hosts[0].hello(); await tick(); hosts[0].answer({}); await p }
  await tick()
  assert.equal(hosts[0].ended, true)
  const p = host.request({ op:'list' }); assert.equal(hosts.length, 2); hosts[1].hello(); await tick(); hosts[1].answer({}); await p
  host.close()
})

test('Stop: act kills the helper at once; a read request leaves it warm and drops the late reply; queued requests are removed', async () => {
  const { host, hosts, logs } = makeHost()
  const stop = new AbortController()
  const act = host.request({ op:'act' }, { isAct:true, signal:stop.signal })
  const queued = new AbortController(), behind = host.request({ op:'list' }, { signal:queued.signal })
  hosts[0].hello(); await tick()
  queued.abort()
  await assert.rejects(behind, { name:'AbortError' })
  stop.abort()
  await assert.rejects(act, { name:'AbortError' })
  assert.ok(hosts[0].killed)
  const read = new AbortController()
  const capture = host.request({ op:'capture' }, { signal:read.signal })
  hosts[1].hello(); await tick()
  const next = host.request({ op:'list' })
  read.abort()
  await assert.rejects(capture, { name:'AbortError' })
  assert.ok(!hosts[1].killed)
  assert.equal(hosts[1].requests.length, 1, 'the next request waits for the helper')
  hosts[1].answer({ late:true }, 0); await tick()
  assert.deepEqual(hosts[1].requests[1], { op:'list', id:4 })
  hosts[1].answer({ displays:[] })
  assert.deepEqual((await next).value, { displays:[] })
  assert.equal(logs.filter(l => l.code === 'crash' || l.code === 'timeout').length, 0, 'Stop is not a failure')
  await assert.rejects(host.request({ op:'list' }, { signal:AbortSignal.abort() }), { name:'AbortError' })
  host.close()
})

test('a reply with the wrong id is a protocol fault; events without id go to onEvent', async () => {
  const { host, hosts, events } = makeHost()
  const act = host.request({ op:'act' }, { isAct:true })
  hosts[0].hello(); await tick()
  hosts[0].send({ event:'user-input', at:1 }); await tick()
  assert.deepEqual(events, [{ event:'user-input', at:1 }])
  hosts[0].send({ id:99, ok:true, value:{ sent:true } })
  await assert.rejects(act, e => e.code === 'dispatch-unverified')
  assert.ok(hosts[0].killed)
  host.close()
})

test('shared by all chats: one helper, requests in FIFO order across Windows instances', async () => {
  const at = 1_750_000_000_000
  const { host, hosts, spawnImpl } = makeHost()
  const a = new Windows({ nativeDir:'C:\\App\\native', spawnImpl, platform:'win32', now:() => at, host })
  const b = new Windows({ nativeDir:'C:\\App\\native', spawnImpl, platform:'win32', now:() => at, host })
  const pa = a.capture(), pb = b.capture({ format:'png' })
  hosts[0].hello(); await tick()
  assert.deepEqual(hosts[0].requests.map(r => r.format), ['jpeg'])
  hosts[0].answer(fakeFrame(at)); await tick()
  assert.deepEqual(hosts[0].requests.map(r => r.format), ['jpeg', 'png'])
  hosts[0].send({ id:hosts[0].requests[1].id, ok:false, error:'Display is unavailable. List displays again.' })
  assert.equal((await pa).width, 1440)
  await assert.rejects(pb, /Display is unavailable/)
  assert.equal(hosts.length, 1)
  host.close()
  await assert.rejects(host.request({ op:'list' }), e => e.fallback === true, 'closed at quit')
})

test('no helper outside Windows; Windows.warm never throws; native probe limit matches', async () => {
  const { host, hosts } = makeHost({ host:{ platform:'linux' } })
  assert.equal(host.usable, false)
  host.warm()
  assert.equal(hosts.length, 0)
  new Windows({ nativeDir:'x', platform:'linux', host:{ warm() { throw Error('no') } } }).warm()
  new Windows({ nativeDir:'x', platform:'win32', host:{ warm() { throw Error('no') } } }).warm()
  const cs = await readFile(new URL('../native/Host.cs', import.meta.url), 'utf8')
  assert.match(cs, new RegExp('ProbeEdge = ' + DESKTOP_PROBE_EDGE + ';'))
  const desktop = await readFile(new URL('../native/Desktop.cs', import.meta.url), 'utf8')
  assert.ok(!/static Func<int,int,uint,string> EditableReader/.test(desktop), 'no shared editable reader between requests')
})

// #11 takeover watch through the helper. Fake user-input events only; no hooks, no input.
const hooked = (count, token = 'tok-1', quietMs = 9000) => ({ armed:true, refs:1, count, token, device:'mouse', quietMs })
test('takeover watch: arm, events reach subscribers, user-active before input, idle wait, act carries token/epoch, no retire while hooked', async () => {
  const at = 1_750_000_000_000
  const { host, hosts, spawnImpl, events } = makeHost({ host:{ maxOps:2 } })
  const w = new Windows({ nativeDir:'C:\\App\\native', spawnImpl, platform:'win32', now:() => at, host })
  let shot = w.capture(); hosts[0].hello(); await tick(); hosts[0].answer(fakeFrame(at))
  let frame = await shot
  assert.ok(hosts[0].args.at(-1).includes("'Hooks.cs'"), 'the helper compiles the hooks')
  const armed = w.watchUser(); await tick()
  assert.deepEqual(hosts[0].requests[1], { op:'hooks', on:true, id:2 })
  hosts[0].answer(hooked(7))
  assert.equal(await armed, true)
  assert.equal(await w.watchUser(), false, 'one watch at a time')
  hosts[0].send({ event:'user-input', count:8, device:'mouse', token:'other' }); await tick()
  hosts[0].send({ event:'user-input', count:7, device:'mouse', token:'tok-1' }); await tick()
  assert.equal(w.userActive(), false, 'another watch or no new event')
  hosts[0].send({ event:'user-input', count:8, device:'keyboard', token:'tok-1' }); await tick()
  assert.equal(w.userActive(), true)
  assert.equal(events.length, 3, 'onEvent still sees every event')
  await assert.rejects(w.act({ frame, action:{ kind:'click', x:10, y:10 }, batch:true }), e => e.code === 'user-active' && e.effect === 'none')
  assert.equal(hosts[0].requests.length, 2, 'nothing was sent to the helper')
  const delays = []
  const idle = w.userIdle({ delay:async ms => { delays.push(ms) } }); await tick()
  assert.deepEqual(hosts[0].requests[2], { op:'hooks', id:3 })
  hosts[0].answer(hooked(9, 'tok-1', 1300)); await tick(8)
  hosts[0].answer(hooked(9, 'tok-1', 1600))
  assert.equal(await idle, true)
  assert.deepEqual(delays, [200])
  assert.equal(w.userActive(), false)
  shot = w.capture(); await tick(); hosts[0].answer(fakeFrame(at)); frame = await shot
  const act = w.act({ frame, action:{ kind:'click', x:10, y:10 }, batch:true }); await tick()
  const sent = hosts[0].requests.at(-1)
  assert.equal(sent.op, 'act'); assert.equal(sent.watchToken, 'tok-1'); assert.equal(sent.userEpoch, 9, 'only events after the idle check count')
  hosts[0].send({ id:sent.id, ok:false, error:'You are using the mouse or keyboard. Glidebridge paused and sent nothing for this step.', code:'user-active', effect:'none' })
  await assert.rejects(act, e => e.code === 'user-active' && e.effect === 'none')
  assert.equal(hosts[0].ended, false, 'not recycled after maxOps while hooked')
  const off = w.unwatchUser(); await tick()
  assert.deepEqual(hosts[0].requests.at(-1), { op:'hooks', on:false, id:sent.id + 1 })
  hosts[0].answer({ armed:false, refs:0, count:9, token:null, quietMs:5 }); await off; await tick()
  assert.equal(hosts[0].ended, true, 'recycled once the watch is off')
  hosts[0].send({ event:'user-input', count:10, device:'mouse', token:'tok-1' }); await tick()
  assert.equal(w.userActive(), false, 'no watch, no subscriber')
  host.close()
})

test('takeover watch is helper-only and fails safe: spawn path, refused arming, lost helper, still-busy user', async () => {
  const plain = new Windows({ nativeDir:'x', platform:'win32' })
  assert.equal(await plain.watchUser(), false); assert.equal(plain.userActive(), false); assert.equal(await plain.userIdle(), false)
  await plain.unwatchUser()
  let now = 1_750_000_000_000
  const { host, hosts, spawnImpl, logs } = makeHost()
  const w = new Windows({ nativeDir:'C:\\App\\native', spawnImpl, platform:'win32', now:() => now, host })
  const refused = w.watchUser(); hosts[0].hello(); await tick()
  hosts[0].send({ id:hosts[0].requests[0].id, ok:false, error:'Could not watch for user input.' })
  assert.equal(await refused, false)
  // Still busy at the timeout: false, and the next watch starts paused until 1.5 s of quiet seen since arming.
  const armed = w.watchUser(); await tick(); hosts[0].answer(hooked(1, 'tok-2', 0)); assert.equal(await armed, true)
  const busy = w.userIdle({ timeoutMs:1000, delay:async () => { now += 1000 } }); await tick()
  hosts[0].answer(hooked(5, 'tok-2', 10)); await tick(8)
  hosts[0].answer(hooked(6, 'tok-2', 10)); await tick(8)
  assert.equal(await busy, false)
  const off = w.unwatchUser(); await tick(); hosts[0].answer({ armed:false, refs:0, count:6, token:null, quietMs:20 }); await off
  const again = w.watchUser(); await tick(); hosts[0].answer(hooked(6, 'tok-3', 60_000)); assert.equal(await again, true)
  assert.equal(w.userActive(), true, 'the last pause ended busy')
  const strict = w.userIdle({ delay:async () => { now += 1600 } }); await tick()
  hosts[0].answer(hooked(6, 'tok-3', 60_000)); await tick(8)
  hosts[0].answer(hooked(6, 'tok-3', 61_600)); await tick(8)
  assert.equal(await strict, true, 'quiet only counts from arming')
  // The helper dies while armed: unwatch never starts a new helper; a lost watch is not idle.
  hosts[0].exit(0); await tick()
  assert.equal(await w.userIdle(), false)
  await w.unwatchUser()
  assert.equal(hosts.length, 1)
  assert.equal(logs.filter(l => l.code === 'crash').length, 0)
  host.close()
})

// Passive check on a real Windows desktop: hello, list, one capture, idle retire,
// helper self-exit after idle, and exit when the parent ends. Never sends input.
const real = process.platform === 'win32' && process.env.GLIDE_TEST_DESKTOP_HOST === '1'
test('real helper (passive): hello, list, capture, idle, parent exit', { skip:!real && 'set GLIDE_TEST_DESKTOP_HOST=1 on Windows' }, async () => {
  const nativeDir = fileURLToPath(new URL('../native', import.meta.url))
  const logs = []
  const host = new DesktopHost({ nativeDir, idleMs:1500, log:e => logs.push(e) })
  const w = new Windows({ nativeDir, host })
  const t0 = Date.now()
  const displays = await w.listDisplays()
  const firstMs = Date.now() - t0
  assert.ok(displays.some(d => d.primary))
  const times = []
  let frame = null
  for (let i = 0; i < 4 && !frame; i++) {
    const t = Date.now()
    try { frame = await w.capture() } catch (e) { if (!/changed during capture/.test(e.message)) throw e }
    times.push(Date.now() - t)
  }
  assert.ok(frame, 'a capture succeeded (retried only when the user moved the pointer or focus)')
  assert.match(frame.dataUrl, /^data:image\/jpeg;base64,\/9j\//)
  const pid = host.pid
  await new Promise(resolve => setTimeout(resolve, 3500))
  assert.equal(host.running, false, 'retired after the app idle limit')
  assert.throws(() => process.kill(pid, 0), 'the helper process is gone')
  // The helper's own idle limit, without the app closing stdin.
  const own = new DesktopHost({ nativeDir, idleMs:600_000, spawnImpl:(exe, args, opts) => spawn(exe, args, { ...opts, env:{ ...opts.env, GLIDE_DESKTOP_IDLE_MS:'1500' } }) })
  own.warm()
  const ownPid = own.pid
  await new Promise(resolve => setTimeout(resolve, 6000))
  assert.throws(() => process.kill(ownPid, 0), 'the helper exits by itself when idle')
  // The parent ends without closing the helper: its stdin closes, so it exits.
  const script = `import {DesktopHost} from ${JSON.stringify(new URL('../app/desktop-host.mjs', import.meta.url).href)};` +
    `const h=new DesktopHost({nativeDir:${JSON.stringify(nativeDir)}});await h.request({op:'list',ownPid:process.pid});console.log(h.pid);process.exit(0)`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio:['ignore', 'pipe', 'inherit'] })
  let out = ''; child.stdout.on('data', b => { out += b })
  await new Promise(resolve => child.on('close', resolve))
  const orphan = Number(out.trim())
  assert.ok(orphan > 0)
  await new Promise(resolve => setTimeout(resolve, 2000))
  assert.throws(() => process.kill(orphan, 0), 'the helper exits with its parent')
  console.log(JSON.stringify({ firstListMs:firstMs, captureMs:times, startMs:logs[0]?.startMs, logs:logs.map(l => l.code) }))
  host.close(); own.close()
})

// #11, passive: the real low-level hooks install, report state and uninstall. Sends no input;
// user-input events appear only if a person uses the mouse or keyboard during the 1.5 s window.
test('real helper (passive): takeover hooks arm, report state and disarm', { skip:!real && 'set GLIDE_TEST_DESKTOP_HOST=1 on Windows' }, async () => {
  const nativeDir = fileURLToPath(new URL('../native', import.meta.url))
  const host = new DesktopHost({ nativeDir })
  const w = new Windows({ nativeDir, host })
  const seen = []
  const off = host.subscribe(e => seen.push(e))
  await w.listDisplays() // Warm helper: armMs is the hook install only.
  const t = Date.now()
  assert.equal(await w.watchUser(), true)
  const armMs = Date.now() - t
  const on = (await host.request({ op:'hooks' })).value
  assert.equal(on.armed, true); assert.equal(on.refs, 1); assert.match(on.token, /^[0-9a-f]{12}$/)
  await new Promise(resolve => setTimeout(resolve, 1500))
  await w.unwatchUser()
  const after = (await host.request({ op:'hooks' })).value
  assert.equal(after.armed, false); assert.equal(after.refs, 0); assert.equal(after.token, null)
  assert.ok(seen.every(e => e.event === 'user-input' && e.token === on.token))
  console.log(JSON.stringify({ armMs, userEvents:seen.length, userActive:w.userActive(), count:after.count }))
  off(); host.close()
})

// #10, passive: one capture with elements through the helper and one through the one-shot
// process. Reads the front window only; prints counts and roles, never names. Sends no input.
test('real helper (passive): capture with elements lists front-window controls in image pixels', { skip:!real && 'set GLIDE_TEST_DESKTOP_HOST=1 on Windows' }, async () => {
  const nativeDir = fileURLToPath(new URL('../native', import.meta.url))
  const host = new DesktopHost({ nativeDir })
  const report = {}
  for (const [mode, w] of [['host', new Windows({ nativeDir, host })], ['spawn', new Windows({ nativeDir })]]) {
    let shot = null, ms = 0
    for (let i = 0; i < 4 && !shot; i++) {
      const t = Date.now()
      try { shot = await w.capture({ elements:true }) } catch (e) { if (!/changed during capture/.test(e.message)) throw e }
      ms = Date.now() - t
    }
    assert.ok(shot, mode + ': a capture succeeded')
    assert.ok(Array.isArray(shot.elements) || typeof shot.elementsNote === 'string', mode + ': a list or a note')
    for (const e of shot.elements ?? []) {
      assert.ok(e.x >= 0 && e.x < shot.width && e.y >= 0 && e.y < shot.height && e.w >= 1 && e.h >= 1, mode + ': inside the image')
      assert.ok(!(e.masked && 'name' in e), mode + ': a masked field has no name')
    }
    report[mode] = { ms, count:shot.elements?.length ?? null, capped:shot.elementsCapped === true, note:shot.elementsNote ?? null,
      roles:[...new Set((shot.elements ?? []).map(e => e.role))], risk:(shot.elements ?? []).filter(e => e.risk).length }
  }
  console.log(JSON.stringify(report))
  host.close()
})
