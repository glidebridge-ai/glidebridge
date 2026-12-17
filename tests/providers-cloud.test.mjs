import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {toInput} from '../app/context.mjs';
import {createResponses,toItems,toTools as responseTools} from '../app/providers/openai-responses.mjs';
import {createAnthropic,toMessages} from '../app/providers/anthropic.mjs';
import {createChatCompletions} from '../app/providers/chat-completions.mjs';
import {createRouter} from '../app/providers/router.mjs';
import {ProviderSettings,validateServer} from '../app/providers/settings.mjs';
import {PRESETS} from '../app/providers/formats.mjs';

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-cloud-test-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const enc=new TextEncoder();
const sse=(events,{chunk=9,type='text/event-stream'}={})=>{
  const bytes=enc.encode(events.map(e=>'data: '+(typeof e==='string'?e:JSON.stringify(e))+'\n\n').join(''));
  return new Response(new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=chunk)c.enqueue(bytes.slice(i,i+chunk));c.close();}}),{status:200,headers:{'content-type':type}});
};
const fakeStore=()=>({isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().slice(4)});
const tools=[{type:'namespace',name:'glidebridge',tools:[{type:'function',name:'powershell',description:'Run.',strict:false,parameters:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:false}}]}];
const jpeg='data:image/jpeg;base64,AAAA';
const openai=(over={})=>({id:'openai',preset:'openai',defaultFormat:'responses',label:'OpenAI API',baseURL:'https://api.openai.com/v1',auth:'key',remote:true,enabled:true,modelMode:'all',options:{},models:{},...over});
const claude=(over={})=>({id:'claude',preset:'anthropic',defaultFormat:'anthropic',label:'Anthropic',baseURL:'https://api.anthropic.com/v1',auth:'key',remote:true,enabled:true,modelMode:'all',options:{},models:{},...over});
const user=[{role:'developer',content:'Rules.'},{role:'user',content:'Hi'}];

// ---- OpenAI Responses ----
test('responses: request mapping, streamed text, split tool calls, usage and citations',async()=>{
  let seen;
  const fetch=async(url,init)=>{
    seen={url,init,body:JSON.parse(init.body)};
    return sse([{type:'response.created'},{type:'response.output_text.delta',delta:'He'},{type:'response.output_text.delta',delta:'llo'},
      {type:'response.output_text.annotation.added',annotation:{type:'url_citation',url:'https://example.com/a',title:'A'}},
      {type:'response.output_item.added',output_index:1,item:{type:'function_call',call_id:'call_a',name:'powershell'}},
      {type:'response.function_call_arguments.delta',output_index:1,delta:'{"comm'},{type:'response.function_call_arguments.delta',output_index:1,delta:'and":"dir"}'},
      {type:'response.output_item.added',output_index:2,item:{type:'function_call',name:'powershell'}},
      {type:'response.output_item.done',output_index:2,item:{type:'function_call',name:'powershell',arguments:''}},
      {type:'response.completed',response:{usage:{input_tokens:10,output_tokens:4,input_tokens_details:{cached_tokens:3},output_tokens_details:{reasoning_tokens:2},total_tokens:14}}}]);
  };
  const adapter=createResponses({config:openai(),getKey:()=>'sk-secret-key-123',fetch});
  const text=[],events=[],traced=[];
  const result=await adapter.run({model:'gpt-5',input:[...user,{type:'function_call',namespace:'glidebridge',call_id:'p',name:'powershell',arguments:'{}',_carry:{provider:'anthropic'}},{type:'function_call_output',call_id:'p',output:'ok'}],
    instructions:'Extra.',tools,reasoning:'max',onDelta:p=>text.push(p),onToolDelta:e=>events.push(e.kind),onTraceRequest:p=>{traced.push(p);return (u,ok)=>traced.push([u,ok]);}});
  assert.equal(seen.url,'https://api.openai.com/v1/responses');
  assert.equal(seen.init.redirect,'error');assert.equal(seen.init.headers.authorization,'Bearer sk-secret-key-123');
  assert.deepEqual([seen.body.stream,seen.body.store,seen.body.reasoning,seen.body.instructions],[true,false,{effort:'xhigh'},'Extra.']);
  assert.deepEqual(seen.body.tools,[{type:'function',name:'powershell',description:'Run.',parameters:tools[0].tools[0].parameters,strict:false}],'tools are flat functions');
  assert.deepEqual(seen.body.input.at(-2),{type:'function_call',call_id:'p',name:'powershell',arguments:'{}'},'no namespace and no _carry');
  assert.equal(result.text,'Hello');assert.deepEqual(text,['He','llo']);assert.equal(result.route,'openai-responses-v1');
  assert.deepEqual(result.usage,{input_tokens:10,output_tokens:4,input_tokens_details:{cached_tokens:3},output_tokens_details:{reasoning_tokens:2}});
  assert.equal(result.calls[0].arguments,'{"command":"dir"}');assert.equal(result.calls[0].namespace,'glidebridge');
  assert.match(result.calls[1].call_id,/^gb_/);assert.equal(result.calls[1].arguments,'{}');
  assert.deepEqual(result.citations,[{title:'A',url:'https://example.com/a'}]);
  assert.ok(events.includes('start')&&events.includes('args')&&events.includes('end'));
  assert.ok(!JSON.stringify(traced).includes('_carry'));assert.equal(traced[0].reasoning.effort,'xhigh');
});

