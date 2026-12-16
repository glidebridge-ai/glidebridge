import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { Windows } from '../app/windows.mjs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runBatch, validateBatch } from '../app/batch.mjs'
import { Assistant } from '../app/engine.mjs'
import { demoAdapter } from '../app/demo.mjs'

// No operating-system processes, screenshots, real mouse or keyboard activity.
// A PNG signature + header is enough for testing the transport metadata checks.
const primary = {id:'display-1', left:0, top:0, width:2880, height:1620, dpiX:144, dpiY:144, primary:true}
const secondary = {id:'display-2', left:-1920, top:-150, width:1920, height:1080, dpiX:96, dpiY:96, primary:false}
const cursor = {x:154,y:162}
function fakeFrame(at, color = 1, d = primary, r = {x:0,y:0,width:d.width,height:d.height}) {
  const scale = Math.min(1,1440/Math.max(r.width,r.height))
  const width = Math.round(r.width*scale), height = Math.round(r.height*scale)
  const data = Buffer.alloc(40)
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(data)
  data.writeUInt32BE(width, 16)
  data.writeUInt32BE(height, 20)
  data[30] = color
  return { at,width,height,display:d,region:r,cursor,focusOutsideAssistant:true,excludedRegions:[],
    foreground:'127:22:1:2:0:0:1440:900:144', displayState:d.id+':stamp', desktopState:'stable-layout',
    png:data.toString('base64') }
}

function setup({respond,...options} = {}) {
  const jobs = []
  function spawnImpl(exe, args, opts) {
    const child = Object.assign(new EventEmitter(), {
      pid:1234 + jobs.length, exe, args, opts, input:'', stdin:new PassThrough(),
      stdout:new PassThrough(), stderr:new PassThrough(),
      kill() { this.killed = true; this.signalCode = 'SIGTERM'; this.emit('close', null) },
      reply(v, code = 0) {
        this.stdout.write(typeof v === 'string' ? v : JSON.stringify(v))
        this.exitCode = code
        this.emit('close', code)
      }
    })
    child.stdin.on('data', b => { child.input += b.toString('utf8') })
    if (respond) child.stdin.once('finish', () => {
      const [body,status] = respond(JSON.parse(child.input))
      child.reply(body,status)
    })
    jobs.push(child)
    return child
  }
  let now = 1750000000000
  const w = new Windows({ nativeDir:'C:\\App [Demo]\\native', spawnImpl, platform:'win32', now:() => now, ...options })
  const last = () => jobs.at(-1)
  const capture = async (color, patch = {}) => {
    const p = w.capture()
    last().reply({ ...fakeFrame(now, color), ...patch })
    return p
  }
  return { w, jobs, last, capture, tick:ms => { now += ms } }
}

test('frames hash pixels, not timestamps, and cannot be replayed', async () => {
  const { w, tick, capture, last } = setup()
  const first = await capture()
  assert.match(first.dataUrl, /^data:image\/png;base64,iVBOR/)
  tick(500)
  const fresh = await capture()
  assert.equal(first.hash, fresh.hash)
  const action = { kind:'click', x:0, y:0 }
  await assert.rejects(w.act({ frame:first, action }), /fresh/)
  await assert.rejects(w.act({ frame:{...fresh, nonce:'unknown'}, action }), /fresh/)
  const pending = w.act({ frame:fresh, action })
  last().reply({ sent:true })
  assert.match(await pending, /click sent/)
  await assert.rejects(w.act({ frame:fresh, action }), /fresh/)
  const changed = await capture(2)
  assert.notEqual(changed.hash, first.hash)
  tick(45_001)
  await assert.rejects(w.act({ frame:changed, action }), /fresh/)
  await assert.rejects(capture(2, { width:1600 }), /Invalid/)
  await assert.rejects(capture(2, { png:'bad' }), /Invalid/)
})

