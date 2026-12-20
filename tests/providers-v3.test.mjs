import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRouter} from '../app/providers/router.mjs';
import {createChatCompletions} from '../app/providers/chat-completions.mjs';
import {ProviderSettings} from '../app/providers/settings.mjs';
import {parseModelURL} from '../app/providers/formats.mjs';

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-v3-test-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const fakeStore=()=>({isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().slice(4)});
const store=dir=>new ProviderSettings({file:join(dir,'providers.json'),keyFile:join(dir,'keys.json'),safeStorage:fakeStore()});
const chatgpt={session:async()=>({status:'disconnected',sharing:false}),models:async()=>[],run:async()=>({text:'',calls:[]}),warm:async()=>false};

test('parseModelURL: every path row, host to preset, and the base',()=>{
  const rows=[
    ['https://r1.openai.azure.com/openai/deployments/gpt-x/chat/completions?api-version=2024-10-21','azure','chat','https://r1.openai.azure.com/openai/v1','gpt-x'],
    ['https://r1.openai.azure.com/openai/v1/chat/completions','azure','chat','https://r1.openai.azure.com/openai/v1',''],
    ['https://r1.services.ai.azure.com/openai/v1/responses','azure','responses','https://r1.openai.azure.com/openai/v1',''],
    ['https://r1.services.ai.azure.com/anthropic/v1/messages','azure','anthropic','https://r1.services.ai.azure.com/anthropic/v1',''],
    ['https://r1.cognitiveservices.azure.com/openai/v1/chat/completions','azure','chat','https://r1.openai.azure.com/openai/v1',''],
    ['wss://r1.openai.azure.com/openai/v1/realtime?model=rt-dep&api-version=x','azure','realtime','https://r1.openai.azure.com/openai/v1','rt-dep'],
    ['wss://r1.openai.azure.com/openai/v1/live/sessions','azure','gpt-live','https://r1.openai.azure.com/openai/v1','gpt-live-1'],
    ['https://api.openai.com/v1/responses','openai','responses','https://api.openai.com/v1',''],
    ['wss://api.openai.com/v1/live/sessions','openai','gpt-live','https://api.openai.com/v1','gpt-live-1'],
    ['https://api.anthropic.com/v1/messages','anthropic','anthropic','https://api.anthropic.com/v1',''],
    ['https://openrouter.ai/api/v1/chat/completions','openrouter','chat','https://openrouter.ai/api/v1',''],
    ['https://api.groq.com/openai/v1/chat/completions/','groq','chat','https://api.groq.com/openai/v1',''],
    ['http://127.0.0.1:11434/v1/chat/completions#frag','other','chat','http://127.0.0.1:11434/v1',''],
    ['https://gw.example.com/anthropic/v1/messages','other','anthropic','https://gw.example.com/anthropic/v1',''],
    ['ws://127.0.0.1:4000/v1/realtime?model=m&key=secret','other','realtime','http://127.0.0.1:4000/v1','m']
  ];
  for(const [url,preset,format,base,name] of rows){
    const r=parseModelURL(url);
    assert.deepEqual([r.preset,r.format,r.base,r.name],[preset,format,base,name],url);
    assert.doesNotMatch(JSON.stringify(r),/secret|\?/,'the query is dropped');
  }
  assert.match(parseModelURL(rows[0][0]).note,/v1 address/);
  assert.equal(parseModelURL(rows[1][0]).note,undefined);
  assert.deepEqual([parseModelURL('https://gw.example.com/v1/chat/completions').needsRemote,parseModelURL('http://127.0.0.1:1/v1/chat/completions').needsRemote,parseModelURL(rows[0][0]).needsRemote],[true,false,false]);
});