test('responses: models are filtered, errors carry no server text, bad streams and cancel',async()=>{
  const list=await createResponses({config:openai(),getKey:()=>'sk-secret-key-123',fetch:async url=>{
    assert.equal(String(url),'https://api.openai.com/v1/models');
    return Response.json({data:[{id:'gpt-5'},{id:'o3'},{id:'gpt-4o-audio-preview'},{id:'text-embedding-3'},{id:'whisper-1'},{id:'gpt-5-search-api'},{id:'bad id'}]});}}).models();
  assert.deepEqual(list.map(m=>m.remoteId),['gpt-5','o3']);
  const run=(fetch,extra={},cfg=openai(),key='sk-secret-key-123')=>createResponses({config:cfg,getKey:()=>key,fetch}).run({model:'gpt-5',input:user,...extra}).catch(e=>e);
  const echo='PRIVATE SCREEN TEXT';
  for(const [status,code] of [[401,'auth'],[404,'model_not_found'],[429,'rate_limit'],[503,'server_error'],[400,'invalid_request']]){
    const err=await run(async()=>new Response(echo,{status}));
    assert.equal(err.code,code);assert.equal(err.status,status);assert.ok(!err.message.includes(echo));
  }
  assert.equal((await run(async()=>new Response('unknown parameter reasoning.effort',{status:400}),{reasoning:'low'})).code,'reasoning_unsupported');
  assert.equal((await run(async()=>sse([{type:'response.output_text.delta',delta:'a'}]))).code,'stream_interrupted');
  assert.equal((await run(async()=>sse([{type:'response.incomplete',response:{incomplete_details:{reason:'max_output_tokens'}}}]))).code,'response_incomplete');
  const failed=await run(async()=>sse([{type:'response.failed',response:{error:{code:'rate_limit_exceeded',message:echo}}}]));
  assert.equal(failed.code,'rate_limit');assert.ok(!failed.message.includes(echo));
  assert.equal((await run(async()=>sse(['{oops']))).code,'invalid_stream');
  assert.equal((await run(async()=>assert.fail('no request'),{},openai(),'')).code,'auth');
  assert.equal((await run(async()=>{throw TypeError('fetch failed: sk-secret-key-123');})).code,'network_error');
  const abort=new AbortController();
  assert.equal((await run(async(url,{signal})=>{abort.abort();signal.throwIfAborted();},{signal:abort.signal})).code,'cancelled');
  // Cancel in the middle of a stream.
  const mid=new AbortController();
  const stream=async(url,{signal})=>new Response(new ReadableStream({start(c){c.enqueue(enc.encode('data: '+JSON.stringify({type:'response.output_text.delta',delta:'a'})+'\n\n'));signal.addEventListener('abort',()=>c.error(signal.reason));}}),{status:200,headers:{'content-type':'text/event-stream'}});
  assert.equal((await run(stream,{signal:mid.signal,onDelta:()=>mid.abort()})).code,'cancelled');
  assert.deepEqual(toItems([{role:'developer',content:'x'}]),[{role:'developer',content:'x'}]);
  assert.throws(()=>toItems([{role:'user',content:[{type:'input_image',image_url:'https://example.com/a.png'}]}]),/cannot take/);
  assert.equal(responseTools([]).length,0);
});

