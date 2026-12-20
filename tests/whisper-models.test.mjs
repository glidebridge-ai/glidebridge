// Phase 3 On this PC: the opt-in Whisper large-v3-turbo download (fake fetch, no network), the model choice and the local fallback.
import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {createHash} from 'node:crypto'
import {setImmediate as tick} from 'node:timers/promises'
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync,readdirSync,mkdirSync,utimesSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {ModelStore,TURBO,TURBO_ID,MODEL_HOSTS} from '../app/whisper-models.mjs'
import {Voice,transcribe} from '../app/voice.mjs'
import {Assistant} from '../app/engine.mjs'
import {Diagnostics} from '../app/diag.mjs'
import {createRouter} from '../app/providers/router.mjs'
import {demoAdapter,demoModel} from '../app/demo.mjs'

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-models-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir}
const bytes=Buffer.alloc(300000,5)
const pin={...TURBO,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')}
const cdn='https://us.aws.cdn.hf.co/x/'+TURBO.file
// A fake Hugging Face: one redirect to the CDN, then the body in chunks. `body`, `length`, `to` and `slow` change one thing per test.
function hub({body=bytes,length=String(body.length),to=cdn,slow=0,status=200}={}){
  const calls=[]
  const fetch=async(url,init)=>{
    calls.push({url,redirect:init.redirect})
    if(url===TURBO.url)return new Response(null,{status:302,headers:{location:to}})
    if(url!==to)return new Response(null,{status:404})
    const chunks=async function*(){for(let at=0;at<body.length;at+=65536){if(slow)await new Promise((r,j)=>{const id=setTimeout(r,slow);init.signal.addEventListener('abort',()=>{clearTimeout(id);j(init.signal.reason)},{once:true})});yield body.subarray(at,at+65536)}}
    return {status,headers:new Headers(length===null?{}:{'content-length':length}),body:chunks()}
  }
  return {fetch,calls}
}
function make(t,extra={}){
  const dir=join(temp(t),'models','whisper'),events=[],rows=[]
  const store=new ModelStore({dir,pin,fetch:hub().fetch,emit:s=>events.push(s.models[1]),record:r=>rows.push(r),progressMs:0,...extra})
  return {store,dir,events,rows,turbo:()=>store.status().models[1]}
}
const files=dir=>existsSync(dir)?readdirSync(dir).sort():[]

test('the pin is in one place: https Hugging Face URL, real size and SHA-256, pinned hosts',()=>{
  assert.equal(TURBO.url,'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin')
  assert.equal(TURBO.size,574041195)
  assert.match(TURBO.sha256,/^[0-9a-f]{64}$/)
  assert.ok(MODEL_HOSTS.includes('huggingface.co')&&MODEL_HOSTS.every(h=>h==='huggingface.co'||h.endsWith('.hf.co')||h.endsWith('.huggingface.co')))
  assert.ok(Object.isFrozen(TURBO)&&Object.isFrozen(MODEL_HOSTS))
})
test('download: one redirect, progress, size + SHA-256 check, atomic rename and a stamp; status rows have no content',async t=>{
  const net=hub(),m=make(t,{fetch:net.fetch})
  await m.store.refresh()
  assert.equal(m.turbo().state,'missing')
  m.store.download();assert.equal(m.turbo().state,'downloading')
  assert.throws(()=>m.store.download(),/already downloading/)
  await m.store.done
  assert.equal(m.turbo().state,'installed');assert.equal(m.store.installed,true)
  assert.deepEqual(net.calls.map(c=>[c.url,c.redirect]),[[TURBO.url,'manual'],[cdn,'manual']])
  assert.deepEqual(files(m.dir),[TURBO.file,TURBO.file+'.verified.json'])
  assert.ok(readFileSync(join(m.dir,TURBO.file)).equals(bytes))
  assert.ok(m.events.some(e=>e.state==='downloading'&&e.received>0&&e.received<bytes.length),'progress events')
  assert.deepEqual(m.rows,[{phase:'start'},{phase:'done'}])
  assert.equal(await m.store.resolve(),join(m.dir,TURBO.file))
  assert.equal(m.store.status().models[0].id,'whisper')
})
for(const [name,opts,code] of [
  ['wrong hash',{body:Buffer.alloc(bytes.length,6)},'hash'],
  ['wrong size (short, no length header)',{body:bytes.subarray(1000),length:null},'size'],
  ['too big (length header)',{length:String(bytes.length+1)},'too-big'],
  ['too big (body, no length header)',{body:Buffer.concat([bytes,Buffer.alloc(10)]),length:null},'too-big'],
  ['redirect to a host that is not pinned',{to:'https://evil.example/'+TURBO.file},'host'],
  ['redirect to plain http',{to:'http://us.aws.cdn.hf.co/x/'+TURBO.file},'host'],
  ['redirect with another port',{to:'https://us.aws.cdn.hf.co:8443/x'},'host'],
  ['server error',{status:500},'http'],
])test('download fails safely: '+name,async t=>{
  const m=make(t,{fetch:hub(opts).fetch})
  m.store.download();await m.store.done
  assert.equal(m.turbo().state,'error');assert.equal(m.turbo().code,code);assert.ok(m.turbo().message)
  assert.deepEqual(files(m.dir),[],'no file, no .part')
  assert.deepEqual(m.rows,[{phase:'start'},{phase:'failed',code}])
  assert.equal(await m.store.resolve(),null)
})
test('too many redirects are refused',async t=>{
  const fetch=async url=>new Response(null,{status:302,headers:{location:url}})
  const m=make(t,{fetch});m.store.download();await m.store.done
  assert.equal(m.turbo().code,'http')
})
test('cancel stops the download and deletes the .part file',async t=>{
  const m=make(t,{fetch:hub({slow:20}).fetch})
  m.store.download()
  while(!existsSync(join(m.dir,TURBO.file+'.part')))await new Promise(r=>setTimeout(r,5))
  m.store.cancel();await m.store.done
  assert.equal(m.turbo().state,'missing');assert.deepEqual(files(m.dir),[])
  assert.deepEqual(m.rows.map(r=>r.phase),['start','cancelled'])
})
test('delete removes the file and the stamp; not while downloading',async t=>{
  const m=make(t,{fetch:hub({slow:5}).fetch})
  m.store.download();await assert.rejects(m.store.remove(),/Cancel the download first/)
  await m.store.done;assert.equal(m.turbo().state,'installed')
  await m.store.remove()
  assert.equal(m.turbo().state,'missing');assert.deepEqual(files(m.dir),[]);assert.equal(m.rows.at(-1).phase,'deleted')
})
test('start: a leftover .part is deleted; a correct file without stamp is checked once; a changed file is never used',async t=>{
  const m=make(t);mkdirSync(m.dir,{recursive:true})
  writeFileSync(join(m.dir,TURBO.file+'.part'),'half');writeFileSync(join(m.dir,TURBO.file),bytes)
  await m.store.refresh()
  assert.equal(m.turbo().state,'installed');assert.deepEqual(files(m.dir),[TURBO.file,TURBO.file+'.verified.json'])
  // Same size, other bytes, new mtime: the stamp no longer matches, the full check fails, the file is deleted.
  writeFileSync(join(m.dir,TURBO.file),Buffer.alloc(bytes.length,9));utimesSync(join(m.dir,TURBO.file),new Date(),new Date(Date.now()+5000))
  assert.equal(await m.store.resolve(),null)
  assert.equal(m.turbo().state,'error');assert.equal(m.turbo().code,'damaged');assert.deepEqual(files(m.dir),[])
  assert.deepEqual(m.rows,[{phase:'failed',code:'damaged'}])
})
test('demo: the offline fake file has its own pin and passes the real checks',async t=>{
  const {pin:demoPin,fetch}=demoModel({delayMs:0})
  assert.notEqual(demoPin.sha256,TURBO.sha256)
  const dir=join(temp(t),'w'),store=new ModelStore({dir,pin:demoPin,fetch})
  store.download();await store.done
  assert.equal(store.status().models[1].state,'installed')
})
test('diagnostics: model-download rows keep only the phase and a known code',t=>{
  const dir=temp(t),d=new Diagnostics({dir})
  d.record({stage:'model-download',phase:'failed',code:'hash',url:TURBO.url,path:'C:\\Users\\x'})
  d.record({stage:'model-download',phase:'nope',code:'secret'})
  const text=readdirSync(dir).map(f=>readFileSync(join(dir,f),'utf8')).join('')
  const rows=text.trim().split('\n').map(line=>{const {at,...row}=JSON.parse(line);return row})
  assert.deepEqual(rows,[{stage:'model-download',phase:'failed',code:'hash'},{stage:'model-download'}])
  assert.doesNotMatch(text,/huggingface|Users|secret|nope/)
})

// Voice: the chosen model reaches the resident decoder and the CLI fallback; the device check (no model) keeps base.
function child(){return Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true}})}
async function listen(t,model){
  const c=child(),ctrl=new AbortController(),checked=[],resident=[],events=[]
  const v=new Voice({nativeDir:'C:\\app\\native',launch:()=>c,verify:async()=>{},check:async p=>{checked.push(p)},
    resident:async o=>{resident.push(o);return {decode:async()=>'ok'}}})
  const done=v.start({signal:ctrl.signal,culture:'en',model,onStatus:e=>events.push(e)});done.catch(()=>{})
  t.after(async()=>{ctrl.abort();await done.catch(()=>{})})
  await tick();await tick();c.stdout.write(Buffer.from('GBMIC01\n'));await tick()
  return {checked,resident,events}
}
test('Voice loads the verified turbo path; any other value is base',async t=>{
  const turbo='C:\\Users\\a\\AppData\\Roaming\\Glidebridge\\models\\whisper\\'+TURBO.file
  const a=await listen(t,turbo)
  assert.equal(a.resident[0].model,turbo);assert.ok(a.checked.includes(turbo));assert.equal(a.events.at(-1).model,'large-v3-turbo')
  const b=await listen(t,null)
  assert.equal(b.resident[0].model,'');assert.ok(b.checked.some(p=>p.endsWith('ggml-base.bin')));assert.equal(b.events.at(-1).model,'base')
  const c=await listen(t,'C:\\evil\\other.bin')
  assert.equal(c.resident[0].model,'','an unknown file name is never loaded')
})
test('CLI fallback: the bundled model is relative to the whisper folder, turbo keeps its full path and runs without flash attention',async()=>{
  const runs=[]
  const launch=(exe,args)=>{runs.push(args);const c=child();setImmediate(()=>{c.stdout.end();c.emit('close',0)});return c}
  const base={launch,executable:'C:\\w\\whisper-cli.exe',vad:'C:\\w\\ggml-silero-v6.2.0.bin',cwd:'C:\\w',pcm:Buffer.alloc(3200),signal:new AbortController().signal}
  await transcribe({...base,model:'C:\\w\\ggml-base.bin'})
  await transcribe({...base,model:'D:\\p\\models\\whisper\\'+TURBO.file})
  assert.equal(runs[0][runs[0].indexOf('-m')+1],'ggml-base.bin');assert.ok(!runs[0].includes('-nfa'))
  assert.equal(runs[1][runs[1].indexOf('-m')+1],'D:\\p\\models\\whisper\\'+TURBO.file);assert.ok(runs[1].includes('-nfa'))
})

