// Phase 2: speech servers are model servers. The old speech server store (stt-providers.json, its key file) moves once into providers.json (app/stt.mjs migrateSttServers).
// Every branch: nothing to move, new servers by host, merge into a server with the same address and key, Deepgram, unknown host, missing key, failures keep the old data, runs once. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProviderSettings} from '../app/providers/settings.mjs';
import {createRouter} from '../app/providers/router.mjs';
import {FORMATS,PRESETS,kindFits,modelKind,parseModelURL} from '../app/providers/formats.mjs';
import {createStt,migrateSttServers,validateStt,MIGRATION_MARKER} from '../app/stt.mjs';

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-sttmig-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));return dir;};
const fake=(on=true)=>({isEncryptionAvailable:()=>on,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().slice(4)});
const reply=body=>new Response(JSON.stringify(body),{status:200});
const pcm=Buffer.alloc(3200,1);
const local=(extra={})=>({id:'box',kind:'stt-openai',label:'Speech box',baseURL:'http://127.0.0.1:8000/v1',auth:'none',model:'whisper-1',...extra});
const cloud=(id,baseURL,extra={})=>({id,kind:'stt-openai',label:id,baseURL,auth:'key',remote:true,model:'whisper-1',...extra});
const dg=(extra={})=>({id:'dg',kind:'stt-deepgram',label:'Deepgram',model:'nova-3',...extra});

function setup(t,{old=[],keys={},servers=[],serverKeys={}}={}){
  const dir=temp(t),safe=fake();
  const legacy=()=>new ProviderSettings({file:join(dir,'stt-providers.json'),keyFile:join(dir,'stt-keys.json'),safeStorage:safe,validate:validateStt});
  const settings=(safeStorage=safe)=>new ProviderSettings({file:join(dir,'providers.json'),keyFile:join(dir,'provider-keys.json'),safeStorage});
  if(old.length){const l=legacy();for(const o of old)l.save(o);for(const [id,k] of Object.entries(keys))l.setKey(id,k);}
  if(servers.length){const s=settings();for(const x of servers)s.save(x);for(const [id,k] of Object.entries(serverKeys))s.setKey(id,k);}
  const marker=join(dir,MIGRATION_MARKER);
  const read=f=>existsSync(join(dir,f))?readFileSync(join(dir,f),'utf8'):null;
  const run=({safeStorage=safe,mark=marker}={})=>{const s=settings(safeStorage);return {result:migrateSttServers({legacy:legacy(),settings:s,marker:mark}),s};};
  return {dir,legacy,settings,marker,read,run};
}

test('formats: the two speech-to-text formats, the Deepgram preset and model types',()=>{
  assert.deepEqual([FORMATS.transcriptions.stt,FORMATS.deepgram.stt],[true,true]);
  assert.deepEqual(PRESETS.deepgram.formats,['deepgram']);assert.equal(PRESETS.deepgram.base,'https://api.deepgram.com/v1');assert.equal(PRESETS.deepgram.sttModel,'nova-3');
  for(const id of ['openai','azure','groq','vllm','litellm','other'])assert.ok(PRESETS[id].formats.includes('transcriptions'),id);
  for(const id of ['anthropic','gemini','openrouter','ollama','lmstudio','llamacpp'])assert.ok(!PRESETS[id].formats.includes('transcriptions'),id);
  assert.deepEqual([modelKind('anything','transcriptions'),modelKind('gpt-4o','deepgram'),modelKind('x','transcriptions','chat')],['stt','stt','stt'],'a speech-to-text format is always stt');
  assert.deepEqual([kindFits('stt','transcriptions'),kindFits('chat','transcriptions'),kindFits('live','deepgram')],[true,false,false]);
});

test('Add by URL: a transcriptions address and a Deepgram address',()=>{
  const a=parseModelURL('https://r1.openai.azure.com/openai/v1/audio/transcriptions');
  assert.deepEqual([a.preset,a.format,a.base,a.resource],['azure','transcriptions','https://r1.openai.azure.com/openai/v1','r1']);
  const g=parseModelURL('https://api.groq.com/openai/v1/audio/transcriptions');
  assert.deepEqual([g.preset,g.format,g.base],['groq','transcriptions','https://api.groq.com/openai/v1']);
  const d=parseModelURL('https://api.deepgram.com/v1/listen?model=nova-2&smart_format=true');
  assert.deepEqual([d.preset,d.format,d.base,d.name],['deepgram','deepgram','https://api.deepgram.com/v1','nova-2']);
  assert.equal(parseModelURL('https://api.deepgram.com/v1/listen').name,'nova-3');
  assert.throws(()=>parseModelURL('https://api.anthropic.com/v1/audio/transcriptions'),/does not offer/);
});

test('Add by URL saves a speech-to-text model with its format on a server that keeps a chat default',t=>{
  const {settings}=setup(t),s=settings();
  s.addByURL({url:'http://127.0.0.1:8000/v1/audio/transcriptions',name:'whisper-1'});
  const p=s.list()[0];
  assert.equal(p.preset,'other');assert.equal(p.defaultFormat,'chat');assert.equal(p.models['whisper-1'].format,'transcriptions');
});

