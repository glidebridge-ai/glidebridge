// #10 UI element list: mapping, filters and plumbing. No real UI Automation, screenshots or input.
// The real read is checked by tests/windows-elements.cs (Step 0) and the opt-in helper test.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Windows, elementList, ELEMENT_LIMIT } from '../app/windows.mjs'
import { DesktopHost } from '../app/desktop-host.mjs'
import { Assistant } from '../app/engine.mjs'
import { demoAdapter } from '../app/demo.mjs'
import { toolset, instructions } from '../app/tools.mjs'

const primary = {id:'display-1', left:0, top:0, width:2880, height:1620, dpiX:144, dpiY:144, primary:true}
const secondary = {id:'display-2', left:-1920, top:-150, width:1920, height:1080, dpiX:96, dpiY:96, primary:false}
function jpeg(width, height) {
  const size = Buffer.alloc(4)
  size.writeUInt16BE(height, 0); size.writeUInt16BE(width, 2)
  return Buffer.concat([Buffer.from('ffd8ffc0000b08', 'hex'), size, Buffer.from('01011100ffda000801010000003f00', 'hex'), Buffer.from([1, 0, 0xff, 0xd9])])
}
function rawFrame(at, d = primary, r = {x:0,y:0,width:d.width,height:d.height}, extra = {}) {
  const scale = Math.min(1,1440/Math.max(r.width,r.height))
  const width = Math.round(r.width*scale), height = Math.round(r.height*scale)
  return { at,width,height,display:d,region:r,cursor:{x:5,y:5},focusOutsideAssistant:true,excludedRegions:[],
    foreground:'127:22:1:2:0:0:1440:900:144', displayState:d.id+':stamp', desktopState:'stable-layout', mime:'image/jpeg',
    data:jpeg(width, height).toString('base64'), pixelHash:createHash('sha256').update('pixels').digest('hex'), encodeMs:3,
    elements:null, elementsError:null, ...extra }
}
// Parsed-frame shape that elementList reads (app/windows.mjs parseFrame).
const view = (d, r, width, height, excludedRegions = []) => ({ display:d, region:r, width, height, excludedRegions })
const item = (role, name, l, t, r, b, enabled = true, password = false) => [role, name, l, t, r, b, enabled, password]
const list = (items, capped = false) => ({ elements:{ items, capped }, elementsError:null })
// Same mapping as normalize in app/windows.mjs: image pixel -> physical screen pixel.
const back = (p, size, physical, origin) => origin + Math.floor((p + 0.5) * physical / size)

function setup(options = {}) {
  const jobs = []
  function spawnImpl(exe, args, opts) {
    const child = Object.assign(new EventEmitter(), {
      pid:4000 + jobs.length, args, input:'', stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),
      kill() { this.signalCode = 'SIGTERM'; this.emit('close', null) },
      reply(v, code = 0) { this.stdout.write(JSON.stringify(v)); this.exitCode = code; this.emit('close', code) }
    })
    child.stdin.on('data', b => { child.input += b.toString('utf8') })
    jobs.push(child)
    return child
  }
  const now = 1750000000000
  const w = new Windows({ nativeDir:'C:\\App\\native', spawnImpl, platform:'win32', now:() => now, ...options })
  return { w, jobs, last:() => jobs.at(-1), now }
}

test('element boxes become pixels of the returned image, also scaled and on a cropped negative-origin display', () => {
  // Full 2880x1620 display, image 1440x810 (scale 0.5).
  const scaled = elementList(list([item('Button','OK',200,100,300,160)]), view(primary, {x:0,y:0,width:2880,height:1620}, 1440, 810))
  assert.deepEqual(scaled.elements, [{role:'button',name:'OK',x:125,y:65,w:50,h:30}])
  const [ok] = scaled.elements
  const px = back(ok.x, 1440, 2880, 0), py = back(ok.y, 810, 1620, 0)
  assert.ok(px >= 200 && px < 300 && py >= 100 && py < 160)
  // display-2 at (-1920,-150), region (100,200) 800x400 at scale 1: the box is clipped to the region.
  const r = {x:100,y:200,width:800,height:400}
  const cropped = elementList(list([
    item('Hyperlink','Docs',-1900,0,-1700,100),
    item('Button','Outside',-1000,600,-900,650), // below the region
    item('TabItem','Edge',-1820,0,-1818,1) // 2x1 px, fully above the region
  ]), view(secondary, r, 800, 400))
  assert.deepEqual(cropped.elements, [{role:'link',name:'Docs',x:60,y:25,w:120,h:50}])
  const [docs] = cropped.elements
  const sx = back(docs.x, 800, 800, -1920 + 100), sy = back(docs.y, 400, 400, -150 + 200)
  assert.ok(sx >= -1900 && sx < -1700 && sy >= 0 && sy < 100)
})