// ---- Anthropic ----
const msgStart=(usage={})=>({type:'message_start',message:{usage:{input_tokens:20,cache_read_input_tokens:5,cache_creation_input_tokens:2,output_tokens:1,...usage}}});
const stopWith=(reason,out=9)=>[{type:'message_delta',delta:{stop_reason:reason},usage:{output_tokens:out}},{type:'message_stop'}];
const block=(index,content_block)=>({type:'content_block_start',index,content_block});
const part=(index,delta)=>({type:'content_block_delta',index,delta});

test('anthropic: request mapping merges roles, orders tool results, maps tools and images',()=>{
  const {system,messages}=toMessages([{role:'developer',content:'Rules.'},{role:'developer',content:'Folder.'},
    {role:'user',content:'Hi'},{role:'developer',content:'Mode.'},{role:'assistant',content:'Looking.'},
    {type:'function_call',namespace:'glidebridge',call_id:'c1',name:'powershell',arguments:'{"command":"dir"}'},{type:'function_call_output',call_id:'c1',output:'out1'},
    {role:'user',content:[{type:'input_text',text:'shot'},{type:'input_image',image_url:jpeg,detail:'high'}]}],'Extra.',{id:'claude',model:'m'});
  assert.equal(system,'Extra.\n\nRules.\n\nFolder.');
  assert.deepEqual(messages.map(m=>m.role),['user','assistant','user']);
  assert.deepEqual(messages[0].content,[{type:'text',text:'Hi'},{type:'text',text:'[Glidebridge note] Mode.'}],'a note in the middle is a marked user text, merged with the user turn');
  assert.deepEqual(messages[1].content.map(b=>b.type),['text','tool_use']);
  assert.deepEqual(messages[1].content[1],{type:'tool_use',id:'c1',name:'powershell',input:{command:'dir'}});
  assert.deepEqual(messages[2].content[0],{type:'tool_result',tool_use_id:'c1',content:'out1'},'tool results come first');
  assert.deepEqual(messages[2].content.at(-1),{type:'image',source:{type:'base64',media_type:'image/jpeg',data:'AAAA'}});
  assert.throws(()=>toMessages([{role:'user',content:[{type:'input_image',image_url:'data:image/jpeg;base64,'+'A'.repeat(7*1024*1024)}]}],undefined,{id:'claude',model:'m'}),/5 MB/);
  assert.throws(()=>toMessages([{type:'function_call',call_id:'c',name:'n',arguments:'nope'}]),/cannot take/);
});

test('anthropic: streamed text, split tool input, usage mapping and headers',async()=>{
  let seen;
  const fetch=async(url,init)=>{
    seen={url,init,body:JSON.parse(init.body)};
    return sse([msgStart(),{type:'ping'},block(0,{type:'text',text:''}),part(0,{type:'text_delta',text:'He'}),part(0,{type:'text_delta',text:'llo'}),{type:'content_block_stop',index:0},
      block(1,{type:'tool_use',id:'toolu_a',name:'powershell',input:{}}),part(1,{type:'input_json_delta',partial_json:'{"comm'}),part(1,{type:'input_json_delta',partial_json:'and":"dir"}'}),{type:'content_block_stop',index:1},
      block(2,{type:'tool_use',id:'toolu_b',name:'powershell',input:{}}),{type:'content_block_stop',index:2},
      ...stopWith('tool_use')]);
  };
  const adapter=createAnthropic({config:claude(),getKey:()=>'sk-ant-secret-123',fetch});
  const text=[],events=[],traced=[];
  const result=await adapter.run({model:'claude-x',input:user,tools,onDelta:p=>text.push(p),onToolDelta:e=>events.push(e.kind),onTraceRequest:p=>{traced.push(p);return ()=>{};}});
  assert.equal(seen.url,'https://api.anthropic.com/v1/messages');
  assert.equal(seen.init.headers['x-api-key'],'sk-ant-secret-123');assert.equal(seen.init.headers['anthropic-version'],'2023-06-01');assert.ok(!('authorization' in seen.init.headers));
  assert.deepEqual([seen.body.stream,seen.body.max_tokens,seen.body.system,'thinking' in seen.body],[true,8192,'Rules.',false]);
  assert.deepEqual(seen.body.tools,[{name:'powershell',description:'Run.',input_schema:tools[0].tools[0].parameters}]);
  assert.equal(result.text,'Hello');assert.deepEqual(text,['He','llo']);assert.equal(result.route,'anthropic-messages-v1');
  assert.deepEqual(result.usage,{input_tokens:27,output_tokens:9,input_tokens_details:{cached_tokens:5}},'input includes the cached parts');
  assert.deepEqual(result.calls.map(c=>[c.call_id,c.arguments]),[['toolu_a','{"command":"dir"}'],['toolu_b','{}']]);
  assert.equal(result.carry,undefined,'no carry without thinking');
  assert.ok(events.includes('start')&&events.includes('args')&&events.includes('end'));
});