test('router: Check sends silence to a speech-to-text model; tts stays not supported; a Deepgram server has a Test but no list',async t=>{
  const {settings}=setup(t),s=settings(),bodies=[];
  s.save({id:'box',preset:'other',label:'Box',baseURL:'http://127.0.0.1:8000/v1',auth:'none',models:{w:{added:true,format:'transcriptions'}}});
  assert.throws(()=>s.save({...s.get('box'),models:{...s.get('box').models,'tts-1':{added:true}}}),/Text-to-speech/,'a tts model cannot be saved');
  s.save({id:'dg',preset:'deepgram',label:'DG',models:{'nova-3':{added:true}}});s.setKey('dg','dg-key-1234');
  const fetch=async(url,init)=>{bodies.push(url);return url.includes('/listen')?reply({results:{channels:[{alternatives:[{transcript:''}]}]}}):reply({text:''});};
  const stt=createStt({settings:s,fetch}),router=createRouter({chatgpt:{models:async()=>[]},settings:s,fetch,stt});
  const asked=await router.check('box',['w','tts-1']);
  assert.deepEqual(asked.results.map(r=>r.code),['works','unsupported']);assert.equal(asked.failed,0);
  assert.deepEqual((await router.check('box')).results.map(r=>r.remoteId),['w'],'the whole-server check includes speech-to-text, not tts');
  assert.deepEqual(await router.test('dg'),{count:1,sttOnly:true});
  await assert.rejects(router.list('dg'),/Type the model name/);
  assert.ok(bodies.every(u=>!u.includes('tts')));
});

test('migration: nothing to move writes nothing',t=>{
  const {run,read}=setup(t);
  assert.deepEqual(run().result,{map:{}});
  assert.equal(read('providers.json'),null);assert.equal(read(MIGRATION_MARKER),null);
});

test('migration: new servers by host, keys moved encrypted, old files unchanged, marker written',t=>{
  const old=[local(),cloud('oa','https://api.openai.com/v1'),cloud('az','https://r1.openai.azure.com/openai/v1',{model:'my-whisper',language:'en'}),cloud('gq','https://api.groq.com/openai/v1',{model:'whisper-large-v3'}),
    cloud('odd','https://stt.example.com/v1',{model:'big'}),cloud('azold','https://r2.openai.azure.com/openai/deployments/w')];
  const keys={oa:'sk-oa-secret',az:'az-secret',gq:'gq-secret',odd:'odd-secret',azold:'azold-secret'};
  const {run,read}=setup(t,{old,keys});
  const before=[read('stt-providers.json'),read('stt-keys.json')];
  const {result,s}=run();
  assert.deepEqual(result,{map:{box:'box/whisper-1',oa:'oa/whisper-1',az:'az/my-whisper',gq:'gq/whisper-large-v3',odd:'odd/big',azold:'azold/whisper-1'},fresh:true,servers:6,merged:0,noKey:0});
  const by=Object.fromEntries(s.list().map(p=>[p.id,p]));
  assert.deepEqual(Object.values(by).map(p=>p.preset),['other','openai','azure','groq','other','other']);
  assert.equal(by.az.resource,'r1');assert.equal(by.az.models['my-whisper'].language,'en');
  assert.equal(by.box.baseURL,'http://127.0.0.1:8000/v1');assert.equal(by.box.auth,'none');
  assert.equal(by.odd.baseURL,'https://stt.example.com/v1');assert.equal(by.odd.remote,true);
  assert.equal(by.azold.baseURL,'https://r2.openai.azure.com/openai/deployments/w','an Azure address that is not the v1 address stays as it is (Other)');
  for(const p of Object.values(by))assert.equal(p.modelMode,'chosen');
  for(const [id,key] of Object.entries(keys))assert.equal(s.getKey(id),key,id);
  const keyFile=read('provider-keys.json');
  for(const key of Object.values(keys))assert.doesNotMatch(keyFile,new RegExp(key),'keys are stored encrypted');
  assert.deepEqual([read('stt-providers.json'),read('stt-keys.json')],before,'the old files are not changed');
  const marker=read(MIGRATION_MARKER);
  assert.doesNotMatch(marker,/secret/);assert.equal(JSON.parse(marker).map.oa,'oa/whisper-1');
  // Every moved model is a speech-to-text choice.
  assert.deepEqual(createStt({settings:s}).options().map(o=>o.id),Object.values(result.map));
});

