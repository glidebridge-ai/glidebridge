import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {createProvider} from '../app/provider.mjs';

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-warm-test-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const refused=()=>Object.assign(Error('Web search is not available for this model.'),{code:'web_search_unavailable'});
const tick=()=>new Promise(r=>setImmediate(r));

test('provider.warm lists models at most once per 60 s, never throws and uses no model request',async()=>{
  let listed=0,fail=false;
  const client={listModels:async()=>{listed++;if(fail)throw Error('offline');return [];},streamResponse:async()=>{throw Error('no tokens');}};
  const provider=createProvider({storageDir:'unused',safeStorage:{},shell:{},chatgpt:()=>client});
  assert.equal(await provider.warm(1000),true);
  assert.equal(await provider.warm(1000+59999),false);
  assert.equal(listed,1);
  fail=true;
  assert.equal(await provider.warm(1000+60000),false,'an error is swallowed');
  assert.equal(listed,2);
  assert.equal(await provider.warm(1000+60001),false,'a failed warm-up also counts for the 60 s window');
  assert.equal(listed,2);
});

test('the assistant warms the connection when hands-free starts and when speech starts, only when connected',async t=>{
  let warms=0,status;
  const fake=demoAdapter();
  // start() stays pending until the microphone is turned off, like the real voice path.
  const voice={start:({onReady,onStatus,signal})=>new Promise(res=>{status=onStatus;onReady('en');signal.addEventListener('abort',()=>res({status:'stopped'}));}),
    record:({onReady,onStatus,signal})=>new Promise(res=>{status=onStatus;onReady(Date.now()+300000);signal.addEventListener('abort',()=>res({pcm:Buffer.alloc(0)}));})};
  const a=new Assistant({root:temp(t),emit:()=>{},windows:fake.windows,voice:{...voice,transcribeRecording:async()=>''},provider:{...fake.provider,warm:async()=>{warms++;throw Error('ignored');}}});
  a.microphone('dictate');await tick();
  status({status:'audio',level:60});await tick();
  assert.equal(warms,0,'not connected: no warm-up');
  a.microphone('off');
  await a.connect();
  a.microphone('handsfree');await tick();
  assert.equal(warms,1,'hands-free start');
  status({status:'speech'});await tick();
  assert.equal(warms,2,'user starts speaking');
  status({status:'recognized'});await tick();
  assert.equal(warms,2);
});

test('a refused web search is retried once without search and remembered for this chat and model',async t=>{
  const seen=[];
  const fake=demoAdapter();
  const models=async()=>{const list=await fake.provider.models();return [...list,{...list[0],id:'demo-search-2',label:'Demo Search 2'}];};
  const provider={models,async run({model,webSearch}){
    seen.push({model,webSearch});
    if(webSearch&&model==='demo-vision')throw refused();
    return {text:'Answer from '+model+'.'};
  }};
  const make=id=>new Assistant({root:temp(t),sessionId:id,emit:()=>{},windows:fake.windows,provider:{...fake.provider,...provider}});
  const a=make('chat-search');
  await a.connect();
  a.send('First.');await a.pending;
  assert.deepEqual(seen,[{model:'demo-vision',webSearch:true},{model:'demo-vision',webSearch:false}]);
  assert.equal(a.messages.at(-1).text,'Answer from demo-vision.');
  seen.length=0;
  a.send('Second.');await a.pending;
  assert.deepEqual(seen,[{model:'demo-vision',webSearch:false}],'the failed request is not repeated');
  seen.length=0;
  a.setModel('demo-search-2');
  a.send('Third.');await a.pending;
  assert.deepEqual(seen,[{model:'demo-search-2',webSearch:true}],'another model still tries search');
  assert.equal(a.messages.at(-1).text,'Answer from demo-search-2.');
  // A different chat has its own memory.
  const b=make('chat-other');
  await b.connect();seen.length=0;
  b.send('Hello.');await b.pending;
  assert.deepEqual(seen.map(s=>s.webSearch),[true,false]);
});
