import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRouter} from '../app/providers/router.mjs';
import {ProviderSettings,validateServer,validateAddress} from '../app/providers/settings.mjs';
import {PRESETS,FORMATS,viewFor,azureResource,tidyAddress} from '../app/providers/formats.mjs';
import {keyHeaders} from '../app/providers/common.mjs';
import {validateStt} from '../app/stt.mjs';

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-v2-test-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const fakeStore=()=>({isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().slice(4)});
const paths=dir=>({file:join(dir,'providers.json'),keyFile:join(dir,'keys.json'),safeStorage:fakeStore()});
const v1=(kind,over={})=>({id:kind,kind,label:kind,baseURL:'https://gw.example.com/v1',auth:'key',remote:true,enabled:true,options:{},models:{m1:{label:'M1'}},...over});
const chatgpt={session:async()=>({status:'disconnected',sharing:false}),models:async()=>[],run:async()=>({text:'',calls:[]}),warm:async()=>false};
const input=[{role:'developer',content:'Rules.'},{role:'user',content:'Hi'}];
// The request one run sends: URL and the headers that carry the key.
async function sent(settings,id,model){
  const calls=[];
  const fetch=async(url,init)=>{calls.push([String(url),Object.fromEntries(Object.entries(init?.headers??{}).map(([k,v])=>[k.toLowerCase(),v]))]);return /\/models(\?|$)/.test(String(url))?Response.json({data:[{id:'m1'},{id:'gpt-4o'},{id:'claude-sonnet-4-5'}]}):new Response('{}',{status:400});};
  const router=createRouter({chatgpt,settings,fetch});
  await router.models().catch(()=>{});
  await router.run({model:id+'/'+model,input}).catch(()=>{});
  return calls.filter(([u])=>!/\/models(\?|$)/.test(u)).at(0);
}

test('migration: every Phase 3 kind keeps its address and key header, and the key keeps working',async t=>{
  const dir=temp(t),p=paths(dir);
  const kinds=['openai-chat','openai-responses','anthropic'];
  const old=kinds.map(k=>v1(k));
  const before=[],model={'openai-chat':'m1','openai-responses':'gpt-4o',anthropic:'claude-sonnet-4-5'};
  // What Phase 3 sent: Bearer for both OpenAI kinds, x-api-key + anthropic-version for Anthropic, one fixed or free address.
  const expect={'openai-chat':['https://gw.example.com/v1/chat/completions','authorization','Bearer sk-test-key-1234'],'openai-responses':['https://api.openai.com/v1/responses','authorization','Bearer sk-test-key-1234'],anthropic:['https://api.anthropic.com/v1/messages','x-api-key','sk-test-key-1234']};
  writeFileSync(p.file,JSON.stringify({version:1,providers:old}));
  const s=new ProviderSettings(p);
  assert.equal(s.error,'');
  assert.deepEqual(s.list().map(x=>[x.id,x.preset,x.defaultFormat,x.modelMode,x.headerStyle]),[['openai-chat','other','chat','all','auto'],['openai-responses','openai','responses','all','auto'],['anthropic','anthropic','anthropic','all','auto']]);
  for(const k of kinds)s.setKey(k,'sk-test-key-1234');
  for(const k of kinds){
    const [url,header,value]=expect[k];
    const hit=await sent(s,k,model[k]);
    assert.equal(hit?.[0],url,k);assert.equal(hit?.[1][header],value,k);
    before.push(hit);
  }
  assert.equal(s.getKey('anthropic'),'sk-test-key-1234');
  assert.equal(JSON.parse(readFileSync(p.file,'utf8')).version,1,'nothing is written by reading');
  // The first version 2 save writes the backup once and keeps every key.
  s.save({...s.get('openai-chat'),label:'Renamed'});
  assert.equal(JSON.parse(readFileSync(p.file,'utf8')).version,2);
  const backup=join(dir,'providers.v1.json');
  assert.deepEqual(JSON.parse(readFileSync(backup,'utf8')).providers.map(x=>x.kind),kinds);
  s.save({...s.get('anthropic'),label:'Again'});
  assert.equal(JSON.parse(readFileSync(backup,'utf8')).providers[0].label,'openai-chat','the backup is not overwritten');
  const again=new ProviderSettings(p);
  for(const k of kinds){assert.equal(again.getKey(k),'sk-test-key-1234');}
  assert.deepEqual(await sent(again,'anthropic',model.anthropic).then(h=>h[0]),before[2][0]);
  assert.equal((await sent(again,'openai-chat','m1'))[1].authorization,before[0][1].authorization);
});