test('parseModelURL: refusals',()=>{
  const refuse=(url,re)=>assert.throws(()=>parseModelURL(url),re,String(url));
  refuse('https://r1.openai.azure.com/openai/v1/embeddings',/known API path/);
  refuse('https://r1.openai.azure.com/openai/v1',/known API path/);
  refuse('https://api.openai.com/v1/messages',/does not offer/);
  refuse('https://api.anthropic.com/v1/chat/completions',/does not offer/);
  refuse('https://gw.example.com/v1/live/sessions',/does not offer/);
  refuse('https://user:pw@gw.example.com/v1/chat/completions',/user name/);
  refuse('ftp://gw.example.com/v1/chat/completions',/https/);
  refuse('http://gw.example.com/v1/chat/completions',/https/);
  refuse('not a url',/web address/);
  refuse('',/Paste/);
  refuse('https://gw.example.com/'+'a'.repeat(500)+'/chat/completions',/500/);
  refuse(null,/Paste/);
});

test('parseModelURL: the saved list tells which server the model joins, and no request is made',()=>{
  const list=[{id:'az',label:'Az',preset:'azure',resource:'r1'},{id:'gw',label:'GW',preset:'litellm',baseURL:'https://gw.example.com/v1'},{id:'oa',label:'OA',preset:'openai'}];
  assert.equal(parseModelURL('https://r1.services.ai.azure.com/anthropic/v1/messages',list).server.id,'az');
  assert.equal(parseModelURL('https://r1.openai.azure.com/openai/v1/responses',list).server.id,'az');
  assert.equal(parseModelURL('https://r2.openai.azure.com/openai/v1/responses',list).server,null);
  assert.equal(parseModelURL('https://gw.example.com/v1/chat/completions',list).server.id,'gw','an editable server of any preset matches by address');
  assert.equal(parseModelURL('https://api.openai.com/v1/chat/completions',list).server.id,'oa');
});

test('chat listing: Azure hints (chat, retiring) with an injected clock, and the limit',async()=>{
  const data=[{id:'a',capabilities:{chat_completion:true}},{id:'e',capabilities:{chat_completion:false}},{id:'old',capabilities:{chat_completion:true},deprecation:{inference:'2025-01-01'}},{id:'soon',deprecation:{inference:'2030-01-01'}},{id:'dead',lifecycle_status:'deprecated'},{id:'plain'}];
  const make=now=>createChatCompletions({config:{id:'az',label:'Az',baseURL:'https://r1.openai.azure.com/openai/v1',auth:'key',remote:true,headerStyle:'api-key'},getKey:()=>'k-123456789',fetch:async()=>Response.json({data}),now});
  const listed=await make(()=>Date.parse('2026-01-01')).models();
  assert.deepEqual(listed.map(m=>[m.remoteId,m.chat,m.deprecated]),[['a',true,undefined],['e',false,undefined],['old',true,true],['soon',undefined,undefined],['dead',undefined,true],['plain',undefined,undefined]]);
  assert.equal((await make(()=>Date.parse('2031-01-01')).models()).find(m=>m.remoteId==='soon').deprecated,true);
  assert.equal((await make(()=>0).models(undefined,{limit:2})).length,2);
});

const many=n=>({data:Array.from({length:n},(_,i)=>({id:'m'+i}))});
test('router.list: up to 1000 items, chat hint null when unknown, nothing saved, responses lists non-chat names and Live',async t=>{
  const dir=temp(t),s=store(dir),calls=[];
  s.save({id:'big',preset:'ollama',label:'Big',baseURL:'http://127.0.0.1:11434/v1',auth:'none'});
  s.save({id:'oa',preset:'openai',label:'OA'});s.setKey('oa','sk-test-key-1234');
  const fetch=async url=>{calls.push(String(url));return String(url).startsWith('https://api.openai.com')?Response.json({data:[{id:'gpt-4o'},{id:'text-embedding-3'},{id:'gpt-realtime-1'},{id:'whisper-1'}]}):Response.json(many(1200));};
  const router=createRouter({chatgpt,settings:s,fetch});
  const before=readFileSync(join(dir,'providers.json'),'utf8');
  const big=await router.list('big');
  assert.equal(big.items.length,1000);assert.equal(big.truncated,true);assert.equal(big.source,'models');assert.equal(big.items[0].chat,null);
  const oa=await router.list('oa');
  assert.deepEqual(oa.items.map(i=>[i.remoteId,i.chat,i.live]),[['gpt-4o',true,undefined],['text-embedding-3',false,undefined],['gpt-realtime-1',false,true],['whisper-1',false,undefined]]);
  assert.equal(oa.truncated,false);
  assert.equal(readFileSync(join(dir,'providers.json'),'utf8'),before,'nothing is saved');
  await assert.rejects(router.list('missing'),/does not exist/);
  s.save({id:'g',preset:'gemini',label:'G'});
  await assert.rejects(router.list('g'),/Live voice only/);
  const exact=createRouter({chatgpt,settings:s,fetch:async()=>Response.json(many(1000))});
  assert.equal((await exact.list('big')).truncated,false);
});