test('desktop limits and normalized physical pixel/chord payloads', async () => {
  const { w, jobs, last, capture } = setup()
  let frame = await capture()
  for (const action of [
    {kind:'drag', x:1, y:1, toX:2}, {kind:'move', x:1440, y:0},
    {kind:'scroll', x:10, y:20, delta:21}, {kind:'scroll', x:10, y:20, delta:0},
    {kind:'click', x:-1, y:0}, {kind:'click', x:1.5, y:100}, {kind:'click', x:23, y:810},
    {kind:'type', text:'\0'}, {kind:'type', text:'\udc00'}, {kind:'type', text:'a'.repeat(2001)},
    {kind:'key', keys:'CTRL+CTRL+K'}, {kind:'key', keys:'ALT+X+Y'}, {kind:'key', keys:'CTRL++'},
    {kind:'key', keys:'WIN+F25'}, {kind:'key', keys:['ALT','X']}, {kind:'paste'}
  ]) await assert.rejects(w.act({ frame, action }))
  assert.equal(jobs.length, 1)
  for (const [action, expected] of [
    [{kind:'drag', x:0,y:10,toX:1439,toY:809}, {kind:'drag',x:1,y:21,toX:2879,toY:1619}],
    [{kind:'scroll', x:20,y:20,delta:-3}, {kind:'scroll',x:41,y:41,delta:-3}],
    ...['click','move','rightClick','doubleClick'].map(kind => [{kind,x:8,y:9}, {kind,x:17,y:19}]),
    [{kind:'key', keys:' Ctrl + l '}, {kind:'key',keys:[17,76]}],
    [{kind:'key', keys:'SHIFT+ArrowRight'}, {kind:'key',keys:[16,39]}],
    [{kind:'key', keys:'F12'}, {kind:'key',keys:[123]}],
    [{kind:'type', text:'سلام 😀 $foo +{}\n'}, {kind:'type', text:'سلام 😀 $foo +{}\n'}]
  ]) {
    frame = await capture()
    const pending = w.act({ frame, action })
    const request = JSON.parse(last().input)
    assert.deepEqual(request.action, expected)
    assert.equal(request.ownPid, process.pid)
    assert.equal(request.frame.foreground, frame.foreground)
    assert.equal(request.frame.dataUrl, undefined)
    assert.ok(!last().args.join(' ').includes('سلام'))
    last().reply({ sent:true })
    await pending
  }
})

test('native revalidation failure is surfaced and consumes the pending frame', async () => {
  const { w, capture, last } = setup()
  const frame = await capture(), action = {kind:'key',keys:'ENTER'}
  const pending = w.act({ action, frame })
  await assert.rejects(w.capture(), /in progress/)
  last().reply({ error:'Focus changed.' }, 1)
  await assert.rejects(pending, /Focus changed/)
  await assert.rejects(w.act({ action, frame }), /fresh/)
})

test('desktop abort kills helper, ignores late delivery, and allows recapture', async () => {
  const { w, last, jobs, capture } = setup()
  const ac = new AbortController()
  const pending = w.capture({signal:ac.signal})
  const child = last()
  ac.abort()
  await assert.rejects(pending, { name:'AbortError' })
  assert.ok(child.killed)
  await assert.rejects(w.capture({signal:ac.signal}), { name:'AbortError' })
  assert.equal(jobs.length, 1)
  await capture()
})

test('PowerShell runs concurrently; text uses stdin, cwd is not interpolated; output is bounded', async () => {
  const { w, jobs } = setup()
  const command = "Write-Output 'سلام';\nWrite-Output 5", cwd = 'C:\\Work [A]'
  const chunks = []
  const first = w.shell({ command, cwd, onChunk:s => chunks.push(s) })
  const second = w.shell({ command:'Get-Date' })
  assert.equal(jobs.length, 2)
  const [a, b] = jobs
  assert.equal(a.input, command)
  assert.equal(a.opts.cwd, cwd)
  assert.equal(a.opts.shell, false)
  assert.ok(!a.args.join(' ').includes(command))
  assert.ok(!a.args.join(' ').includes(cwd))
  assert.ok(!a.args.join(' ').includes('ExecutionPolicy'))
  a.stderr.write('diagnostic')
  a.reply('A'.repeat(50_000), 2)
  b.reply('ok')
  assert.equal(chunks.join('').length, 32_000)
  const result = await first
  assert.match(result, /^Exit code: 2\ndiagnostic/)
  assert.match(result, /truncated/)
  assert.equal(await second, 'Exit code: 0\nok')
  await assert.rejects(w.shell({command:' '}), /command/)
  await assert.rejects(w.shell({command:'x'.repeat(65_537)}), /command/)
})