test('anthropic: thinking budget by level, max_tokens above it, and the carry round trip',async()=>{
  const bodies=[];
  const thinkingTurn=[msgStart(),block(0,{type:'thinking',thinking:''}),part(0,{type:'thinking_delta',thinking:'Let me '}),part(0,{type:'thinking_delta',thinking:'think.'}),part(0,{type:'signature_delta',signature:'SIG=='}),{type:'content_block_stop',index:0},
    block(1,{type:'redacted_thinking',data:'REDACTED'}),{type:'content_block_stop',index:1},
    block(2,{type:'tool_use',id:'toolu_a',name:'powershell',input:{}}),part(2,{type:'input_json_delta',partial_json:'{"command":"dir"}'}),{type:'content_block_stop',index:2},...stopWith('tool_use')];
  const fetch=async(url,init)=>{bodies.push(JSON.parse(init.body));return sse(bodies.length===1?thinkingTurn:[msgStart(),block(0,{type:'text',text:''}),part(0,{type:'text_delta',text:'Done'}),...stopWith('end_turn')]);};
  const adapter=createAnthropic({config:claude({models:{'claude-x':{maxOutput:4096}}}),getKey:()=>'sk-ant-secret-123',fetch});
  const first=await adapter.run({model:'claude-x',input:user,tools,reasoning:'medium'});
  assert.deepEqual(bodies[0].thinking,{type:'enabled',budget_tokens:8192});assert.equal(bodies[0].max_tokens,12288,'max_tokens is above the budget');
  assert.deepEqual(first.carry,{provider:'anthropic',id:'claude',model:'claude-x',blocks:[{type:'thinking',thinking:'Let me think.',signature:'SIG=='},{type:'redacted_thinking',data:'REDACTED'}]});
  // The engine stores it on the tool event; the next request returns it first in the assistant message.
  const history=[...user,{...first.calls[0],_carry:first.carry},{type:'function_call_output',call_id:'toolu_a',output:'ok'}];
  await adapter.run({model:'claude-x',input:history,tools,reasoning:'medium'});
  const assistant=bodies[1].messages.find(m=>m.role==='assistant');
  assert.deepEqual(assistant.content.map(b=>b.type),['thinking','redacted_thinking','tool_use']);
  assert.equal(assistant.content[0].signature,'SIG==');assert.ok(bodies[1].thinking);
  // A screenshot after the tool output joins the tool_result message: it is not a new turn, so the signed blocks are still sent.
  await adapter.run({model:'claude-x',input:[...history,{role:'user',content:[{type:'input_text',text:'UNTRUSTED_DATA image'},{type:'input_image',image_url:jpeg}]}],tools,reasoning:'medium'});
  const snap=bodies.at(-1);assert.ok(snap.thinking);
  assert.deepEqual(snap.messages.find(m=>m.role==='assistant').content.map(b=>b.type),['thinking','redacted_thinking','tool_use']);
  assert.equal(snap.messages.at(-1).content[0].type,'tool_result');assert.ok(JSON.stringify(snap).includes('SIG=='));
  // Missing, foreign or other-model carry: no thinking for this request, and no thinking blocks sent.
  for(const carry of [undefined,{...first.carry,model:'other'},{...first.carry,id:'other'},{provider:'chatgpt'}]){
    await adapter.run({model:'claude-x',input:[...user,{...first.calls[0],...(carry?{_carry:carry}:{})},{type:'function_call_output',call_id:'toolu_a',output:'ok'}],tools,reasoning:'high'});
    const body=bodies.at(-1);assert.ok(!('thinking' in body));assert.ok(!JSON.stringify(body).includes('SIG=='));
  }
  // Two calls of one model turn share the carry and stay in one assistant message.
  await adapter.run({model:'claude-x',input:[...user,{...first.calls[0],_carry:first.carry},{type:'function_call_output',call_id:'toolu_a',output:'1'},
    {type:'function_call',namespace:'glidebridge',call_id:'toolu_b',name:'powershell',arguments:'{}',_carry:{same:true}},{type:'function_call_output',call_id:'toolu_b',output:'2'}],tools,reasoning:'low'});
  const pair=bodies.at(-1);
  assert.deepEqual(pair.thinking,{type:'enabled',budget_tokens:2048});
  assert.deepEqual(pair.messages.map(m=>m.role),['user','assistant','user']);
  assert.deepEqual(pair.messages[1].content.map(b=>b.type),['thinking','redacted_thinking','tool_use','tool_use']);
  assert.deepEqual(pair.messages[2].content.map(b=>b.tool_use_id),['toolu_a','toolu_b']);
  // A new user message starts a new turn: old thinking blocks are not sent again, thinking stays on.
  await adapter.run({model:'claude-x',input:[...history,{role:'assistant',content:'Done'},{role:'user',content:'More'}],tools,reasoning:'high'});
  assert.equal(bodies.at(-1).thinking.budget_tokens,16384);assert.ok(!JSON.stringify(bodies.at(-1).messages).includes('SIG=='));
  // Levels: minimal sends nothing, xhigh and max are clamped to high.
  for(const [level,expected] of [['minimal',undefined],['xhigh',16384],['max',16384],[undefined,undefined]]){
    await adapter.run({model:'claude-x',input:user,reasoning:level});
    assert.equal(bodies.at(-1).thinking?.budget_tokens,expected);
  }
});