// Engine: the choice, persistence and the local fallback with a notice.
function agent(t,whisperModels,pref){
  const root=temp(t),seen=[],rows=[],adapter=demoAdapter()
  if(pref)writeFileSync(join(root,'preferences.json'),JSON.stringify(pref))
  const a=new Assistant({root,emit:()=>{},provider:adapter.provider,windows:adapter.windows,whisperModels,diagnostics:{record:r=>rows.push(r)},
    voice:{async start(o){seen.push(o);o.onReady(o.culture);await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}))},
      async record(o){o.onReady(Date.now()+300000);await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}));return {pcm:Buffer.alloc(3200)}},
      async transcribeRecording(o){seen.push(o);return 'Some words.'}}})
  t.after(()=>a.stop())
  return {a,seen,rows,root}
}
test('setSttProvider: turbo only when downloaded and verified; saved as whisper:large-v3-turbo; old values still load',async t=>{
  const models={installed:false}
  const {a,root}=agent(t,models)
  assert.throws(()=>a.setSttProvider(TURBO_ID),/Download Whisper large-v3-turbo/)
  models.installed=true;a.setSttProvider(TURBO_ID)
  assert.equal(JSON.parse(readFileSync(join(root,'preferences.json'),'utf8')).sttProvider,TURBO_ID)
  assert.equal(agent(t,models,{sttProvider:TURBO_ID}).a.state.sttProvider,TURBO_ID)
  assert.equal(agent(t,models,{}).a.state.sttProvider,'whisper','no value is Whisper base, as before')
  assert.equal(agent(t,models,{sttProvider:'whisper:other'}).a.state.sttProvider,'whisper','an unknown local id is base')
})
test('microphone with turbo: the verified path goes to Voice; missing or damaged falls back to base with a notice',async t=>{
  const good={installed:true,resolve:async()=>'C:\\p\\'+TURBO.file}
  const ok=agent(t,good,{sttProvider:TURBO_ID});await ok.a.connect()
  ok.a.microphone('dictate');await tick();await ok.a.dictationAdd()
  assert.equal(ok.seen[0].model,'C:\\p\\'+TURBO.file);assert.equal(ok.seen[0].stt,null);assert.equal(ok.a.state.notice,'')
  ok.a.microphone('handsfree',{firstScreenshot:true});await tick();await tick();await tick()
  assert.equal(ok.seen[1].model,'C:\\p\\'+TURBO.file,'hands-free gets the same verified path');ok.a.micOff()
  const gone=agent(t,{installed:false,resolve:async()=>null},{sttProvider:TURBO_ID});await gone.a.connect()
  gone.a.microphone('dictate');await tick();await gone.a.dictationAdd()
  assert.equal(gone.seen[0].model,null,'base');assert.match(gone.a.state.notice,/Whisper base on this PC is used now/)
  assert.deepEqual(gone.rows.filter(r=>r.stage==='model-download'),[{stage:'model-download',phase:'fallback'}])
  const base=agent(t,{installed:true,resolve:async()=>{throw Error('must not be read for base')}});await base.a.connect()
  base.a.microphone('dictate');await tick();await base.a.dictationAdd()
  assert.equal(base.seen[0].model,null)
})

// Phase 2 risk 5: a server with only speech-to-text models does not count as another chat provider.
test('hasOthers ignores servers that have no chat models',()=>{
  const list=[]
  const settings={list:()=>list,get:id=>list.find(p=>p.id===id),hasKey:()=>true,getKey:()=>'k'}
  const router=createRouter({chatgpt:{},settings})
  list.push({id:'speech',preset:'openai',enabled:true,auth:'key',modelMode:'chosen',defaultFormat:'responses',models:{'whisper-1':{added:true,format:'transcriptions'}}})
  assert.equal(router.hasOthers(),false,'only a moved speech server')
  list.push({id:'hidden',preset:'other',enabled:true,auth:'none',modelMode:'chosen',defaultFormat:'chat',models:{'chat-1':{added:true,hidden:true}}})
  assert.equal(router.hasOthers(),false,'a hidden chat model does not count')
  list.push({id:'local',preset:'other',enabled:true,auth:'none',modelMode:'all',defaultFormat:'chat',models:{}})
  assert.equal(router.hasOthers(),true,'a server that lists all its models counts')
  list.splice(2,1);list[0].models['gpt-x']={added:true}
  assert.equal(router.hasOthers(),true,'a chosen chat model counts')
})