test('abort and timeout stop only the affected shell tree', async () => {
  for (const timeout of [false, true]) {
    const { w, jobs } = setup({ shellTimeoutMs:timeout ? 10 : 120_000 })
    const ac = new AbortController()
    const p = w.shell({ command:'Get-Date', signal:ac.signal })
    const other = w.shell({ command:'Get-Date' })
    jobs[1].reply('other')
    if (!timeout) ac.abort()
    await assert.rejects(p, timeout ? /timed out/ : {name:'AbortError'})
    assert.match(jobs[2].exe, /taskkill.exe$/)
    assert.deepEqual(jobs[2].args, ['/PID',String(jobs[0].pid),'/T','/F'])
    jobs[2].reply('')
    assert.ok(jobs[0].killed)
    assert.equal(await other, 'Exit code: 0\nother')
    assert.ok(!jobs[1].killed)
  }
})

test('fails closed on unsupported hosts', async () => {
  const {w,jobs} = setup({platform:'linux'})
  await assert.rejects(w.capture(), /Windows/)
  await assert.rejects(w.shell({ command:'Get-Date' }), /Windows/)
  assert.equal(jobs.length, 0)
})

test('both PowerShell hosts read UTF-8 through stdin and check elevation before dispatch', async () => {
  const {w, jobs, capture} = setup()
  await capture()
  const pending = w.shell({command:'Get-Date'})
  jobs[1].reply('ok')
  await pending
  for (const job of jobs) {
    const source = job.args.at(-1)
    assert.match(source, /StreamReader\]::new\(\[Console\]::OpenStandardInput\(\), \$utf8\)/)
    assert.match(source, /IsInRole\(\[Security\.Principal\.WindowsBuiltInRole\]::Administrator\)/)
    assert.ok(source.indexOf('exit 126') < source.search(/Add-Type|ScriptBlock/))
  }
})

test('lists monitors and validates native-resolution crop on negative monitor origins', async () => {
  const {w,last,jobs} = setup()
  let pending = w.listDisplays()
  assert.equal(JSON.parse(last().input).op,'list')
  last().reply({displays:[primary,secondary]})
  assert.deepEqual(await pending,[primary,secondary])
  const count = jobs.length
  await assert.rejects(w.capture({displayId:'alias'}),/display ID/)
  await assert.rejects(w.capture({region:{x:1,y:5,width:1441,height:300}}),/region/)
  await assert.rejects(w.capture({region:{x:-1,y:5,width:120,height:300}}),/region/)
  assert.equal(jobs.length,count)
  const region = {x:30,y:90,width:640,height:320}
  pending = w.capture({displayId:'display-2',region})
  assert.deepEqual(JSON.parse(last().input).region,region)
  last().reply(fakeFrame(1750000000000,1,secondary,region))
  const frame = await pending
  assert.deepEqual([frame.width,frame.height],[640,320])
  pending = w.act({frame,action:{kind:'drag',x:0,y:0,toX:639,toY:319}})
  const req = JSON.parse(last().input)
  assert.deepEqual(req.action,{kind:'drag',x:-1890,y:-60,toX:-1251,toY:259})
  assert.equal(req.frame.display.dpiX,96)
  last().reply({sent:true})
  await pending
  pending = w.capture({displayId:'display-2',region})
  last().reply(fakeFrame(1750000000000,1,primary,region))
  await assert.rejects(pending,/Invalid/)
})

test('inspects geometry/cursor without screenshots and only accepts native reanchor', async () => {
  const {w,jobs,last,capture} = setup()
  const old = await capture(1,{focusOutsideAssistant:false})
  let pending = w.inspect({frame:old})
  const checks = {desktopStable:true,displayStable:true,windowStable:true,cursorStable:false,focusOutsideAssistant:false}
  assert.equal(JSON.parse(last().input).op,'inspect')
  last().reply(checks)
  assert.deepEqual(await pending,checks)
  await assert.rejects(w.act({frame:old,batch:true,action:{kind:'type',text:'not yet'}}),/Click/)
  assert.equal(jobs.length,2)
  pending = w.act({frame:old,batch:true,action:{kind:'click',x:10,y:20}})
  const req = JSON.parse(last().input)
  assert.ok(req.batch)
  assert.equal(req.frame.pointedTarget,'')
  last().reply({sent:true,reanchored:true,foreground:'123:45:1:4:70:0:144:300:144',
    pointedTarget:'123:45:1',cursor:{x:21,y:41},focusOutsideAssistant:true})
  const { frame } = await pending
  assert.equal(frame.at,old.at)
  assert.equal(frame.hash,old.hash)
  assert.notEqual(frame.nonce,old.nonce)
  assert.equal(frame.dataUrl,undefined)
  await assert.rejects(w.inspect({frame:old}),/fresh/)
  pending = w.act({frame:{...frame, pointedTarget:'fabricated'},batch:true,action:{kind:'type',text:'allowed'}})
  assert.equal(JSON.parse(last().input).frame.pointedTarget,'123:45:1')
  last().reply({error:'Foreground or focused control changed. Capture again.'},1)
  await assert.rejects(pending,/Foreground/)
  await assert.rejects(w.act({frame,batch:true,action:{kind:'type',text:'no retry'}}),/fresh/)
})

