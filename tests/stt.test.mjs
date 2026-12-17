import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {setImmediate as tick} from 'node:timers/promises'
import {mkdtempSync,rmSync,readFileSync,readdirSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Voice,wav} from '../app/voice.mjs'
import {Assistant} from '../app/engine.mjs'
import {ProviderSettings} from '../app/providers/settings.mjs'
import {createOpenAiStt,createDeepgram,createStt,validateStt,SttError} from '../app/stt.mjs'

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-stt-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir}
const reply=(body,status=200)=>new Response(typeof body==='string'?body:JSON.stringify(body),{status})
const pcm=Buffer.alloc(3200,1)
const openai=(extra={})=>({id:'srv',label:'Speech box',kind:'stt-openai',baseURL:'http://127.0.0.1:8000/v1',auth:'none',remote:false,enabled:true,model:'whisper-1',...extra})
const deepgram=(extra={})=>({id:'dg',label:'Deepgram',kind:'stt-deepgram',baseURL:'https://api.deepgram.com/v1',auth:'key',remote:true,enabled:true,model:'nova-3',...extra})
const store=()=>{const map=new Map();return {isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().slice(4),map}}

test('WAV is 16 kHz mono 16-bit with correct sizes',()=>{
  const out=wav(pcm)
  assert.equal(out.length,44+pcm.length)
  assert.equal(out.toString('ascii',0,4),'RIFF');assert.equal(out.toString('ascii',8,16),'WAVEfmt ')
  assert.equal(out.readUInt32LE(4),36+pcm.length)
  assert.equal(out.readUInt16LE(20),1);assert.equal(out.readUInt16LE(22),1)
  assert.equal(out.readUInt32LE(24),16000);assert.equal(out.readUInt32LE(28),32000)
  assert.equal(out.readUInt16LE(32),2);assert.equal(out.readUInt16LE(34),16)
  assert.equal(out.toString('ascii',36,40),'data');assert.equal(out.readUInt32LE(40),pcm.length)
})
test('OpenAI-compatible: multipart fields, endpoint, key header and text result',async()=>{
  const seen=[]
  const fetch=async(url,init)=>{seen.push({url,init});return reply({text:'  Hello\nthere  '})}
  const stt=createOpenAiStt({config:openai({auth:'key',language:undefined}),getKey:()=>'sk-test',fetch})
  assert.equal(await stt.transcribe(pcm,{language:'en'}),'Hello there')
  const {url,init}=seen[0]
  assert.equal(url,'http://127.0.0.1:8000/v1/audio/transcriptions')
  assert.equal(init.method,'POST');assert.equal(init.redirect,'error');assert.ok(init.signal)
  assert.equal(init.headers.authorization,'Bearer sk-test')
  const form=init.body
  assert.ok(form instanceof FormData)
  assert.equal(form.get('model'),'whisper-1');assert.equal(form.get('language'),'en');assert.equal(form.get('response_format'),'json')
  const file=form.get('file')
  assert.equal(file.type,'audio/wav');assert.equal(file.name,'speech.wav')
  const bytes=Buffer.from(await file.arrayBuffer())
  assert.deepEqual(bytes,wav(pcm))
})
test('OpenAI-compatible: auto language is left out; the saved language wins; no key header without a key',async()=>{
  const forms=[],headers=[]
  const fetch=async(url,init)=>{forms.push(init.body);headers.push(init.headers);return reply({text:'x'})}
  await createOpenAiStt({config:openai(),fetch}).transcribe(pcm,{language:'auto'})
  assert.equal(forms[0].has('language'),false);assert.equal('authorization' in headers[0],false)
  await createOpenAiStt({config:openai({language:'fa'}),fetch}).transcribe(pcm,{language:'en'})
  assert.equal(forms[1].get('language'),'fa')
})
test('OpenAI-compatible: auth none never reads or sends a saved key',async()=>{
  const headers=[];let asked=0
  const fetch=async(url,init)=>{headers.push(init.headers);return reply({text:'x'})}
  await createOpenAiStt({config:openai(),getKey:()=>{asked++;return 'sk-test-123'},fetch}).transcribe(pcm)
  assert.equal('authorization' in headers[0],false);assert.equal(asked,0)
})
test('Deepgram: URL, headers, raw WAV body and transcript parsing',async()=>{
  const seen=[]
  const fetch=async(url,init)=>{seen.push({url,init});return reply({results:{channels:[{alternatives:[{transcript:'Hello Deepgram',confidence:0.9}]}]}})}
  const stt=createDeepgram({config:deepgram(),getKey:()=>'dg-key',fetch})
  assert.equal(await stt.transcribe(pcm,{language:'auto'}),'Hello Deepgram')
  assert.equal(seen[0].url,'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true')
  assert.equal(seen[0].init.headers.authorization,'Token dg-key');assert.equal(seen[0].init.headers['content-type'],'audio/wav')
  assert.deepEqual(Buffer.from(seen[0].init.body),wav(pcm))
  await stt.transcribe(pcm,{language:'fa'})
  assert.equal(seen[1].url,'https://api.deepgram.com/v1/listen?model=nova-3&smart_format=true&language=fa')
})
test('Deepgram needs a saved key and refuses a wrong shape',async()=>{
  let calls=0
  const fetch=async()=>{calls++;return reply({results:{channels:[]}})}
  await assert.rejects(createDeepgram({config:deepgram(),getKey:()=>undefined,fetch}).transcribe(pcm),{code:'auth'})
  assert.equal(calls,0)
  await assert.rejects(createDeepgram({config:deepgram(),getKey:()=>'k',fetch}).transcribe(pcm),{code:'bad-response'})
})
test('HTTP errors map to codes with our own text, never the server text',async()=>{
  const secret='SERVER-SECRET-ECHO sk-leak'
  for(const [status,code] of [[401,'auth'],[403,'auth'],[429,'rate-limit'],[500,'unavailable'],[503,'unavailable'],[404,'bad-response'],[400,'bad-response']]){
    const stt=createOpenAiStt({config:openai(),fetch:async()=>reply({error:{message:secret}},status)})
    const err=await stt.transcribe(pcm).catch(e=>e)
    assert.ok(err instanceof SttError);assert.equal(err.stt,true);assert.equal(err.code,code);assert.equal(err.status,status)
    assert.doesNotMatch(err.message,/SECRET|sk-leak/)
  }
  const bad=await createOpenAiStt({config:openai(),fetch:async()=>reply('<html>SERVER-SECRET</html>')}).transcribe(pcm).catch(e=>e)
  assert.equal(bad.code,'bad-response');assert.doesNotMatch(bad.message,/SECRET/)
  const missing=await createOpenAiStt({config:openai(),fetch:async()=>reply({nope:1})}).transcribe(pcm).catch(e=>e)
  assert.equal(missing.code,'bad-response')
  const net=await createOpenAiStt({config:openai(),fetch:async()=>{throw Error('connect ECONNREFUSED 10.1.2.3')}}).transcribe(pcm).catch(e=>e)
  assert.equal(net.code,'network');assert.doesNotMatch(net.message,/10\.1\.2\.3|ECONN/)
})
test('a remote http address and a missing key are refused before any request',async()=>{
  let calls=0
  const fetch=async()=>{calls++;return reply({text:'x'})}
  await assert.rejects(createOpenAiStt({config:openai({baseURL:'http://example.com/v1'}),fetch}).transcribe(pcm),{code:'bad-response'})
  await assert.rejects(createOpenAiStt({config:openai({auth:'key'}),getKey:()=>undefined,fetch}).transcribe(pcm),{code:'auth'})
  assert.equal(calls,0)
})
test('cancel aborts the fetch, before and during the request',async()=>{
  const ctrl=new AbortController();ctrl.abort()
  const wait=(url,init)=>new Promise((_,reject)=>init.signal.aborted?reject(init.signal.reason):init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}))
  const stt=createOpenAiStt({config:openai(),fetch:wait})
  await assert.rejects(stt.transcribe(pcm,{signal:ctrl.signal}),{code:'aborted'})
  const late=new AbortController()
  let aborted=false
  const slow=createOpenAiStt({config:openai(),fetch:(url,init)=>new Promise((_,reject)=>init.signal.addEventListener('abort',()=>{aborted=true;reject(init.signal.reason)},{once:true}))})
  const run=slow.transcribe(pcm,{signal:late.signal})
  await tick();late.abort()
  await assert.rejects(run,{code:'aborted'});assert.ok(aborted)
  const mid=new AbortController()
  const body=createOpenAiStt({config:openai(),fetch:async()=>({ok:true,status:200,text:()=>{mid.abort();return Promise.reject(Error('aborted body'))}})})
  await assert.rejects(body.transcribe(pcm,{signal:mid.signal}),{code:'aborted'})
})
test('validateStt: kinds, whisper id, model, language and fixed Deepgram address',()=>{
  const ok=validateStt({id:'a',kind:'stt-openai',label:'A',baseURL:'http://localhost:9000/v1',auth:'none',model:'tiny',language:'en'})
  assert.equal(ok.model,'tiny');assert.equal(ok.language,'en');assert.equal(ok.remote,false)
  assert.equal(validateStt({id:'b',kind:'stt-openai',label:'B',baseURL:'http://localhost/v1',auth:'none'}).model,'whisper-1')
  assert.throws(()=>validateStt({id:'whisper',kind:'stt-openai',label:'W',baseURL:'http://localhost/v1',auth:'none'}),/whisper/i)
  assert.throws(()=>validateStt({id:'c',kind:'openai-chat',label:'C',baseURL:'http://localhost/v1',auth:'none'}),/not supported/)
  assert.throws(()=>validateStt({id:'d',kind:'stt-openai',label:'D',baseURL:'http://localhost/v1',auth:'none',model:'bad model'}),/model/)
  assert.throws(()=>validateStt({id:'e',kind:'stt-openai',label:'E',baseURL:'http://localhost/v1',auth:'none',language:'English!'}),/language/)
  assert.throws(()=>validateStt({id:'f',kind:'stt-openai',label:'F',baseURL:'http://example.com/v1',auth:'none',remote:true}))
  const dg=validateStt({id:'g',kind:'stt-deepgram',label:'G',baseURL:'http://evil.example/v1'})
  assert.equal(dg.baseURL,'https://api.deepgram.com/v1');assert.equal(dg.auth,'key');assert.equal(dg.remote,true);assert.equal(dg.model,'nova-3')
})
test('settings store: own files, write-only encrypted key, no key in the public view',t=>{
  const dir=temp(t),safeStorage=store()
  const settings=new ProviderSettings({file:join(dir,'stt-providers.json'),keyFile:join(dir,'stt-keys.json'),safeStorage,validate:validateStt})
  settings.save(deepgram())
  settings.setKey('dg','dg-secret-key')
  const view=settings.publicView()
  assert.equal(view.providers[0].hasKey,true);assert.doesNotMatch(JSON.stringify(view),/dg-secret-key/)
  assert.doesNotMatch(readFileSync(join(dir,'stt-keys.json'),'utf8'),/dg-secret-key/)
  assert.equal(settings.getKey('dg'),'dg-secret-key')
  const again=new ProviderSettings({file:join(dir,'stt-providers.json'),keyFile:join(dir,'stt-keys.json'),safeStorage,validate:validateStt})
  assert.equal(again.list()[0].kind,'stt-deepgram');assert.equal(again.getKey('dg'),'dg-secret-key')
  again.clearKey('dg');assert.equal(again.publicView().providers[0].hasKey,false)
  again.save(openai({auth:'key'}));again.setKey('srv','sk-secret-123')
  assert.equal(again.save(openai({auth:'key',baseURL:'http://127.0.0.1:9000/v1'})).providers.find(p=>p.id==='srv').hasKey,false,'a new address drops the key')
  assert.equal(again.getKey('srv'),undefined)
  assert.deepEqual(readdirSync(dir).sort(),['stt-keys.json','stt-providers.json'])
})
test('createStt: list, transcriber, disabled servers and a silent Test',async t=>{
  const dir=temp(t),calls=[]
  const settings=new ProviderSettings({file:join(dir,'p.json'),keyFile:join(dir,'k.json'),safeStorage:store(),validate:validateStt})
  settings.save(openai());settings.save(openai({id:'off',label:'Off',enabled:false}))
  const router=createStt({settings,fetch:async(url,init)=>{calls.push(init.body);return reply({text:'Heard'})}})
  assert.deepEqual(router.list(),[{id:'srv',label:'Speech box',kind:'stt-openai'}])
  assert.equal(router.transcriber('off'),null);assert.equal(router.transcriber('nope'),null)
  assert.equal(await router.transcriber('srv').transcribe(pcm),'Heard')
  assert.deepEqual(await router.test('srv'),{ok:true})
  const sent=Buffer.from(await calls[1].get('file').arrayBuffer())
  assert.equal(sent.length,44+16000);assert.ok(sent.subarray(44).every(b=>b===0),'the test audio is silence')
  await assert.rejects(router.test('nope'),/does not exist/)
})

