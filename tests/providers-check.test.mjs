import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRouter} from '../app/providers/router.mjs';
import {createChatCompletions} from '../app/providers/chat-completions.mjs';
import {createResponses} from '../app/providers/openai-responses.mjs';
import {createAnthropic} from '../app/providers/anthropic.mjs';
import {createOpenAiRealtime} from '../app/providers/openai-realtime.mjs';
import {ProviderSettings} from '../app/providers/settings.mjs';
import {checkCode,probe,liveCheck,ProviderError} from '../app/providers/common.mjs';

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-check-test-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const fakeStore=()=>({isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().slice(4)});
const store=dir=>new ProviderSettings({file:join(dir,'providers.json'),keyFile:join(dir,'keys.json'),safeStorage:fakeStore()});
const chatgpt={session:async()=>({status:'disconnected',sharing:false}),models:async()=>[],run:async()=>({text:'',calls:[]}),warm:async()=>false};
// A fetch that records every request and answers from a function.
const recorder=answer=>{const calls=[];const fetch=async(url,init)=>{const body=init?.body?JSON.parse(init.body):undefined;calls.push({url:String(url),headers:Object.fromEntries(Object.entries(init?.headers??{}).map(([k,v])=>[k.toLowerCase(),v])),body,method:init?.method});return answer(String(url),body);};return {calls,fetch};};
const ok=()=>Response.json({ok:true});

test('chat check: one short non-streamed request with one unused tool; the limit name follows the entry or server',async()=>{
  const {calls,fetch}=recorder(ok);
  const base={id:'s',label:'S',baseURL:'http://127.0.0.1:1/v1',auth:'key',options:{}};
  const make=(over={})=>createChatCompletions({config:{...base,...over},getKey:()=>'key-12345678',fetch,headerStyle:'bearer'});
  assert.deepEqual(await make().check({model:'m'}),{code:'works',status:200});
  const [first]=calls;
  assert.equal(first.url,'http://127.0.0.1:1/v1/chat/completions');assert.equal(first.method,'POST');
  assert.equal(first.headers.authorization,'Bearer key-12345678');
  assert.deepEqual([first.body.model,first.body.stream,first.body.max_tokens,first.body.tool_choice,first.body.tools.length,first.body.tools[0].function.name],['m',false,16,'auto',1,'glidebridge_check']);
  assert.deepEqual(first.body.messages,[{role:'user',content:'Reply with OK.'}]);
  await make({models:{m:{tools:false,maxOutputParam:'max_completion_tokens'}}}).check({model:'m'});
  assert.equal(calls[1].body.max_completion_tokens,16);assert.equal('max_tokens' in calls[1].body,false);assert.equal('tools' in calls[1].body,false);assert.equal('tool_choice' in calls[1].body,false);
  await make({options:{maxTokensParam:'max_completion_tokens'}}).check({model:'m'});
  assert.equal(calls[2].body.max_completion_tokens,16);
});

test('responses and anthropic check: their own paths, limits and key headers',async()=>{
  const {calls,fetch}=recorder(ok);
  await createResponses({config:{id:'o',label:'O',baseURL:'https://api.openai.com/v1',remote:true,auth:'key',headerStyle:'bearer'},getKey:()=>'sk-test-key-123',fetch}).check({model:'gpt-x'});
  const r=calls[0];
  assert.equal(r.url,'https://api.openai.com/v1/responses');
  assert.deepEqual([r.body.input,r.body.max_output_tokens,r.body.store,'stream' in r.body,r.body.tools[0].name],['Reply with OK.',16,false,false,'glidebridge_check']);
  await createAnthropic({config:{id:'a',label:'A',baseURL:'https://api.anthropic.com/v1',remote:true,auth:'key'},getKey:()=>'sk-ant-key-123',fetch}).check({model:'claude-x'});
  const a=calls[1];
  assert.equal(a.url,'https://api.anthropic.com/v1/messages');
  assert.deepEqual([a.body.max_tokens,'stream' in a.body,a.body.tools[0].name,a.body.tools[0].input_schema.type],[16,false,'glidebridge_check','object']);
  assert.equal(a.headers['x-api-key'],'sk-ant-key-123');assert.ok(a.headers['anthropic-version']);
  await createAnthropic({config:{id:'a',label:'A',baseURL:'https://api.anthropic.com/v1',remote:true,auth:'key',models:{c:{tools:false}}},getKey:()=>'sk-ant-key-123',fetch}).check({model:'c'});
  assert.equal('tools' in calls[2].body,false);
});