test('a dispatched click that could not confirm focus stops the batch', async () => {
  const {w,last,capture} = setup()
  const frame = await capture()
  const pending = w.act({frame,batch:true,action:{kind:'click',x:30,y:15}})
  last().reply({sent:true,reanchored:false})
  const result = await pending
  assert.equal(result.frame,null)
  assert.match(result.message,/sent .*Capture again/)
  await assert.rejects(w.act({frame,batch:true,action:{kind:'key',keys:'ENTER'}}),/fresh/)
})

test('2048 trace: display-2 click and seven keys, fresh screenshot, then cursor drift before dispatch', async () => {
  const {w,last,jobs,tick} = setup()
  const displayId = secondary.id
  let now = 1750000000000
  let pointer = {x:-1000,y:250}
  const focused = '28:29:30:96:-1900:10:-100:950:96'
  async function shot() {
    const p = w.capture({displayId})
    last().reply({...fakeFrame(now,1,secondary),cursor:pointer,foreground:focused})
    return p
  }
  let frame = await shot()
  assert.deepEqual([frame.width,frame.height],[1440,810])
  assert.equal(frame.display.left,-1920)
  let pending = w.act({batch:true,frame,action:{kind:'click',x:700,y:400}})
  const click = JSON.parse(last().input)
  assert.equal(click.frame.pointedTarget,'')
  assert.deepEqual(click.action,{kind:'click',x:-986,y:384})
  pointer = {x:click.action.x,y:click.action.y}
  const anchor = {sent:true,reanchored:true,pointedTarget:'28:29:30',foreground:focused,cursor:pointer,focusOutsideAssistant:true}
  last().reply(anchor)
  frame = (await pending).frame
  for (const keys of ['LEFT','UP','RIGHT','DOWN','UP','RIGHT','UP']) {
    pending = w.act({batch:true,frame,action:{kind:'key',keys}})
    const key = JSON.parse(last().input)
    assert.equal(key.frame.pointedTarget,anchor.pointedTarget)
    assert.equal(key.frame.foreground,focused)
    assert.deepEqual(key.frame.cursor,pointer)
    last().reply(anchor)
    frame = (await pending).frame
  }
  now+=1000; tick(1000)
  frame = await shot()
  // The newly observed frame is valid, but the operating system reports drift
  // before the first native action of the next batch. Never accept a shifted point.
  pending = w.act({batch:true,frame,action:{kind:'click',x:5,y:6}})
  last().reply({error:'Cursor moved after capture. Capture again.',code:'cursor-stale',effect:'none'},1)
  await assert.rejects(pending,{code:'cursor-stale',effect:'none'})
  const n = jobs.length
  await assert.rejects(w.act({batch:true,frame,action:{kind:'click',x:5,y:6}}),{code:'frame-stale',effect:'none'})
  assert.equal(jobs.length,n)
})

test('qualified native denial does not certify errors after a dispatch attempt', async () => {
  const {w,capture,last} = setup()
  for (const [body,status,want] of [
    [{error:'Changed',code:'focus-stale',effect:'none'},1,{code:'focus-stale',effect:'none'}],
    [{error:'Old',code:'frame-stale',effect:'none'},1,{code:'frame-stale',effect:'none'}],
    [{error:'Input may have partly taken effect.',code:'dispatch-unverified',effect:'unverified'},1,
      {code:'dispatch-unverified',effect:'unverified'}],
    [{error:'Cursor moved after capture. Capture again.'},1,{code:undefined,effect:undefined}],
    [{error:'Changed',code:'cursor-stale',effect:'unverified'},1,{code:undefined,effect:undefined}],
    [{error:'Changed',code:'cursor-stale',effect:'none'},2,{code:undefined,effect:undefined}],
    ['powershell failure',1,{code:undefined,effect:undefined}]
  ]) {
    const frame = await capture()
    const pending = w.act({frame,batch:true,action:{kind:'click',x:5,y:6}})
    last().reply(body,status)
    await assert.rejects(pending, e => e.code === want.code && e.effect === want.effect)
  }
  // Inspect never sends actions, but cannot mint native Act evidence.
  const frame = await capture()
  const pending = w.inspect({frame})
  last().reply({error:'Changed',code:'focus-stale',effect:'none'},1)
  await assert.rejects(pending,e => e.code === undefined)
})