test('migration: a v1 gemini server becomes the gemini preset; a bad entry gives an error and an empty list',t=>{
  const dir=temp(t),p=paths(dir);
  writeFileSync(p.file,JSON.stringify({version:1,providers:[v1('gemini',{baseURL:'https://generativelanguage.googleapis.com/v1beta'})]}));
  const s=new ProviderSettings(p);
  assert.deepEqual([s.get('gemini').preset,s.get('gemini').modelMode,s.get('gemini').defaultFormat],['gemini','chosen','gemini-live']);
  writeFileSync(p.file,JSON.stringify({version:1,providers:[v1('openai-chat'),v1('bogus',{id:'b'})]}));
  const bad=new ProviderSettings(p);
  assert.match(bad.error,/could not be read/);assert.deepEqual(bad.list(),[]);
  assert.equal(existsSync(join(dir,'providers.v1.json')),false);
});

test('version 2 file round trip, and the speech-server store still reads and writes version 1',t=>{
  const dir=temp(t),p=paths(dir);
  const s=new ProviderSettings(p);
  s.save({id:'a',preset:'ollama',label:'A',baseURL:'http://127.0.0.1:11434/v1',auth:'none'});
  const again=new ProviderSettings(p);
  assert.deepEqual(again.list(),s.list());assert.equal(JSON.parse(readFileSync(p.file,'utf8')).version,2);
  const q=paths(join(dir,'stt'));
  const stt=new ProviderSettings({...q,file:join(dir,'stt.json'),validate:validateStt});
  stt.save({id:'w',kind:'stt-openai',label:'W',baseURL:'http://127.0.0.1:8000/v1',auth:'none',model:'whisper-1'});
  assert.equal(JSON.parse(readFileSync(join(dir,'stt.json'),'utf8')).version,1);
  assert.equal(new ProviderSettings({...q,file:join(dir,'stt.json'),validate:validateStt}).list().length,1);
});

test('azure: the resource name rule, both hosts, and the header per format',()=>{
  assert.equal(azureResource('Contoso-AI'),'contoso-ai');
  assert.equal(azureResource('https://contoso-ai.openai.azure.com/openai/v1/'),'contoso-ai');
  assert.equal(azureResource('contoso-ai.services.ai.azure.com'),'contoso-ai');
  for(const bad of ['','a','-ab','ab-','a_b','evil.com','contoso.openai.azure.com.evil.com',null,'a b'])assert.equal(azureResource(bad),null,String(bad));
  const server=validateServer({id:'az',preset:'azure',label:'Az',resource:'https://Contoso-AI.openai.azure.com/',models:{d1:{},c1:{format:'anthropic'}}});
  assert.equal(server.resource,'contoso-ai');assert.equal(server.modelMode,'chosen');
  const chat=viewFor(server,'chat'),messages=viewFor(server,'anthropic');
  assert.deepEqual([chat.baseURL,chat.headerStyle],['https://contoso-ai.openai.azure.com/openai/v1','api-key']);
  assert.deepEqual([messages.baseURL,messages.headerStyle],['https://contoso-ai.services.ai.azure.com/anthropic/v1','x-api-key']);
  assert.deepEqual([viewFor(server,'responses').headerStyle,viewFor(server,'realtime').baseURL],['api-key','https://contoso-ai.openai.azure.com/openai/v1']);
  assert.throws(()=>validateServer({id:'az',preset:'azure',label:'Az',resource:'evil.com'}),/resource name/);
  assert.equal(validateServer({id:'az',preset:'azure',label:'Az',resource:'ab',headerStyle:'bearer',baseURL:'http://127.0.0.1:1'}).headerStyle,'auto');
});