test('migration: a server with the same address and the same key gets the model; another key makes a new server',t=>{
  const servers=[{id:'mine',preset:'openai',label:'My OpenAI',models:{'gpt-4o':{added:true}}},{id:'lan',preset:'other',label:'LAN',baseURL:'http://127.0.0.1:8000/v1',auth:'none',models:{}}];
  const old=[cloud('oa','https://api.openai.com/v1'),cloud('oa2','https://api.openai.com/v1',{model:'gpt-4o-transcribe'}),local()];
  const {run}=setup(t,{old,keys:{oa:'sk-same-1234',oa2:'sk-other-1234'},servers,serverKeys:{mine:'sk-same-1234'}});
  const {result,s}=run();
  assert.deepEqual(result,{map:{oa:'mine/whisper-1',oa2:'oa2/gpt-4o-transcribe',box:'lan/whisper-1'},fresh:true,servers:1,merged:2,noKey:0});
  assert.deepEqual(Object.keys(s.get('mine').models),['gpt-4o','whisper-1']);assert.equal(s.get('mine').models['whisper-1'].format,'transcriptions');
  assert.equal(s.get('mine').models['gpt-4o'].format,undefined,'the chat model is not changed');
  assert.equal(s.getKey('mine'),'sk-same-1234');assert.equal(s.getKey('oa2'),'sk-other-1234');
  assert.equal(s.get('lan').models['whisper-1'].format,'transcriptions');
});

test('migration: Deepgram becomes the Deepgram preset; a taken id gets a new one; the reference follows it',t=>{
  const {run}=setup(t,{old:[dg()],keys:{dg:'dg-secret-key'},servers:[{id:'dg',preset:'other',label:'Taken',baseURL:'http://127.0.0.1:9/v1',auth:'none'}]});
  const {result,s}=run();
  assert.deepEqual(result.map,{dg:'dg-2/nova-3'});
  const p=s.get('dg-2');
  assert.deepEqual([p.preset,p.label,Object.keys(p.models).join(),s.getKey('dg-2')],['deepgram','Deepgram','nova-3','dg-secret-key']);
  assert.equal(createStt({settings:s,renamed:result.map}).renamed('dg'),'dg-2/nova-3');
});

test('migration: a server whose key is missing is moved without a key and counted',t=>{
  const {run}=setup(t,{old:[dg(),cloud('oa','https://api.openai.com/v1')]});
  const {result,s}=run();
  assert.equal(result.noKey,2);assert.equal(result.merged,0);
  assert.equal(s.hasKey('dg'),false);assert.equal(s.hasKey('oa'),false);
  assert.deepEqual(createStt({settings:s}).options(),[],'a model without its key is not offered');
});

test('migration runs once: the marker keeps the map, later old servers are not moved',t=>{
  const {run,legacy,read}=setup(t,{old:[local()]});
  const first=run().result;
  const l=legacy();l.save(local({id:'late',baseURL:'http://127.0.0.1:8100/v1'}));
  const providers=read('providers.json');
  assert.deepEqual(run().result,{map:first.map});
  assert.equal(read('providers.json'),providers);
  // An unreadable marker still means done.
  writeFileSync(join(legacy().file,'..',MIGRATION_MARKER),'{nope');
  assert.deepEqual(run().result,{map:{}});
});

test('migration failures keep the old data: no encryption, a failed write, unreadable files',t=>{
  const {run,read,dir}=setup(t,{old:[dg()],keys:{dg:'dg-key-1234'},servers:[{id:'mine',preset:'openai',label:'Mine'}],serverKeys:{mine:'sk-mine-1234'}});
  const files=()=>[read('providers.json'),read('provider-keys.json'),read('stt-providers.json'),read('stt-keys.json')];
  const before=files();
  assert.throws(()=>run({safeStorage:fake(false)}),/encryption/);
  assert.deepEqual(files(),before);assert.equal(read(MIGRATION_MARKER),null);
  // The marker cannot be written: the new servers and keys are rolled back.
  writeFileSync(join(dir,'not-a-folder'),'x');
  assert.throws(()=>run({mark:join(dir,'not-a-folder',MIGRATION_MARKER)}));
  assert.deepEqual(JSON.parse(read('providers.json')).providers.map(p=>p.id),['mine']);
  assert.deepEqual(Object.keys(JSON.parse(read('provider-keys.json')).keys),['mine']);
  assert.equal(read(MIGRATION_MARKER),null);
  // An unreadable providers.json is never written over; an unreadable old file is not moved.
  writeFileSync(join(dir,'providers.json'),'{broken');
  assert.throws(()=>run(),/model servers could not be read/);assert.equal(read('providers.json'),'{broken');
  writeFileSync(join(dir,'providers.json'),before[0]);writeFileSync(join(dir,'stt-providers.json'),'{broken');
  assert.throws(()=>run(),/old speech servers could not be read/);assert.equal(read('providers.json'),before[0]);
  assert.equal(read(MIGRATION_MARKER),null,'the next start tries again');
});

test('a failed migration leaves the old speech server usable',async t=>{
  const {legacy,settings}=setup(t,{old:[local()]});
  const urls=[],router=createStt({settings:settings(),legacy:legacy(),fetch:async url=>{urls.push(url);return reply({text:'ok'});}});
  assert.equal(await router.transcriber('box').transcribe(pcm),'ok');
  assert.equal(urls[0],'http://127.0.0.1:8000/v1/audio/transcriptions');
});