test('chosen mode makes no request on models() or warm(); all mode lists and shows added entries',async t=>{
  const dir=temp(t),s=store(dir);let calls=0;
  s.save({id:'ch',preset:'litellm',label:'Ch',baseURL:'http://127.0.0.1:11434/v1',auth:'none',modelMode:'chosen',models:{a:{added:true},b:{hidden:true},c:{format:'responses',added:true},rt:{format:'realtime',added:true}}});
  s.save({id:'al',preset:'ollama',label:'Al',baseURL:'http://127.0.0.1:11435/v1',auth:'none',modelMode:'all',models:{x:{added:true},y:{}}});
  const fetch=async url=>{calls++;return Response.json({data:[{id:'one'},{id:'y'}]});};
  const router=createRouter({chatgpt,settings:s,fetch});
  const models=await router.models();
  const ids=models.map(m=>m.id);
  assert.equal(calls,1,'only the all-mode server was listed');
  assert.deepEqual(ids.filter(i=>i.startsWith('ch/')),['ch/a','ch/c'],'hidden and Live entries are not chat models');
  assert.deepEqual(ids.filter(i=>i.startsWith('al/')).sort(),['al/one','al/x','al/y']);
  assert.equal(models.find(m=>m.id==='ch/c').format,'responses');
  const only=createRouter({chatgpt,settings:(()=>{const d=store(temp(t));d.save({id:'ch',preset:'ollama',label:'Ch',baseURL:'http://127.0.0.1:11434/v1',auth:'none',modelMode:'chosen',models:{a:{}}});return d;})(),fetch});
  calls=0;await only.models();await only.warm();
  assert.equal(calls,0);
  assert.equal(only.statuses().find(x=>x.id==='ch').chosen,true);
});