test('azure: a chat run goes to the resource host with the api-key header, a Messages run to the Foundry host with x-api-key',async t=>{
  const dir=temp(t),s=new ProviderSettings(paths(dir));
  s.save({id:'az',preset:'azure',label:'Az',resource:'contoso-ai',defaultFormat:'chat',models:{d1:{},c1:{format:'anthropic'}}});
  s.setKey('az','azure-key-12345');
  const a=await sent(s,'az','d1'),b=await sent(s,'az','c1');
  assert.equal(a[0],'https://contoso-ai.openai.azure.com/openai/v1/chat/completions');assert.equal(a[1]['api-key'],'azure-key-12345');assert.equal(a[1].authorization,undefined);
  assert.equal(b[0],'https://contoso-ai.services.ai.azure.com/anthropic/v1/messages');assert.equal(b[1]['x-api-key'],'azure-key-12345');assert.equal(b[1]['anthropic-version']!==undefined,true);
});

test('free Anthropic-compatible address: any base, x-api-key and anthropic-version, https for another computer',async t=>{
  const dir=temp(t),s=new ProviderSettings(paths(dir));
  s.save({id:'gw',preset:'litellm',label:'GW',baseURL:'http://127.0.0.1:4000/anthropic/v1',auth:'key',defaultFormat:'anthropic',modelMode:'chosen',models:{c:{}}});
  s.setKey('gw','gateway-key-123');
  const hit=await sent(s,'gw','c');
  assert.equal(hit[0],'http://127.0.0.1:4000/anthropic/v1/messages');
  assert.equal(hit[1]['x-api-key'],'gateway-key-123');assert.equal(hit[1]['anthropic-version']!==undefined,true);assert.equal(hit[1].authorization,undefined);
  assert.throws(()=>validateServer({id:'g2',preset:'litellm',label:'G',baseURL:'http://10.0.0.5/v1',auth:'key',remote:true}),/https/);
  assert.throws(()=>validateServer({id:'g2',preset:'litellm',label:'G',baseURL:'https://gw.example.com/v1',auth:'key',remote:false}),/./);
});

test('header styles and the key header override',()=>{
  assert.deepEqual(keyHeaders('bearer','k'),{authorization:'Bearer k'});
  assert.deepEqual(keyHeaders('api-key','k'),{'api-key':'k'});
  assert.deepEqual(keyHeaders('x-api-key','k'),{'x-api-key':'k'});
  assert.deepEqual(keyHeaders('goog','k'),{'x-goog-api-key':'k'});
  assert.equal(viewFor({preset:'other',headerStyle:'api-key',baseURL:'https://x.example.com'},'chat').headerStyle,'api-key');
  assert.equal(viewFor({preset:'other',headerStyle:'auto',baseURL:'https://x.example.com'},'anthropic').headerStyle,'x-api-key');
  assert.equal(viewFor({preset:'openai',headerStyle:'auto'},'responses').baseURL,'https://api.openai.com/v1');
});

test('the saved key is cleared when the address, auth, place, header style, preset or resource changes',t=>{
  const dir=temp(t),s=new ProviderSettings(paths(dir));
  const base={id:'k',preset:'other',label:'K',baseURL:'https://gw.example.com/v1',auth:'key',remote:true,headerStyle:'bearer'};
  const fresh=over=>{s.save(base);s.setKey('k','secret-key-123');assert.equal(s.hasKey('k'),true);s.save({...base,...over});return s.hasKey('k');};
  assert.equal(fresh({label:'New name',enabled:false}),true,'a rename keeps the key');
  assert.equal(fresh({baseURL:'https://other.example.com/v1'}),false);
  assert.equal(fresh({headerStyle:'api-key'}),false);
  assert.equal(fresh({auth:'none',remote:false,baseURL:'http://127.0.0.1:1/v1'}),false);
  s.save({id:'z',preset:'azure',label:'Z',resource:'one-res'});s.setKey('z','secret-key-123');
  s.save({id:'z',preset:'azure',label:'Z',resource:'two-res'});assert.equal(s.hasKey('z'),false);
});