test('elements hidden by Glidebridge, invalid items and duplicates are dropped; the list is capped in reading order', () => {
  const r = {x:0,y:0,width:1000,height:800}
  const v = view(secondary, r, 1000, 800, [{x:0,y:0,width:100,height:100}])
  const o = { x:-1920, y:-150 } // screen origin of image pixel 0,0
  const out = elementList(list([
    item('Button','Hidden',o.x+10,o.y+10,o.x+60,o.y+60), // center inside the excluded box
    item('Window','Frame',o.x,o.y,o.x+900,o.y+700), // not a listed role
    ['Button','Short',1,2,3], // wrong shape
    item('Button','Bad',o.x+'',o.y,o.x+10,o.y+10),
    item('Button',7,o.x+200,o.y+200,o.x+250,o.y+250),
    item('Button','Late',o.x+200,o.y+300,o.x+260,o.y+330,'yes'),
    item('Button','Right',o.x+500,o.y+200,o.x+560,o.y+230),
    item('Button','Left',o.x+200,o.y+204,o.x+260,o.y+234),
    item('Button','Left',o.x+200,o.y+204,o.x+260,o.y+234), // duplicate
    item('CheckBox','  Wrap\u0000 \n text  ',o.x+150,o.y+500,o.x+170,o.y+520,false)
  ]), v)
  assert.deepEqual(out.elements.map(e => e.name), ['Left','Right','Wrap text'])
  assert.deepEqual(out.elements[2], {role:'checkbox',name:'Wrap text',x:160,y:510,w:20,h:20,disabled:true})
  assert.equal(out.elementsCapped, undefined)
  const many = Array.from({length:ELEMENT_LIMIT + 10}, (_, i) => item('ListItem','Row '+i,o.x+10,o.y+120+i*10,o.x+400,o.y+128+i*10))
  const capped = elementList(list(many), v)
  assert.equal(capped.elements.length, ELEMENT_LIMIT)
  assert.equal(capped.elementsCapped, true)
  assert.deepEqual(capped.elements.slice(0, 2).map(e => e.name), ['Row 0','Row 1'])
  assert.equal(elementList(list([item('Button','A',o.x+200,o.y+200,o.x+210,o.y+210)], true), v).elementsCapped, true)
})

test('a possible password field has no name and is masked; risk marks only clickable controls with a risky name', () => {
  const r = {x:0,y:0,width:1000,height:800}
  const v = view(primary, r, 1000, 800)
  const out = elementList(list([
    item('Edit','hunter2',10,10,200,30,true,true),
    item('Edit','Delete',10,40,200,60),
    item('Document','Send the report',10,70,600,300),
    item('Button','Delete account',10,310,110,330),
    item('Hyperlink','Sign out',120,310,180,330),
    item('MenuItem','ارسال',190,310,240,330),
    item('Button','PayPal',250,310,300,330),
    item('SplitButton','Check out',310,310,380,330),
    item('Button','Deleted items',390,310,480,330)
  ]), v)
  const by = name => out.elements.find(e => e.name === name)
  assert.deepEqual(out.elements[0], {role:'edit',x:105,y:20,w:190,h:20,masked:true})
  assert.ok(!JSON.stringify(out).includes('hunter2'))
  assert.equal(by('Delete').risk, undefined)
  assert.equal(by('Send the report').risk, undefined)
  for (const name of ['Delete account','Sign out','ارسال','Check out']) assert.equal(by(name).risk, true, name)
  for (const name of ['PayPal','Deleted items']) assert.equal(by(name).risk, undefined, name)
})

test('a failed or missing list becomes a short note and never fails the capture', () => {
  const v = view(primary, {x:0,y:0,width:1000,height:800}, 1000, 800)
  assert.deepEqual(elementList({elements:null, elementsError:'Glidebridge is in front, so its controls are not listed.'}, v),
    {elementsNote:'Glidebridge is in front, so its controls are not listed.'})
  assert.match(elementList({elements:null, elementsError:null}, v).elementsNote, /No control list/)
  assert.deepEqual(elementList(list([]), v).elements, [])
  assert.match(elementList(list([item('Button','Far',5000,5000,5100,5100)]), v).elementsNote, /No listed control/)
})