test('masked screenshot coordinates cannot become pointer targets, including on a cropped display', async () => {
  const {w,last,jobs} = setup()
  const region = {x:30,y:90,width:320,height:220}
  const excludedRegions = [{x:7,y:5,width:35,height:30}]
  let pending = w.capture({displayId:secondary.id,region})
  last().reply({...fakeFrame(1750000000000,1,secondary,region),excludedRegions})
  const frame = await pending
  assert.deepEqual(frame.excludedRegions,excludedRegions)
  // Public data is a copy, not the trusted frame. Removing it does not bypass the native boundary.
  frame.excludedRegions.length=0
  for (const action of [
    {kind:'click',x:7,y:5}, {kind:'move',x:41,y:34},
    {kind:'drag',x:6,y:5,toX:40,toY:34}, {kind:'scroll',x:10,y:5,delta:1}
  ]) await assert.rejects(w.act({frame,action}),{effect:'none'})
  assert.equal(jobs.length,1)
  pending = w.act({frame,action:{kind:'click',x:42,y:5}})
  assert.deepEqual(JSON.parse(last().input).action,{kind:'click',x:-1848,y:-55})
  last().reply({sent:true})
  await pending
})

test('capture rejects malformed masking metadata', async () => {
  const {w,last,capture} = setup()
  for (const excludedRegions of [undefined, null, [{x:1430,y:0,width:11,height:10}],
    [{x:0,y:0,width:0,height:1}], Array.from({length:65},()=>({x:0,y:0,width:1,height:1}))]) {
    await assert.rejects(capture(1,{excludedRegions}), /exclusion|region/)
  }
  const pending = w.capture()
  last().reply({...fakeFrame(1750000000000),excludedRegions:[{x:0,y:0,width:1440,height:810}]})
  assert.equal((await pending).excludedRegions.length,1)
})

const checks = {desktopStable:true,displayStable:true,windowStable:true,cursorStable:true,focusOutsideAssistant:true}
const click = {kind:'click',x:10,y:20}
const field = {kind:'check',guard:'editableFocused'}
const typeText = {kind:'type',text:'ordinary draft'}
const terminal = {kind:'screenshot',waitForChangeMs:1500}
const clicked = {sent:true,reanchored:true,foreground:'122:45:1:2:0:0:1440:900:144',
  pointedTarget:'122:45:1',cursor:{x:21,y:41},focusOutsideAssistant:true}
const identity = 'c0ffee99'.repeat(8)

test('batch preflights field scope, observation scope and combined wait budget before dispatch', () => {
  const frame = {...fakeFrame(0),id:'A'}
  const validate = steps=>validateBatch({frame:'A',steps},frame)
  for (const steps of [[field],[click,{...field,expected:false}],[click,{...click,kind:'move'},field],
    [click,{kind:'wait_until',guard:'editableFocused',timeoutMs:3000},{...terminal,delayMs:2100}],
    [click,{...terminal,region:{x:0,y:0,width:640,height:480}}],
    [click,{...terminal,waitForChangeMs:99}],[click,{...terminal,waitForChangeMs:2501}],
    [click,terminal,field]]) assert.throws(()=>validate(steps))
  assert.equal(validate([click,field,typeText,{...terminal,waitForChangeMs:2500}]).length,4)
  assert.equal(validate([click,{...field,kind:'wait_until',timeoutMs:3000},{...terminal,delayMs:2000}]).length,3)
})