// Voice: the chosen server gets the audio, and a failure is an error, never a quiet switch to Whisper.
const block=rms=>{const f=Buffer.alloc(3200);for(let i=0;i<3200;i+=2)f.writeInt16LE(i%4?rms:-rms,i);return f}
function mic(){return Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true}})}
async function session(t,stt,extra={}){
  const c=mic(),ctrl=new AbortController(),heard=[],events=[]
  const v=new Voice({nativeDir:'/fixture',launch:()=>c,
    verify:async()=>{throw Error('local assets must not be checked')},check:async()=>{throw Error('local check must not run')},
    resident:async()=>{throw Error('no resident decoder with a speech server')},
    recognize:async()=>{throw Error('no local decode with a speech server')},...extra})
  const done=v.start({signal:ctrl.signal,handsFree:true,culture:'en',stt,onStatus:e=>events.push(e),onText:s=>heard.push(s)})
  done.catch(()=>{})
  t.after(async()=>{ctrl.abort();await done.catch(()=>{})})
  await tick();c.stdout.write(Buffer.from('GBMIC01\n'))
  const write=(rms,n=1)=>{for(let i=0;i<n;i++)c.stdout.write(block(rms))}
  return {heard,events,done,phrase:()=>{write(1200,8);write(0,8)},ctrl}
}
test('Voice sends a phrase to the speech server and never to local Whisper',async t=>{
  const got=[]
  const s=await session(t,{transcribe:async(audio,opts)=>{got.push({size:audio.length,language:opts.language,signal:opts.signal});return 'From the server'}})
  s.phrase();await tick();await tick()
  assert.deepEqual(s.heard,['From the server'])
  assert.ok(got.length>=1);assert.equal(got[0].language,'en');assert.ok(got[0].signal instanceof AbortSignal)
  assert.equal(s.events.find(e=>e.status==='recognized').backend,'cloud')
})
test('a speech server failure stops the microphone with its error: no fallback, no retry',async t=>{
  let calls=0
  const s=await session(t,{transcribe:async()=>{calls++;throw new SttError('auth','Speech box refused the audio. Check the key and access rights.',{status:401})}})
  s.phrase()
  const err=await s.done.then(()=>null,e=>e)
  assert.ok(err,'the microphone ends with an error')
  assert.equal(err.code,'auth');assert.match(err.message,/refused the audio/)
  assert.deepEqual(s.heard,[]);assert.equal(calls,1)
})
test('stopping the microphone aborts a speech request that is still running',async t=>{
  let signal
  const s=await session(t,{transcribe:(audio,opts)=>new Promise((_,reject)=>{signal=opts.signal;opts.signal.addEventListener('abort',()=>reject(new SttError('aborted','Speech recognition was cancelled.')),{once:true})})})
  s.phrase();await tick();await tick()
  assert.ok(signal);assert.equal(signal.aborted,false)
  s.ctrl.abort();await s.done.catch(()=>{})
  assert.equal(signal.aborted,true)
})