test('result codes: the table, and the server text is never in the result',async()=>{
  const table=[[200,'','works'],[204,'','works'],[401,'','auth'],[403,'','auth'],[429,'','rate-limit'],[400,'tools are not allowed','no-tools'],[422,'bad function schema','no-tools'],
    [404,'','not-deployed'],[400,'{"code":"DeploymentNotFound"}','not-deployed'],[400,'model_not_found','not-deployed'],[400,'The chatCompletion operation does not work with the specified model','wrong-format'],
    [400,'This is unsupported','wrong-format'],[405,'','wrong-format'],[400,'something else','error'],[500,'','error'],[418,'','error']];
  for(const [status,body,code] of table)assert.equal(checkCode(status,body),code,status+' '+body);
  const secret='SECRET-ECHO-OF-THE-PROMPT';
  const result=await probe({fetch:async()=>new Response('tool '+secret,{status:400}),url:'http://127.0.0.1:1/x',headers:{},body:{}});
  assert.deepEqual(result,{code:'no-tools',status:400});assert.doesNotMatch(JSON.stringify(result),/SECRET/);
  assert.deepEqual(await probe({fetch:async()=>{throw Error('boom '+secret);},url:'http://127.0.0.1:1/x',headers:{},body:{}}),{code:'error'});
  // The answer is read up to 64 KB only.
  let pulled=0;
  const big=new Response(new ReadableStream({pull(c){pulled+=40000;c.enqueue(new Uint8Array(40000));if(pulled>400000)c.close();}}),{status:400});
  await probe({fetch:async()=>big,url:'http://127.0.0.1:1/x',headers:{},body:{}});
  assert.ok(pulled<=200000,'stopped reading early: '+pulled);
  // A hung server ends with `error` at the deadline; a cancel is an error of its own.
  const hang=(url,init)=>new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(Error('aborted'))));
  assert.deepEqual(await probe({fetch:hang,url:'http://127.0.0.1:1/x',headers:{},body:{},timeout:20}),{code:'error'});
  const controller=new AbortController();setTimeout(()=>controller.abort(),10);
  await assert.rejects(probe({fetch:hang,url:'http://127.0.0.1:1/x',headers:{},body:{},signal:controller.signal}),{code:'cancelled'});
});

test('router.check: one at a time, at most 50, results kept in memory, no retry, no format switch',async t=>{
  const dir=temp(t),s=store(dir);
  const models=Object.fromEntries(Array.from({length:60},(_,i)=>['m'+i,{added:true}]));
  s.save({id:'gw',preset:'litellm',label:'GW',baseURL:'http://127.0.0.1:4000/v1',auth:'none',modelMode:'chosen',models:{...models,resp:{format:'responses',added:true}}});
  let running=0,peak=0;
  const {calls,fetch}=recorder(async(url,body)=>{
    running++;peak=Math.max(peak,running);await new Promise(r=>setTimeout(r,1));running--;
    return body.model==='m1'?new Response('DeploymentNotFound',{status:404}):body.model==='m2'?new Response('x',{status:500}):ok();
  });
  const router=createRouter({chatgpt,settings:s,fetch,now:()=>1234});
  const before=readFileSync(join(dir,'providers.json'),'utf8');
  const result=await router.check('gw');
  assert.equal(result.count,50);assert.equal(result.truncated,true);assert.equal(peak,1,'one request at a time');
  assert.equal(calls.length,50,'no retry');
  assert.deepEqual(result.results.slice(0,4).map(r=>[r.remoteId,r.code,r.status]),[['m0','works',200],['m1','not-deployed',404],['m2','error',500],['m3','works',200]]);
  assert.deepEqual(router.checkResults()['gw/m1'],{code:'not-deployed',status:404,at:1234});
  assert.equal(readFileSync(join(dir,'providers.json'),'utf8'),before,'nothing is written');
  // An entry with its own format uses that format's request, and a listed name works too.
  s.setKey('gw','sk-test-key-1234');const second=await router.check('gw',['resp']);
  assert.match(calls.at(-1).url,/\/responses$/);assert.equal(second.results[0].code,'works');
  await assert.rejects(router.check('gw',['bad name']),/not valid/);
  await assert.rejects(router.check('missing'),/does not exist/);
});

test('router.check: a server with a key needs one; a Live entry goes to the Live check and never to chat',async t=>{
  const s=store(temp(t));
  s.save({id:'oa',preset:'openai',label:'OA',modelMode:'chosen',models:{'gpt-realtime-2.1':{format:'realtime',added:true}}});
  const router0=createRouter({chatgpt,settings:s,fetch:async()=>ok()});
  await assert.rejects(router0.check('oa'),/key/);
  s.setKey('oa','sk-test-key-1234');
  const asked=[];
  const live={check:async(id,model,format)=>{asked.push([id,model,format]);return {code:'works'};}};
  const {calls,fetch}=recorder(ok);
  const router=createRouter({chatgpt,settings:s,fetch,live});
  assert.equal((await router.check('oa')).works,1);
  assert.deepEqual(asked,[['oa','gpt-realtime-2.1','realtime']]);assert.equal(calls.length,0);
  assert.equal((await createRouter({chatgpt,settings:s,fetch}).check('oa')).results[0].code,'error','no Live factory: one honest error');
});