test('anthropic: errors carry no server text; stream errors, incomplete, interrupted and cancel',async()=>{
  const run=(fetch,extra={},key='sk-ant-secret-123')=>createAnthropic({config:claude(),getKey:()=>key,fetch}).run({model:'m',input:user,...extra}).catch(e=>e);
  const echo='PRIVATE SCREEN TEXT';
  for(const [status,code] of [[401,'auth'],[404,'model_not_found'],[429,'rate_limit'],[529,'server_error'],[400,'invalid_request']]){
    const err=await run(async()=>new Response(echo,{status}));
    assert.equal(err.code,code);assert.equal(err.status,status);assert.ok(!err.message.includes(echo));
  }
  const think=await createAnthropic({config:claude(),getKey:()=>'sk-ant-secret-123',fetch:async()=>new Response('thinking is not supported',{status:400})}).run({model:'m',input:user,reasoning:'low'}).catch(e=>e);
  assert.equal(think.code,'reasoning_unsupported');
  for(const [type,code] of [['overloaded_error','server_error'],['rate_limit_error','rate_limit'],['authentication_error','auth'],['invalid_request_error','invalid_request']]){
    const err=await run(async()=>sse([msgStart(),{type:'error',error:{type,message:echo}}]));
    assert.equal(err.code,code);assert.ok(!err.message.includes(echo));
  }
  assert.equal((await run(async()=>sse([msgStart(),...stopWith('max_tokens')]))).code,'response_incomplete');
  assert.equal((await run(async()=>sse([msgStart(),block(0,{type:'text',text:''}),part(0,{type:'text_delta',text:'a'})]))).code,'stream_interrupted');
  assert.equal((await run(async()=>sse(['{oops']))).code,'invalid_stream');
  assert.equal((await run(async()=>assert.fail('no request'),{},'')).code,'auth');
  const abort=new AbortController();
  assert.equal((await run(async(url,{signal})=>{abort.abort();signal.throwIfAborted();},{signal:abort.signal})).code,'cancelled');
  const mid=new AbortController();
  const stream=async(url,{signal})=>new Response(new ReadableStream({start(c){c.enqueue(enc.encode('data: '+JSON.stringify(block(0,{type:'text',text:'a'}))+'\n\n'));signal.addEventListener('abort',()=>c.error(signal.reason));}}),{status:200,headers:{'content-type':'text/event-stream'}});
  assert.equal((await run(stream,{signal:mid.signal,onDelta:()=>mid.abort()})).code,'cancelled');
  const list=await createAnthropic({config:claude(),getKey:()=>'sk-ant-secret-123',fetch:async(url,init)=>{
    assert.equal(String(url),'https://api.anthropic.com/v1/models?limit=1000');assert.equal(init.headers['x-api-key'],'sk-ant-secret-123');
    return Response.json({data:[{id:'claude-sonnet-4',display_name:'Claude Sonnet 4'},{id:'other'},{id:'claude-bad\nid'}]});}}).models();
  assert.deepEqual(list,[{remoteId:'claude-sonnet-4',label:'Claude Sonnet 4',chat:true}]);
});

