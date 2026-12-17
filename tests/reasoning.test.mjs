import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {describe} from '../app/provider.mjs';
import {levelFor} from '../app/reasoning.mjs';
import {compactIfNeeded} from '../app/context.mjs';
import {History} from '../app/history.mjs';
import {listModels} from '../vendor/siwc/models.js';
import {streamResponse} from '../vendor/siwc/responses.js';

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-reasoning-test-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const signal=new AbortController().signal;
const refused=()=>Object.assign(Error('Thinking level refused.'),{code:'reasoning_unsupported'});
const json=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const sse=events=>new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});

test('the model listing keeps only allowed thinking levels and drops ultra and persistent',async t=>{
  const entry=(slug,levels,def)=>({slug,display_name:slug,visibility:'list',context_window:100000,input_modalities:['text'],
    supported_reasoning_levels:levels.map(effort=>({effort,description:'x'})),default_reasoning_level:def,supports_reasoning_summaries:true});
  t.mock.method(globalThis,'fetch',async()=>json({models:[
    entry('a',['low','medium','high','xhigh','max','ultra','persistent'],'medium'),
    entry('b',['ultra','persistent'],'persistent'),
    {slug:'c',display_name:'c',visibility:'list'}]}));
  const [a,b,c]=await listModels('fake-token',signal);
  assert.deepEqual(a.supportedReasoningLevels,['low','medium','high','xhigh','max']);
  assert.equal(a.defaultReasoningLevel,'medium');
  assert.equal(b.supportedReasoningLevels,undefined);
  assert.equal(b.defaultReasoningLevel,undefined);
  assert.equal(c.supportedReasoningLevels,undefined);
});

test('describe() takes thinking levels from the listing, then the catalog, else null (Auto)',()=>{
  const listed=describe({slug:'gpt-5.4',displayName:'x',supportedReasoningLevels:['low','high'],defaultReasoningLevel:'low'});
  assert.deepEqual(listed.reasoning,{levels:['low','high'],default:'low'},'the listing wins over the catalog');
  assert.deepEqual(describe({slug:'gpt-5.4',displayName:'x'}).reasoning,{levels:['minimal','low','medium','high'],default:'medium'},'the catalog fills in');
  assert.equal(describe({slug:'gpt-5.4-2026-01-02',displayName:'x'}).reasoning.default,'medium','a dated slug uses the catalog entry');
  assert.equal(describe({slug:'gpt-4o',displayName:'x'}).reasoning,null);
  assert.equal(describe({slug:'unknown-model',displayName:'x'}).reasoning,null);
  assert.deepEqual(describe({slug:'unknown-model',displayName:'x',supportedReasoningLevels:['medium','ultra','bogus']}).reasoning,{levels:['medium'],default:null},'only allowed levels; a default that is not offered is null');
  assert.equal(describe({slug:'gpt-4o',displayName:'x',supportedReasoningLevels:['ultra']}).reasoning,null);
});

test('the payload has reasoning only for an allowed level and a refused level maps to reasoning_unsupported',async t=>{
  let payload;
  t.mock.method(globalThis,'fetch',async(url,init)=>{payload=JSON.parse(init.body);return sse([{type:'response.output_text.delta',delta:'Hi'},{type:'response.completed',response:{output:[]}}]);});
  const run=reasoning=>streamResponse('fake-token',{model:'gpt-6.3-astra',input:'Hello',reasoning},signal);
  await run('high');assert.deepEqual(payload.reasoning,{effort:'high'});
  await run('xhigh');assert.deepEqual(payload.reasoning,{effort:'xhigh'});
  for(const bad of [undefined,'auto','ultra','persistent','','HIGH',{effort:'high'},7]){await run(bad);assert.equal('reasoning' in payload,false,'not sent for '+JSON.stringify(bad));}
  t.mock.method(globalThis,'fetch',async()=>json({error:{code:'invalid_value',message:'private text',param:'reasoning.effort'}},400));
  await assert.rejects(run('high'),e=>e.code==='reasoning_unsupported'&&!e.message.includes('private text'));
  await assert.rejects(run(undefined),e=>e.code!=='reasoning_unsupported','nothing was sent, so nothing is mapped');
  t.mock.method(globalThis,'fetch',async()=>json({error:{code:'invalid_value',message:'x',param:'tools'}},400));
  await assert.rejects(run('high'),e=>e.code!=='reasoning_unsupported','another parameter is not mapped');
});

test('a refused thinking level is retried exactly once without it and the model is remembered',async t=>{
  const seen=[];
  const fake=demoAdapter();
  const provider={async run({model,reasoning}){seen.push({model,reasoning});if(reasoning)throw refused();return {text:'Answer.'};}};
  const a=new Assistant({root:temp(t),sessionId:'r1',emit:()=>{},windows:fake.windows,provider:{...fake.provider,...provider}});
  await a.connect();
  a.setReasoning('demo-vision','high');
  a.send('First.');await a.pending;
  assert.deepEqual(seen,[{model:'demo-vision',reasoning:'high'},{model:'demo-vision',reasoning:undefined}]);
  assert.equal(a.messages.at(-1).text,'Answer.');
  assert.ok(a.reasoningRefused.has('demo-vision'));
  seen.length=0;
  a.send('Second.');await a.pending;
  assert.deepEqual(seen,[{model:'demo-vision',reasoning:undefined}],'the refused request is not repeated');
});