test('presets: every preset validates, fixed ones ignore the address, formats are known',()=>{
  const ids=['openai','anthropic','gemini','azure','openrouter','groq','deepgram','ollama','lmstudio','llamacpp','vllm','litellm','other'];
  assert.deepEqual(Object.keys(PRESETS),ids);
  for(const [id,preset] of Object.entries(PRESETS)){
    assert.ok(preset.help&&preset.help.length<100,id+' has one short help line');
    for(const f of preset.formats)assert.ok(FORMATS[f],id+' '+f);
    const ok=validateServer({id:'x',preset:id,label:'X',...(preset.azure?{resource:'abc'}:{}),...(id==='other'?{baseURL:'http://127.0.0.1:9/v1'}:{}),...(preset.editable?{auth:'none'}:{})});
    assert.equal(ok.preset,id);
    assert.ok(preset.formats.includes(ok.defaultFormat));
  }
  assert.throws(()=>validateServer({id:'x',preset:'other',label:'X',baseURL:'ftp://x'}),/./);
  assert.throws(()=>validateServer({id:'x',preset:'ollama',label:'X',defaultFormat:'realtime'}),/API format/);
  assert.equal(validateServer({id:'x',preset:'groq',baseURL:'http://evil'}).baseURL,'https://api.groq.com/openai/v1');
});

test('per-model format and reply limit name',()=>{
  const s=validateServer({id:'x',preset:'litellm',label:'X',baseURL:'http://127.0.0.1:4000/v1',auth:'none',models:{a:{format:'anthropic',maxOutput:2048},b:{maxOutputParam:'max_completion_tokens',maxOutput:512}}});
  assert.equal(s.models.a.format,'anthropic');assert.equal(s.models.b.maxOutputParam,'max_completion_tokens');
  assert.throws(()=>validateServer({id:'x',preset:'groq',models:{a:{format:'anthropic'}}}),/./);
  assert.throws(()=>validateServer({id:'x',preset:'groq',models:{a:{maxOutputParam:'limit'}}}),/./);
});

test('limits: 16 servers, 300 entries per server, 500 in total',()=>{
  const existing=Array.from({length:16},(_,i)=>({id:'s'+i,models:{}}));
  assert.throws(()=>validateServer({id:'new',preset:'groq'},existing),/./);
  assert.doesNotThrow(()=>validateServer({id:'s1',preset:'groq'},existing));
  const many=n=>Object.fromEntries(Array.from({length:n},(_,i)=>['m'+i,{}]));
  assert.doesNotThrow(()=>validateServer({id:'x',preset:'groq',models:many(300)}));
  assert.throws(()=>validateServer({id:'x',preset:'groq',models:many(301)}),/Too many/);
  assert.throws(()=>validateServer({id:'x',preset:'groq',models:many(300)},[{id:'o',models:many(300)}]),/Too many/);
});

test('paste mistakes in a free address are fixed, and the shared address rules still refuse the rest',()=>{
  assert.equal(tidyAddress('  http://127.0.0.1:11434/v1/  '),'http://127.0.0.1:11434/v1');
  assert.equal(tidyAddress('localhost:1234/v1/chat/completions'),'http://localhost:1234/v1');
  assert.equal(tidyAddress('gw.example.com/v1/messages'),'https://gw.example.com/v1');
  assert.equal(tidyAddress('https://gw.example.com/v1/models'),'https://gw.example.com/v1');
  assert.equal(validateServer({id:'x',preset:'other',label:'X',baseURL:'gw.example.com/v1/',auth:'key',remote:true}).baseURL,'https://gw.example.com/v1');
  assert.throws(()=>validateAddress({baseURL:'https://u:p@gw.example.com/v1',auth:'key',remote:true}),/./);
  assert.throws(()=>validateAddress({baseURL:'https://gw.example.com/v1?key=1',auth:'key',remote:true}),/./);
});

test('ui.js keeps the same preset ids and names as the server presets',()=>{
  const ui=readFileSync(new URL('../ui/ui.js',import.meta.url),'utf8');
  const block=ui.slice(ui.indexOf('const providerPresets'),ui.indexOf('const presetName'));
  for(const [id,preset] of Object.entries(PRESETS)){
    assert.ok(new RegExp('\\n  '+id+': \\{name: \''+preset.label.replace(/[.*+?^${}()|[\]\\\/]/g,'\\$&')+'\'').test(block),id);
    assert.ok(block.includes(preset.help),id+' help');
    if(preset.base)assert.ok(block.includes(preset.base),id+' base');
  }
});