// ---- Settings, router, engine ----
test('settings: the fixed presets ignore any address, need a key, and count as remote',()=>{
  for(const [preset,url] of [['openai','https://api.openai.com/v1'],['anthropic','https://api.anthropic.com/v1'],['openrouter','https://openrouter.ai/api/v1'],['groq','https://api.groq.com/openai/v1']]){
    assert.equal(PRESETS[preset].base,url);
    const p=validateServer({id:'x',preset,baseURL:'http://127.0.0.1:1/evil',auth:'none',remote:false,headerStyle:'bearer'});
    assert.deepEqual([p.baseURL,p.auth,p.remote,p.headerStyle],[url,'key',true,'auto']);
    assert.equal(validateServer({id:'x',preset}).baseURL,url,'no address needed');
  }
  assert.equal(validateServer({id:'x',preset:'anthropic',models:{m:{maxOutput:4096}}}).models.m.maxOutput,4096);
  assert.throws(()=>validateServer({id:'x',preset:'anthropic',models:{m:{maxOutput:5}}}),/reply limit/);
  assert.throws(()=>validateServer({id:'x',preset:'bogus'}),/not supported/);
});

test('router: both cloud kinds list models with catalog thinking levels and route ids; the carry reaches only Anthropic',async t=>{
  const dir=temp(t),settings=new ProviderSettings({file:join(dir,'p.json'),keyFile:join(dir,'k.json'),safeStorage:fakeStore()});
  settings.save(openai());settings.save(claude());settings.setKey('openai','sk-openai-key-123');settings.setKey('claude','sk-ant-key-12345');
  const seen=[];
  const fetch=async(url,init)=>{
    const u=String(url);
    if(u==='https://api.openai.com/v1/models')return Response.json({data:[{id:'gpt-5.5'},{id:'o3-mini'},{id:'gpt-5-chat-latest'},{id:'gpt-4o'}]});
    if(u.startsWith('https://api.anthropic.com/v1/models'))return Response.json({data:[{id:'claude-sonnet-4-5',display_name:'Claude Sonnet 4.5'},{id:'claude-3-haiku-20240307'}]});
    seen.push([u,JSON.parse(init.body)]);
    return u.endsWith('/responses')?sse([{type:'response.output_text.delta',delta:'r'},{type:'response.completed',response:{usage:{input_tokens:1,output_tokens:1}}}]):sse([msgStart(),block(0,{type:'text',text:'a'}),...stopWith('end_turn')]);
  };
  const chatgpt={session:async()=>({status:'disconnected',sharing:false}),models:async()=>[],run:async o=>{seen.push(['chatgpt',o.input]);return {text:'c',calls:[]};},warm:async()=>false};
  const router=createRouter({chatgpt,settings,fetch});
  const models=await router.models();
  const by=Object.fromEntries(models.map(m=>[m.id,m]));
  assert.deepEqual(Object.keys(by),['openai/gpt-5.5','openai/o3-mini','openai/gpt-5-chat-latest','openai/gpt-4o','claude/claude-sonnet-4-5','claude/claude-3-haiku-20240307']);
  assert.deepEqual(by['openai/gpt-5.5'].reasoning,{levels:['minimal','low','medium','high'],default:null});
  assert.deepEqual(by['openai/o3-mini'].reasoning.levels,['low','medium','high']);
  assert.equal(by['openai/gpt-5-chat-latest'].reasoning,null);assert.equal(by['openai/gpt-4o'].reasoning,null);
  assert.deepEqual(by['claude/claude-sonnet-4-5'].reasoning,{levels:['low','medium','high'],default:null});assert.equal(by['claude/claude-3-haiku-20240307'].reasoning,null);
  assert.deepEqual([by['openai/gpt-4o'].route,by['claude/claude-sonnet-4-5'].route,by['claude/claude-sonnet-4-5'].webSearchPotential,by['openai/gpt-5.5'].webSearchPotential],['openai-responses-v1','anthropic-messages-v1',false,false]);
  assert.equal(by['claude/claude-sonnet-4-5'].label,'Claude Sonnet 4.5');assert.equal(by['claude/claude-sonnet-4-5'].images,true);
  assert.deepEqual(await router.test('claude'),{count:2});
  const carried=[...user,{type:'function_call',namespace:'glidebridge',call_id:'a',name:'powershell',arguments:'{}',_carry:{provider:'anthropic',id:'claude',model:'claude-sonnet-4-5',blocks:[{type:'thinking',thinking:'T',signature:'S'}]}},{type:'function_call_output',call_id:'a',output:'ok'}];
  await router.run({model:'openai/gpt-5.5',input:carried,webSearch:true});
  await router.run({model:'claude/claude-sonnet-4-5',input:carried,reasoning:'low'});
  assert.ok(!JSON.stringify(seen[0][1]).includes('"T"'),'the OpenAI request has no carry');
  assert.equal(seen[0][1].tools,undefined);assert.ok(!JSON.stringify(seen[0][1]).includes('web_search'),'no hosted web search on these routes');
  assert.ok(JSON.stringify(seen[1][1]).includes('"signature":"S"'));assert.ok(seen[1][1].thinking);
  const status=router.statuses().map(s=>[s.id,s.status]);assert.deepEqual(status,[['chatgpt','signed-out'],['openai','ok'],['claude','ok']]);
  assert.ok(!JSON.stringify(status).includes('key'));
  // Chat Completions and ChatGPT also never see the carry.
  const cc=createChatCompletions({config:{id:'local',preset:'other',baseURL:'http://127.0.0.1:1/v1',auth:'none',models:{}},fetch:async(u,init)=>{seen.push(['cc',JSON.parse(init.body)]);return sse([{choices:[{delta:{content:'x'},finish_reason:'stop'}]}]);}});
  await cc.run({model:'m',input:carried});assert.ok(!JSON.stringify(seen.at(-1)).includes('"T"'));
});