test('editable guard requires clicked point and native identity; recheck binds subsequent keyboard input only',async()=>{
  const {w,capture,last,jobs} = setup()
  const old = await capture()
  const guard = frame=>w.inspect({frame,guard:field.guard})
  await assert.rejects(guard({...old,pointedTarget:clicked.pointedTarget}),/Click/)
  assert.equal(jobs.length,1)
  let p = w.act({frame:old,batch:true,action:click})
  last().reply(clicked)
  const {frame} = await p
  for (const bad of [{...checks,editableFocused:true,editableStamp:'bad'},
    {...checks,editableFocused:true,editableStamp:identity,windowStable:false},{...checks}]) {
    p=guard(frame); last().reply(bad)
    await assert.rejects(p,/verif/)
  }
  p=guard(frame)
  assert.equal(JSON.parse(last().input).editable,true)
  assert.match(JSON.parse(last().input).editableSource,/native\\Editable\.cs$/)
  last().reply({...checks,editableFocused:true,editableStamp:identity,other:'not forwarded'})
  assert.deepEqual(await p,{...checks,editableFocused:true})
  p=w.act({frame:{...frame,editableStamp:'forged'},batch:true,action:typeText})
  assert.equal(JSON.parse(last().input).expectedEdit,identity)
  assert.ok(!last().args.join(' ').includes(identity))
  last().reply(clicked)
  const next=(await p).frame
  assert.ok(!JSON.stringify(next).includes(identity))
  p=w.act({frame:next,batch:true,action:{kind:'key',keys:'END'}})
  assert.equal(JSON.parse(last().input).expectedEdit,identity)
  last().reply({error:'Target changed',code:'focus-stale',effect:'none'},1)
  await assert.rejects(p,{code:'focus-stale',effect:'none'})
  await assert.rejects(w.act({frame:next,batch:true,action:typeText}),{code:'frame-stale'})
  const fresh=await capture()
  p=w.act({frame:fresh,batch:true,action:click})
  assert.ok(!last().input.includes(identity))
  last().reply({...clicked,cursor:{x:20,y:41}})
  await assert.rejects(guard((await p).frame),/Click/)
})

test('no keyboard input or terminal screenshot after unknown, inaccessible or lost target', async()=>{
  for (const decision of [false,'unavailable','lost']) {
    const {w,jobs} = setup({respond:q=>{
      if (q.op==='capture') return [fakeFrame(1750000000000)]
      if (q.op==='act') return [decision==='lost'?{sent:true,reanchored:false}:clicked]
      if (decision==='unavailable') return [{error:'Accessibility unavailable.'},1]
      return [{...checks,editableFocused:false}]
    }})
    const frame={...await w.capture(),id:'target'}
    const args={frame:frame.id,steps:decision==='lost'?[click,terminal]:[click,field,typeText,terminal]}
    let attempts=0
    const result=await runBatch({frame,args,signal:new AbortController().signal,windows:w,observe:()=>{attempts++}})
    assert.equal(result.status,'failed')
    assert.equal(result.completed,1)
    assert.equal(result.results[0].dispatch,'sent')
    assert.equal(result.results[0].effect,'unverified')
    assert.equal(result.results.at(-1).effect,'none')
    assert.equal(attempts,0)
    assert.deepEqual(jobs.map(j=>JSON.parse(j.input).op),decision==='lost'?['capture','act']:['capture','act','inspect'])
  }
})

test('timed verification preserves negative-origin crop, compares only equally masked images, and consumes the anchor',async()=>{
  const region={x:30,y:90,width:640,height:320}
  for (const [color,excludedRegions,change] of [[1,[],'unchanged'],[2,[],'changed'],[2,[{x:1,y:0,width:8,height:3}],'not-comparable']]) {
    const {w,last}=setup()
    const displayId=secondary.id
    const p=w.capture({displayId,region})
    last().reply(fakeFrame(1750000000000,1,secondary,region))
    const base=await p
    const confirmation={nonce:base.nonce,waitForChangeMs:1500,hash:'forged'}
    const shot=w.capture({confirmation,fps:2})
    const request=JSON.parse(last().input)
    assert.deepEqual(request.region,region)
    assert.equal(request.op,'observe')
    assert.equal(request.frame.hash,base.hash)
    assert.equal(request.displayId,displayId)
    assert.equal(request.waitMs,1500)
    assert.equal(request.intervalMs,500)
    const snapshot={...fakeFrame(1750000000000,color,secondary,region),excludedRegions}
    last().reply({snapshot,samples:3,elapsedMs:1214,unused:'must not propagate'})
    const final=await shot
    assert.deepEqual(final.observation,{change,samples:3,elapsedMs:1214})
    assert.equal(final.unused,undefined)
    await assert.rejects(w.capture({confirmation}),{code:'frame-stale'})
  }
})