// Engine: selection rules, persistence and the diagnostics record.
test('setSttProvider: only Whisper or a known server, not while the mic is on, saved except for Whisper',()=>{
  const saved=[],self={state:{voice:'off',sttProvider:'whisper'},stt:{transcriber:id=>id==='srv'?{}:null},persist(){saved.push(this.state.sttProvider)},push(){}}
  const set=id=>Assistant.prototype.setSttProvider.call(self,id)
  set('srv');assert.equal(self.state.sttProvider,'srv')
  assert.throws(()=>set('nope'));assert.equal(self.state.sttProvider,'srv')
  self.state.voice='dictation';assert.throws(()=>set('whisper'),/Stop the microphone/)
  self.state.voice='off';set('whisper');assert.deepEqual(saved,['srv','whisper'])
})
test('stt diagnostics hold only kind, duration and status class',async()=>{
  const rows=[]
  const self={diagnostics:{record:r=>rows.push(r)}}
  const wrap=kind=>Assistant.prototype.measuredStt.call(self,{kind,transcribe:async()=>'SECRET TRANSCRIPT'})
  assert.equal(await wrap('stt-deepgram').transcribe(pcm),'SECRET TRANSCRIPT')
  const failing=Assistant.prototype.measuredStt.call(self,{kind:'stt-openai',transcribe:async()=>{throw new SttError('rate-limit','x',{status:429})}})
  await assert.rejects(failing.transcribe(pcm))
  assert.deepEqual(rows.map(r=>[r.stage,r.sttKind,r.statusClass]),[['stt','deepgram','2xx'],['stt','openai','4xx']])
  assert.doesNotMatch(JSON.stringify(rows),/SECRET|127\.0\.0\.1|key/i)
  rows.length=0
  for(const err of [new SttError('auth','x'),new SttError('bad-response','x')])
    await assert.rejects(Assistant.prototype.measuredStt.call(self,{kind:'stt-openai',transcribe:async()=>{throw err}}).transcribe(pcm))
  assert.deepEqual(rows.map(r=>r.statusClass),[undefined,'2xx'],'a local refusal is not a server answer')
})