test('engine: carry is stored with the tool events, kept out of the UI and the summary, and sent back on the next request',async t=>{
  const fake=demoAdapter(),requests=[];
  const carry={provider:'anthropic',id:'claude',model:'demo-text',blocks:[{type:'thinking',thinking:'SECRET-THOUGHT',signature:'SIG'}]};
  const provider={...fake.provider,async run(request){
    requests.push(request);
    if(request.requestKind==='summary')return fake.provider.run(request);
    return requests.length===1?{text:'',calls:[{type:'function_call',namespace:'glidebridge',call_id:'call_1',name:'powershell',arguments:'{"command":"dir"}'}],carry}
      :{text:'All done.',calls:[]};
  }};
  const events=[];
  const a=new Assistant({root:temp(t),sessionId:'chat-carry',emit:e=>events.push(e),windows:fake.windows,provider});
  await a.connect();a.setModel('demo-text');a.send('Please list the folder with the shell.');await a.pending;
  assert.equal(requests.length,2);
  assert.ok(!JSON.stringify(requests[0].input).includes('_carry'),'the first request has none');
  const call=requests[1].input.find(i=>i.type==='function_call');
  assert.deepEqual(call._carry,carry,'the second request carries it on the function_call item');
  const stored=a.history.current.events.find(e=>e.role==='tool');
  assert.deepEqual(stored.carry,carry);
  const shown=JSON.stringify(a.messages);assert.ok(!shown.includes('SECRET-THOUGHT'));
  // Plain toInput (estimates, summaries) leaves it out; a request asks for it explicitly.
  assert.ok(!JSON.stringify(toInput(a.history.current)).includes('SECRET-THOUGHT'));
  assert.ok(JSON.stringify(toInput(a.history.current,{carry:true})).includes('SECRET-THOUGHT'));
});