test('a refused thinking level is not retried once text has streamed',async t=>{
  let calls=0;
  const fake=demoAdapter();
  const provider={async run({onDelta,reasoning}){calls++;if(reasoning){onDelta('partial');throw refused();}return {text:'No.'};}};
  const a=new Assistant({root:temp(t),sessionId:'r2',emit:()=>{},windows:fake.windows,provider:{...fake.provider,...provider}});
  await a.connect();
  a.setReasoning('demo-vision','low');
  a.send('Hello.');await a.pending;
  assert.equal(calls,1);
  assert.equal(a.reasoningRefused.size,0);
});

test('the chat sends the chosen level and Auto sends nothing',async t=>{
  const seen=[];
  const fake=demoAdapter();
  const a=new Assistant({root:temp(t),sessionId:'r3',emit:()=>{},windows:fake.windows,provider:{...fake.provider,async run({reasoning}){seen.push(reasoning);return {text:'Ok.'};}}});
  await a.connect();
  a.send('Auto.');await a.pending;
  a.setReasoning('demo-vision','medium');
  a.send('Chosen.');await a.pending;
  a.setReasoning('demo-vision','auto');
  a.send('Auto again.');await a.pending;
  assert.deepEqual(seen,[undefined,'medium',undefined]);
});

test('setReasoning checks the model and level, and the choice is persisted and parsed with an allowlist',async t=>{
  const root=temp(t);
  const fake=demoAdapter();
  const make=()=>new Assistant({root,sessionId:'r4',emit:()=>{},windows:fake.windows,provider:fake.provider});
  const a=make();
  await a.connect();
  assert.throws(()=>a.setReasoning('demo-vision','ultra'),/offers/);
  assert.throws(()=>a.setReasoning('demo-text','low'),/no thinking levels/);
  assert.throws(()=>a.setReasoning('nope','low'),/no thinking levels/);
  a.setReasoning('demo-vision','high');
  assert.deepEqual(JSON.parse(readFileSync(a.settingsPath,'utf8')).reasoning,{'demo-vision':'high'});
  const b=make();
  assert.deepEqual(b.state.reasoning,{'demo-vision':'high'});
  a.setReasoning('demo-vision','auto');
  assert.equal('reasoning' in JSON.parse(readFileSync(a.settingsPath,'utf8')),false,'Auto is not stored');
  writeFileSync(a.settingsPath,JSON.stringify({reasoning:{x:'ultra',y:'auto',z:'low',w:5}}));
  assert.deepEqual(make().state.reasoning,{z:'low'});
  writeFileSync(a.settingsPath,JSON.stringify({reasoning:['low']}));
  assert.deepEqual(make().state.reasoning,{});
});

test('hands-free, workers and summaries use low when the model offers it, else Auto',async t=>{
  const model=levels=>({id:'m',reasoning:levels?{levels,default:null}:null});
  assert.equal(levelFor(model(['minimal','low','high']),'low'),'low');
  assert.equal(levelFor(model(['medium','high']),'low'),undefined);
  assert.equal(levelFor(model(null),'low'),undefined);
  assert.equal(levelFor(model(['minimal','medium']),'summary'),'minimal');
  assert.equal(levelFor(model(['low','minimal']),'summary'),'low');
  assert.equal(levelFor(model(['medium']),'summary'),undefined);
  assert.equal(levelFor(model(['low','high']),'chat','high'),'high');
  assert.equal(levelFor(model(['low']),'chat','high'),undefined,'a stored level the model no longer offers is ignored');
  const a=new Assistant({root:temp(t),emit:()=>{},windows:demoAdapter().windows,provider:demoAdapter().provider});
  a.state.reasoning={m:'high'};
  assert.equal(a.thinking(model(['low','high']),'low'),'low');
  assert.equal(a.thinking(model(['low','high']),'chat'),'high');
  a.reasoningRefused.add('m');
  assert.equal(a.thinking(model(['low','high']),'low'),undefined,'a refused model gets nothing');
  // Compaction passes the summary level to the provider.
  const seen=[];
  const history=new History(join(temp(t),'history'));
  history.append({id:'1',role:'user',text:'a'},{id:'2',role:'assistant',text:'b'},{id:'3',role:'user',text:'c'});
  await compactIfNeeded({history,provider:{run:async o=>{seen.push(o);return {text:'Summary.'};}},model:{id:'m',context:32768},reasoning:'low',threshold:4000,signal,report:()=>{},messageId:'x',force:true});
  assert.equal(seen.length,1);assert.equal(seen[0].reasoning,'low');
  assert.equal(seen[0].requestKind,'summary');
});