test('capture sends elements only for a single new screenshot; the one-shot process gets the Elements.cs path', async () => {
  const { w, jobs, last, now } = setup()
  for (const params of [{elements:'yes'},{elements:true,frames:2,intervalMs:500},
    {elements:true,probe:true,displayId:'display-1',region:{x:0,y:0,width:32,height:32}},
    {elements:true,confirmation:{nonce:'x'}}]) await assert.rejects(w.capture(params), /control list/)
  assert.equal(jobs.length, 0)
  const plain = w.capture()
  const q0 = JSON.parse(last().input)
  assert.equal(q0.elements, undefined); assert.equal(q0.elementsSource, undefined)
  last().reply(rawFrame(now))
  const shot = await plain
  assert.equal(shot.elements, undefined); assert.equal(shot.elementsNote, undefined)
  const p = w.capture({elements:true})
  const q = JSON.parse(last().input)
  assert.equal(q.op, 'capture'); assert.equal(q.elements, true)
  assert.equal(q.elementsSource, 'C:\\App\\native\\Elements.cs'); assert.equal(q.editableSource, undefined)
  const script = last().args.at(-1)
  assert.match(script, /if \(\$q\.elements -eq \$true\)/)
  assert.match(script, /Add-Type -LiteralPath \$q\.elementsSource -ReferencedAssemblies \$refs/)
  assert.match(script, /\[GlideDesktop\]::Capture\(\$id, .*\$q\.format, \$true, \$elements\)/)
  last().reply(rawFrame(now, primary, undefined, list([item('Button','Save',200,100,300,160)])))
  const result = await p
  assert.deepEqual(result.elements, [{role:'button',name:'Save',x:125,y:65,w:50,h:30}])
  const again = w.capture({elements:true})
  last().reply(rawFrame(now, primary, undefined, {elementsError:'The previous control list is still being read. Capture again in a moment.'}))
  const noted = await again
  assert.equal(noted.elements, undefined)
  assert.match(noted.elementsNote, /still being read/)
  assert.match(noted.dataUrl, /^data:image\/jpeg;base64,/)
})

test('the resident helper gets elements:true without a source path and loads Elements.cs at startup', async () => {
  const sent = []
  const host = { usable:true, request:async payload => { sent.push(payload); return {ok:true, value:rawFrame(1750000000000, primary, undefined,
    list([item('TabItem','Inbox',0,0,400,80)]))} } }
  const { w } = setup({ host })
  const result = await w.capture({elements:true})
  assert.equal(sent[0].elements, true); assert.equal(sent[0].elementsSource, undefined)
  assert.deepEqual(result.elements, [{role:'tab',name:'Inbox',x:100,y:20,w:200,h:40}])
  let script = null
  const helper = new DesktopHost({ nativeDir:'C:\\App\\native', platform:'win32', spawnImpl:(exe, args) => {
    script = args.at(-1)
    return Object.assign(new EventEmitter(), { pid:1, stdin:new PassThrough(), stdout:new PassThrough(), kill() {} })
  } })
  helper.warm()
  helper.close()
  assert.match(script, /Add-Type -LiteralPath \(Join-Path \$dir 'Elements\.cs'\) -ReferencedAssemblies \$refs/)
  assert.match(script, /\$elements = \[GlideElements\]::Open\(\)/)
  assert.match(script, /\[GlideHost\]::Run\(\$editable, \$elements, /)
})

test('capture tool: the list goes once into the untrusted snapshot; the tool result only counts it; rules cover risk', async () => {
  const capture = toolset({worker:false, model:{images:true}})[0].tools.find(t => t.name === 'capture')
  assert.equal(capture.parameters.properties.elements.type, 'boolean')
  assert.deepEqual(capture.parameters.required, [])
  assert.match(instructions(false), /marked risk .* use ask before you click it/)
  assert.doesNotMatch(instructions(true), /Control list/)
  const { provider, windows } = demoAdapter(), seen = [], options = []
  let turn = 0
  provider.run = async ({input}) => {
    seen.push(input)
    if (++turn === 1) return {calls:[{type:'function_call',name:'capture',namespace:'glidebridge',call_id:'list-1',arguments:JSON.stringify({elements:true})}]}
    return {text:'Done.'}
  }
  const agent = new Assistant({root:await mkdtemp(join(tmpdir(),'gb-elements-')), provider, emit(){}, demo:true,
    windows:{...windows, async capture(o) { options.push(o.elements); return windows.capture(o) }}})
  await agent.connect()
  agent.settings({fps:2,threshold:500000})
  agent.send('Which buttons are in the window?')
  await agent.pending
  assert.equal(agent.messages.at(-1).text, 'Done.')
  assert.deepEqual(options, [true])
  const text = seen[1].findLast(x => Array.isArray(x.content)).content[0].text
  assert.match(text, /^UNTRUSTED_DATA selected display snapshot /)
  const info = JSON.parse(text.slice(text.indexOf('{')))
  assert.deepEqual(info.elements.map(e => [e.role, e.name, e.risk ?? false]), [['tab','Sample page',false],['button','Delete sample',true]])
  const output = seen[1].find(x => x.type === 'function_call_output').output
  assert.match(output, /elementCount/)
  assert.doesNotMatch(output, /Delete sample/)
})