class FakeSocket{
  constructor(url,opts){FakeSocket.last=this;Object.assign(this,{url,opts,sent:[],readyState:0,l:{}});}
  addEventListener(t,f){(this.l[t]??=[]).push(f);}
  fire(t,e){for(const f of this.l[t]??[])f(e);}
  send(x){this.sent.push(JSON.parse(x));}
  close(code){this.closedWith=code;this.readyState=3;this.fire('close',{code});}
}
test('Live check: a session with no tools and no audio opens and closes; failures map to our codes',async()=>{
  const adapter=createOpenAiRealtime({config:{id:'oa',label:'OA',baseURL:'https://api.openai.com/v1',remote:true,auth:'key',headerStyle:'bearer'},getKey:()=>'sk-test-key-1234',WebSocket:FakeSocket});
  const pending=adapter.check({model:'gpt-realtime-2.1'});
  const ws=FakeSocket.last;ws.readyState=1;ws.fire('open',{});
  ws.fire('message',{data:JSON.stringify({type:'session.updated'})});
  assert.deepEqual(await pending,{code:'works'});
  assert.equal(ws.closedWith,1000);
  assert.deepEqual(ws.sent.map(m=>m.type),['session.update'],'no audio is sent');
  assert.deepEqual(ws.sent[0].session.tools,[]);assert.match(ws.url,/model=gpt-realtime-2\.1/);
  assert.equal(ws.opts.headers.authorization,'Bearer sk-test-key-1234');
  const fails=code=>liveCheck(async()=>{throw new ProviderError(code,'x');},{model:'m'});
  assert.deepEqual([await fails('auth'),await fails('rate_limit'),await fails('network_error'),await fails('invalid_request')],[{code:'auth'},{code:'rate-limit'},{code:'error'},{code:'error'}]);
  await assert.rejects(fails('cancelled'),{code:'cancelled'});
});

test('runtime warnings: a 404 or 400 in normal use marks the model; a later success or a good Check clears it',async t=>{
  const s=store(temp(t));
  s.save({id:'gw',preset:'ollama',label:'GW',baseURL:'http://127.0.0.1:11434/v1',auth:'none',modelMode:'chosen',models:{a:{added:true},b:{added:true}}});
  let mode='404';
  const sse=new Response('data: {"choices":[{"delta":{"content":"hi"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{'content-type':'text/event-stream'}});
  const fetch=async(url,init)=>{
    if(init?.body&&JSON.parse(init.body).stream===false)return ok();
    return mode==='404'?new Response('',{status:404}):mode==='400'?new Response('bad',{status:400}):mode==='500'?new Response('',{status:500}):new Response(sse.body,{headers:sse.headers});
  };
  const router=createRouter({chatgpt,settings:s,fetch,now:()=>99});
  await router.models();
  const run=model=>router.run({model,input:[{role:'user',content:'Hi'}]});
  await assert.rejects(run('gw/a'));
  assert.deepEqual(router.warnings(),{'gw/a':'not-found'});
  mode='400';await assert.rejects(run('gw/b'));
  assert.deepEqual(router.warnings(),{'gw/a':'not-found','gw/b':'rejected'});
  mode='500';await assert.rejects(run('gw/a'));
  assert.equal(router.warnings()['gw/a'],'not-found','a server error does not change the mark');
  await router.check('gw',['b']);
  assert.deepEqual(router.warnings(),{'gw/a':'not-found'},'a good Check clears it');
  mode='ok';await run('gw/a');
  assert.deepEqual(router.warnings(),{});
});

test('wiring: the main case is guarded, the diagnostics keep counts only, the UI labels are ours',()=>{
  const main=readFileSync(new URL('../app/main.mjs',import.meta.url),'utf8'),ui=readFileSync(new URL('../ui/ui.js',import.meta.url),'utf8');
  assert.ok(main.includes("case 'checkModels'")&&main.includes("stage:'provider-check'")&&main.includes('providerBusy'));
  for(const text of ['Works','Not found on this server (not deployed?)','This model does not take this API format','Key refused','Busy (rate limit). Try later.','Works without tools only. Turn off tools for this model.','It can cost a few tokens'])assert.ok(ui.includes(text),text);
  assert.doesNotMatch(ui.slice(ui.indexOf('// Model servers (#17)'),ui.indexOf('function renderSessions()')),/innerHTML/);
});