test('observation rejects drift, widened scope and invalid sample counts; Stop cancels the helper',async()=>{
  for (const bad of [{foreground:'another-app'},{desktopState:'missing-monitor'},
    {cursor:{x:1,y:2}},{displayState:'scaled'},'count','time','stop']) {
    const {w,last,capture,jobs}=setup()
    const base=await capture()
    const confirmation={nonce:base.nonce,waitForChangeMs:2200}
    const ac=new AbortController()
    await assert.rejects(w.capture({confirmation,displayId:'display-2'}),/same/)
    await assert.rejects(w.capture({confirmation,region:{x:7,y:13,width:1,height:1}}),/same/)
    await assert.rejects(w.capture({confirmation,fps:8}),/timing/)
    await assert.rejects(w.capture({confirmation:{...confirmation,waitForChangeMs:2700}}),/timing/)
    assert.equal(jobs.length,1)
    const p=w.capture({confirmation,fps:1,signal:ac.signal})
    if (bad==='stop'){
      ac.abort()
      await assert.rejects(p,{name:'AbortError'})
      assert.equal(last().killed,true)
    } else {
      last().reply({snapshot:{...fakeFrame(1750000000000),...(typeof bad==='object'?bad:{})},
        samples:bad==='count'?4:2,elapsedMs:bad==='time'?601:1620})
      await assert.rejects(p,/No image/)
    }
    await assert.rejects(w.act({frame:base,action:click}),{code:'frame-stale'})
    assert.equal(jobs.length,2)
  }
})

test('chat entry: one model batch gets field verification, dispatch receipts and only the final timed view',async()=>{
  const {w,jobs}=setup({respond:q=>{
    if (q.op==='list') return [{displays:[primary]}]
    if (q.op==='capture') return [fakeFrame(1750000000000)]
    if (q.op==='act') return [clicked]
    if (q.op==='inspect') return [{...checks,editableFocused:true,editableStamp:identity}]
    if (q.op==='observe') return [{snapshot:{...fakeFrame(1750000000000,1),cursor:clicked.cursor,foreground:clicked.foreground},
      samples:3,elapsedMs:1100,extra:'hidden native metadata'}]
    return [{error:'Unexpected job.'},1]
  }})
  const {provider}=demoAdapter(), seen=[]
  provider.run=async ({input})=>{
    seen.push(input)
    if (seen.length===1) {
      const txt=input.findLast(x=>Array.isArray(x.content)).content[0].text
      const frame=JSON.parse(txt.slice(txt.indexOf('{'))).frame
      return {calls:[{type:'function_call',name:'desktop_batch',namespace:'glidebridge',call_id:'single-attempt',
        arguments:JSON.stringify({frame,steps:[click,field,typeText,{kind:'key',keys:'END'},terminal]})}]}
    }
    return {text:'No visible change. The draft is not verified.'}
  }
  const agent=new Assistant({root:await mkdtemp(join(tmpdir(),'gb-observation-')),provider,windows:w,emit(){},demo:true})
  await agent.connect()
  agent.settings({fps:2,threshold:500000})
  agent.screenOnSend(true)
  agent.send('Type an ordinary draft in the selected field and check the screen.')
  await agent.pending
  assert.equal(agent.messages.at(-1).text,'No visible change. The draft is not verified.')
  const sent=jobs.map(job=>JSON.parse(job.input)).filter(q=>q.op!=='list')
  assert.deepEqual(sent.map(q=>q.action?.kind??q.op),['capture','click','inspect','type','key','observe'])
  assert.equal(sent.at(-1).intervalMs,500)
  assert.equal(sent.at(-1).waitMs,1500)
  assert.ok(sent.slice(3,5).every(q=>q.editable&&q.expectedEdit===identity))
  assert.equal(seen.length,2)
  const wire=JSON.stringify(seen)
  assert.ok(!wire.includes(identity))
  assert.doesNotMatch(wire,/hidden native metadata|editableStamp|expectedEdit|pointedTarget/)
  assert.equal(seen[1].filter(x=>Array.isArray(x.content)).length,1)
  const output=seen[1].find(x=>x.type==='function_call_output').output
  assert.match(output,/No visible change/)
  const untrusted=JSON.parse(output).untrusted_result
  const receipt=JSON.parse(untrusted.slice(untrusted.indexOf('{')))
  assert.deepEqual(receipt.results.filter(r=>r.dispatch==='sent'&&r.effect==='unverified').map(r=>r.kind),
    ['click','type','key'])
  const text=seen[1].findLast(x=>Array.isArray(x.content)).content[0].text
  const info=JSON.parse(text.slice(text.indexOf('{')))
  assert.equal(info.unchangedPixels,true)
  assert.deepEqual(info.observation,{change:'unchanged',samples:3,elapsedMs:1100})
})