test('addByURL: joins an Azure server through both hosts, makes a new server otherwise, and sends nothing',async t=>{
  const dir=temp(t),s=store(dir);
  s.save({id:'az',preset:'azure',label:'Az',resource:'r1',defaultFormat:'chat'});
  const first=s.addByURL({url:'https://r1.openai.azure.com/openai/deployments/dep1/chat/completions?api-version=2024-10-21',key:'azure-key-12345'});
  assert.deepEqual(first.added,{id:'az',name:'dep1'});
  const second=s.addByURL({url:'https://r1.services.ai.azure.com/anthropic/v1/messages',name:'claude-x',serverId:'az'});
  assert.deepEqual(second.added,{id:'az',name:'claude-x'});
  assert.deepEqual(s.get('az').models,{dep1:{added:true},'claude-x':{added:true,format:'anthropic'}});
  assert.equal(s.getKey('az'),'azure-key-12345');
  assert.equal(s.list().length,1);
  assert.throws(()=>s.addByURL({url:'https://r1.openai.azure.com/openai/v1/chat/completions',name:'a b'}),/model name/);
  assert.throws(()=>s.addByURL({url:'https://r1.openai.azure.com/openai/v1/chat/completions'}),/model name/,'a plain path needs a name');
  assert.throws(()=>s.addByURL({url:'https://r1.openai.azure.com/openai/v1/chat/completions',name:'z',serverId:'other'}),/changed/);
  // A new Azure resource, a new fixed-preset server, and a free address that must be confirmed.
  const az2=s.addByURL({url:'https://r2.openai.azure.com/openai/v1/responses',name:'d2',key:'azure-key-67890'});
  assert.equal(az2.added.id,'r2-openai-azure-com');
  assert.deepEqual([s.get(az2.added.id).preset,s.get(az2.added.id).resource,s.get(az2.added.id).defaultFormat,s.get(az2.added.id).modelMode,s.get(az2.added.id).auth],['azure','r2','responses','chosen','key']);
  const oa=s.addByURL({url:'https://api.openai.com/v1/chat/completions',name:'gpt-4o'});
  assert.deepEqual([s.get(oa.added.id).preset,s.get(oa.added.id).auth,s.get(oa.added.id).remote,s.hasKey(oa.added.id)],['openai','key',true,false]);
  assert.throws(()=>s.addByURL({url:'https://gw.example.com/v1/chat/completions',name:'m'}),/another computer/);
  const gw=s.addByURL({url:'https://gw.example.com/v1/chat/completions',name:'m',remote:true,key:'gateway-key-1234'});
  assert.deepEqual([s.get(gw.added.id).preset,s.get(gw.added.id).baseURL,s.get(gw.added.id).remote,s.get(gw.added.id).auth],['other','https://gw.example.com/v1',true,'key']);
  const local=s.addByURL({url:'http://127.0.0.1:11434/v1/chat/completions',name:'llama'});
  assert.deepEqual([s.get(local.added.id).auth,s.get(local.added.id).remote],['none',false]);
  // The same address again joins the server and keeps one entry.
  s.addByURL({url:'http://127.0.0.1:11434/v1/chat/completions',name:'llama',serverId:local.added.id});
  assert.deepEqual(Object.keys(s.get(local.added.id).models),['llama']);
  assert.throws(()=>s.addByURL({url:'http://127.0.0.1:11434/v1/chat/completions',name:'q',key:'gateway-key-1234'}),/without a key/);
  assert.equal(JSON.stringify(first).includes('azure-key'),false,'no key in a reply');
});

test('limits: 16 servers, 300 entries per server, 500 in total, also through addByURL',t=>{
  const s=store(temp(t));
  for(let i=0;i<16;i++)s.addByURL({url:'http://127.0.0.1:'+(2000+i)+'/v1/chat/completions',name:'m'});
  assert.equal(s.list().length,16);
  assert.throws(()=>s.addByURL({url:'http://127.0.0.1:3000/v1/chat/completions',name:'m'}),/At most 16/);
  const names=n=>Object.fromEntries(Array.from({length:n},(_,i)=>['n'+i,{added:true}]));
  const one=s.get(s.list()[0].id);
  s.save({...one,models:names(300)});
  assert.throws(()=>s.addByURL({url:'http://127.0.0.1:2000/v1/chat/completions',name:'extra'}),/Too many/);
  s.save({...s.list()[1],models:names(150)});
  assert.throws(()=>s.save({...s.list()[2],models:names(101)}),/Too many/);
});

test('ui.js: the checklist and the URL form exist, use textContent only, and call the three requests',()=>{
  const ui=readFileSync(new URL('../ui/ui.js',import.meta.url),'utf8'),html=readFileSync(new URL('../ui/index.html',import.meta.url),'utf8');
  const block=ui.slice(ui.indexOf('// Model servers (#17)'),ui.indexOf('function renderSessions()'));
  assert.doesNotMatch(block,/innerHTML|insertAdjacentHTML/);
  for(const call of ["'listServerModels'","'parseModelURL'","'addModelByURL'"])assert.ok(block.includes(call),call);
  for(const id of ['modelChecklist','urlForm','modelsDialog','addByURL'])assert.ok(html.includes('id="'+id+'"'),id);
  const main=readFileSync(new URL('../app/main.mjs',import.meta.url),'utf8');
  for(const name of ['listServerModels','parseModelURL','addModelByURL'])assert.ok(main.includes("case '"+name+"'"),name);
});