test('device check: real Windows adapter selects one 32px probe, serializes only its dimensions and leaves latest anchor intact',async()=>{
  const {w,jobs,last,capture}=setup()
  const existing=await capture()
  const {checkDesktop}=await import('../app/device-desktop.mjs')
  const requested=checkDesktop({windows:w})
  assert.equal(JSON.parse(last().input).op,'list')
  await assert.rejects(w.act({frame:existing,action:click}),/progress/)
  last().reply({displays:[secondary,primary]})
  await new Promise(resolve=>setImmediate(resolve))
  const req=JSON.parse(last().input)
  assert.equal(req.op,'capture')
  assert.equal(req.probe,true)
  assert.equal(req.displayId,primary.id)
  assert.deepEqual(req.region,{x:0,y:0,width:32,height:32})
  assert.equal(req.frame,undefined)
  assert.equal(req.action,undefined)
  const script=last().args.at(-1)
  assert.match(script,/\$r\.width -gt 32/)
  assert.match(script,/\$v\.excludedRegions\.Length -ne 0/)
  assert.match(script,/if \(\$q\.probe -eq \$true\) \{ \$id = \$null \}/)
  assert.match(script,/if \(-not \$v\.display\.primary -or \$v\.display\.id -ne \$q\.displayId\)/)
  assert.match(script,/\$v = @\{width=\$v\.width; height=\$v\.height\}/)
  assert.ok(script.indexOf('$v = @{width=$v.width; height=$v.height}')<script.indexOf('[Console]::Write((ConvertTo-Json -InputObject $v'))
  last().reply({width:32,height:32})
  const {ms,...result}=await requested
  assert.deepEqual(result,{state:'pass',displays:2,width:32,height:32})
  assert.ok(Number.isSafeInteger(ms))
  assert.equal(jobs.length,3)
  const action=w.act({frame:existing,action:click})
  assert.equal(JSON.parse(last().input).frame.nonce,existing.nonce)
  last().reply({sent:true})
  assert.match(await action,/click sent/)
})

test('device probe refuses an implicit/full display capture and cannot mint or consume an anchor',async()=>{
  const {w,jobs,last,capture}=setup()
  const existing=await capture()
  const displayId=primary.id
  const region={x:0,y:0,width:32,height:32}
  const probe={displayId,region,probe:true}
  for (const params of [{probe:true},{probe:true,displayId},{probe:true,region},
    {...probe,region:{...region,width:640}},{...probe,region:{...region,x:4}},
    {...probe,confirmation:{nonce:existing.nonce}}]) await assert.rejects(w.capture(params),/region|desktop check/)
  assert.equal(jobs.length,1)
  const response=w.capture(probe)
  last().reply({width:33,height:32,png:'not a valid check'})
  await assert.rejects(response,/dimensions/)
  const tested=w.capture(probe)
  last().reply({width:32,height:32,png:'not for caller',displayId:'hidden',nonce:'forged'})
  assert.deepEqual(await tested,{width:32,height:32})
  await assert.rejects(w.act({frame:{nonce:'forged'},action:click}),{code:'frame-stale'})
  const action=w.act({frame:existing,action:click})
  last().reply({sent:true})
  assert.match(await action,/click sent/)
})

test('device probe cancellation kills just the capture helper and preserves the prior frame',async()=>{
  const {w,last,capture}=setup()
  const frame=await capture()
  const {checkDesktop}=await import('../app/device-desktop.mjs')
  const ac=new AbortController()
  const pending=checkDesktop({windows:w,signal:ac.signal})
  last().reply({displays:[primary]})
  await new Promise(resolve=>setImmediate(resolve))
  const probe=last()
  assert.equal(JSON.parse(probe.input).probe,true)
  ac.abort()
  const result=await pending
  assert.equal(probe.killed,true)
  assert.equal(result.message,'Desktop check stopped.')
  const action=w.act({frame,action:click})
  assert.notEqual(last(),probe)
  last().reply({sent:true})
  assert.match(await action,/click sent/)
})
