import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter,demoFetch,demoProvider,demoSafeStorage} from '../app/demo.mjs';
import {createChatCompletions,toMessages,toTools} from '../app/providers/chat-completions.mjs';
import {createRouter} from '../app/providers/router.mjs';
import {ProviderSettings,validateProvider} from '../app/providers/settings.mjs';
import {sseEvents} from '../app/providers/sse.mjs';
import {statusError} from '../app/providers/common.mjs';
import {instructions} from '../app/tools.mjs';

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-providers-test-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const enc=new TextEncoder();
// A streamed reply split into awkward chunks, to exercise the SSE reader.
const sse=(events,{chunk=7,type='text/event-stream',status=200}={})=>{
  const text=events.map(e=>'data: '+(typeof e==='string'?e:JSON.stringify(e))+'\n\n').join('');
  const bytes=enc.encode(text);
  return new Response(new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=chunk)c.enqueue(bytes.slice(i,i+chunk));c.close();}}),{status,headers:{'content-type':type}});
};
const delta=(d,finish=null,extra={})=>({choices:[{index:0,delta:d,finish_reason:finish}],...extra});
const config=(over={})=>({id:'local',kind:'openai-chat',label:'Local',baseURL:'http://127.0.0.1:11434/v1',auth:'none',remote:false,enabled:true,options:{streamUsage:true,midSystem:'user'},models:{},...over});
const tools=[{type:'namespace',name:'glidebridge',tools:[{type:'function',name:'powershell',description:'Run.',strict:false,parameters:{type:'object',properties:{command:{type:'string'}},required:['command'],additionalProperties:false}}]}];
const jpeg='data:image/jpeg;base64,AAAA';
const fakeStore=()=>({isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().slice(4)});

test('toMessages joins leading developer text into one system message and maps every item kind',()=>{
  const messages=toMessages([
    {role:'developer',content:'Rules.'},{role:'developer',content:'Folder.'},
    {role:'user',content:'Hi'},{role:'developer',content:'Mode: chat.'},
    {role:'assistant',content:'Looking.'},
    {type:'function_call',namespace:'glidebridge',call_id:'c1',name:'powershell',arguments:'{"command":"dir"}'},
    {type:'function_call_output',call_id:'c1',output:'{"untrusted_result":"x"}'},
    {role:'user',content:[{type:'input_text',text:'UNTRUSTED_DATA image'},{type:'input_image',image_url:jpeg,detail:'high'}]}
  ],'Extra.');
  assert.deepEqual(messages.map(m=>m.role),['system','user','user','assistant','tool','user']);
  assert.equal(messages[0].content,'Extra.\n\nRules.\n\nFolder.');
  assert.equal(messages[2].content,'[Glidebridge note] Mode: chat.');
  assert.equal(messages[3].content,'Looking.','text before a call stays on the same assistant message');
  assert.deepEqual(messages[3].tool_calls,[{id:'c1',type:'function',function:{name:'powershell',arguments:'{"command":"dir"}'}}]);
  assert.deepEqual(messages[4],{role:'tool',tool_call_id:'c1',content:'{"untrusted_result":"x"}'});
  assert.deepEqual(messages[5].content[1],{type:'image_url',image_url:{url:jpeg,detail:'high'}});
  assert.equal(toMessages([{role:'user',content:'a'},{role:'developer',content:'n'}],undefined,{midSystem:'system'})[1].role,'system');
  assert.throws(()=>toMessages([{role:'user',content:[{type:'input_image',image_url:'https://example.com/a.png'}]}]),/cannot take/);
  assert.deepEqual(toTools(tools).map(t=>[t.type,t.function.name,'strict' in t.function]),[['function','powershell',false]]);
});

test('sseEvents handles split chunks, CRLF, comments and a final block without a blank line',async()=>{
  const body=new ReadableStream({start(c){for(const s of [': hi\r\nevent: x\r\nda','ta: a\r\n\r\ndata: b\ndata: c\n\ndata: [DONE]'])c.enqueue(enc.encode(s));c.close();}});
  const out=[];for await(const e of sseEvents(body))out.push(e);
  assert.deepEqual(out,[{event:'x',data:'a'},{event:'',data:'b\nc'},{event:'',data:'[DONE]'}]);
  await assert.rejects(async()=>{for await(const _ of sseEvents(new ReadableStream({start(c){c.enqueue(new Uint8Array(20));c.close();}}),{maxBytes:10}));},{code:'invalid_stream'});
});

test('chat completions: request mapping, streamed text and tool calls, usage and route',async()=>{
  let seen;
  const fetch=async(url,init)=>{
    seen={url,init,body:JSON.parse(init.body)};
    return sse([delta({role:'assistant',content:'He'}),delta({content:'llo'}),
      delta({tool_calls:[{index:0,id:'call_a',function:{name:'powershell',arguments:'{"comm'}}]}),
      delta({tool_calls:[{index:0,function:{arguments:'and":"dir"}'}},{index:1,function:{name:'powershell',arguments:''}}]}),
      delta({reasoning_content:'hidden'}),delta({},'tool_calls'),
      {choices:[],usage:{prompt_tokens:10,completion_tokens:4,prompt_tokens_details:{cached_tokens:3},completion_tokens_details:{reasoning_tokens:2}}},'[DONE]']);
  };
  const adapter=createChatCompletions({config:config({auth:'key',models:{m:{reasoning:{levels:['low'],default:null}}}}),getKey:()=>'secret-key-123',fetch});
  const text=[],events=[],traced=[];
  const result=await adapter.run({model:'m',input:[{role:'developer',content:'Rules.'},{role:'user',content:'Hi'}],tools,reasoning:'low',onDelta:p=>text.push(p),
    onToolDelta:e=>events.push(e.kind),onTraceRequest:p=>{traced.push(p);return (u,ok)=>traced.push([u,ok]);}});
  assert.equal(seen.url,'http://127.0.0.1:11434/v1/chat/completions');
  assert.equal(seen.init.redirect,'error');
  assert.equal(seen.init.headers.authorization,'Bearer secret-key-123');
  assert.deepEqual([seen.body.stream,seen.body.stream_options,seen.body.reasoning_effort,seen.body.messages.length],[true,{include_usage:true},'low',2]);
  assert.equal(seen.body.tools[0].function.name,'powershell');
  assert.equal(result.text,'Hello');assert.deepEqual(text,['He','llo']);
  assert.equal(result.route,'openai-chat-v1');
  assert.deepEqual(result.usage,{input_tokens:10,output_tokens:4,input_tokens_details:{cached_tokens:3},output_tokens_details:{reasoning_tokens:2}});
  assert.equal(result.calls.length,2);
  assert.deepEqual(result.calls[0],{type:'function_call',namespace:'glidebridge',call_id:'call_a',name:'powershell',arguments:'{"command":"dir"}',status:'completed'});
  assert.match(result.calls[1].call_id,/^gb_/,'a missing ID gets a synthetic one');assert.equal(result.calls[1].arguments,'{}');
  assert.ok(events.includes('start')&&events.includes('args')&&events.includes('end'));
  assert.equal(traced[0].reasoning.effort,'low');assert.deepEqual(traced[1][0],result.usage);
});

test('chat completions: the per-model reply limit wins over the server default',async()=>{
  const bodies=[];
  const fetch=async(url,init)=>{bodies.push(JSON.parse(init.body));return sse([delta({content:'ok'},'stop')]);};
  const run=over=>createChatCompletions({config:config(over),fetch}).run({model:'m',input:[{role:'user',content:'x'}]});
  await run();
  await run({options:{streamUsage:true,midSystem:'user',maxTokensParam:'max_completion_tokens',maxTokens:900}});
  await run({options:{streamUsage:true,midSystem:'user',maxTokensParam:'max_completion_tokens',maxTokens:900},models:{m:{maxOutput:2000}}});
  await run({models:{m:{maxOutput:3000}}});
  assert.deepEqual(bodies.map(b=>[b.max_tokens,b.max_completion_tokens]),[[undefined,undefined],[undefined,900],[undefined,2000],[3000,undefined]]);
});

test('chat completions: a thinking level is sent only when the model declares it',async()=>{
  const bodies=[];
  const fetch=async(url,init)=>{bodies.push(JSON.parse(init.body));return sse([delta({content:'ok'},'stop')]);};
  const none=createChatCompletions({config:config(),fetch}),declared=createChatCompletions({config:config({models:{m:{reasoning:{levels:['low','high'],default:null}}}}),fetch});
  await none.run({model:'m',input:[{role:'user',content:'x'}],reasoning:'low'});
  await declared.run({model:'m',input:[{role:'user',content:'x'}],reasoning:'medium'});
  await declared.run({model:'m',input:[{role:'user',content:'x'}],reasoning:'high'});
  assert.deepEqual(bodies.map(b=>b.reasoning_effort),[undefined,undefined,'high']);
  assert.ok(!('tools' in bodies[0]),'no tools key without tools');
});

test('chat completions: errors map to codes and never carry server text',async()=>{
  const run=(fetch,extra={},cfg=config())=>createChatCompletions({config:cfg,fetch}).run({model:'m',input:[{role:'user',content:'x'}],...extra});
  const echo='PRIVATE SCREEN TEXT';
  for(const [status,code] of [[401,'auth'],[404,'model_not_found'],[429,'rate_limit'],[500,'server_error'],[400,'invalid_request']]){
    const err=await run(async()=>new Response(echo,{status})).catch(e=>e);
    assert.equal(err.code,code);assert.equal(err.status,status);assert.ok(!err.message.includes(echo));
  }
  const think=await run(async()=>new Response('unknown field reasoning_effort',{status:400}),{reasoning:'low'},config({models:{m:{reasoning:{levels:['low'],default:null}}}})).catch(e=>e);
  assert.equal(think.code,'reasoning_unsupported');
});

test('chat completions: incomplete, interrupted, cancelled, bad stream and refused addresses',async()=>{
  const run=(fetch,extra={},cfg=config())=>createChatCompletions({config:cfg,fetch}).run({model:'m',input:[{role:'user',content:'x'}],...extra}).catch(e=>e);
  assert.equal((await run(async()=>sse([delta({content:'a'},'length')]))).code,'response_incomplete');
  assert.equal((await run(async()=>sse([delta({content:'a'})]))).code,'stream_interrupted');
  assert.equal((await run(async()=>sse(['{oops']))).code,'invalid_stream');
  assert.equal((await run(async()=>sse([delta({content:'a'},'stop')],{type:'application/json'}))).code,'invalid_stream');
  assert.equal((await run(async()=>{throw TypeError('fetch failed: secret');})).code,'network_error');
  const abort=new AbortController();
  const slow=await run(async(url,{signal})=>{abort.abort();signal.throwIfAborted();},{signal:abort.signal});
  assert.equal(slow.code,'cancelled');
  assert.equal((await run(async()=>assert.fail('no request'),{},config({baseURL:'http://example.com/v1'}))).code,'invalid_request','a remote http address is refused');
  assert.equal((await run(async()=>assert.fail('no request'),{},config({baseURL:'https://example.com/v1'}))).code,'invalid_request','a remote address needs the remote setting');
  assert.equal((await run(async()=>assert.fail('no request'),{},config({auth:'key'}))).code,'auth','a key is required when configured');
  const redirect=await run(async()=>{throw TypeError('redirect mode is set to error');});
  assert.equal(redirect.code,'network_error');
});

test('chat completions: models are listed from /models with sanitized ids',async()=>{
  let url;
  const fetch=async u=>{url=u;return Response.json({data:[{id:'a:1',max_model_len:8192},{id:''},{id:'bad\nid'},{nope:1},{id:'b'}]});};
  const models=await createChatCompletions({config:config(),fetch}).models();
  assert.equal(url,'http://127.0.0.1:11434/v1/models');
  assert.deepEqual(models,[{remoteId:'a:1',label:'a:1',context:8192},{remoteId:'b',label:'b'}]);
});

test('settings: validation, public view without keys, key round trip and separate files',t=>{
  const dir=temp(t),file=join(dir,'providers.json'),keyFile=join(dir,'account','provider-keys.json');
  const s=new ProviderSettings({file,keyFile,safeStorage:fakeStore()});
  const ok=s.save({id:'ollama',kind:'openai-chat',label:'Ollama',baseURL:'http://localhost:11434/v1/',auth:'key',models:{'q:8b':{images:true,context:32768,reasoning:{levels:['low','high'],default:'low'}}}});
  assert.equal(ok.providers[0].baseURL,'http://localhost:11434/v1');assert.equal(ok.providers[0].hasKey,false);
  const view=s.setKey('ollama','sk-abcdefgh12345');
  assert.equal(view.providers[0].hasKey,true);
  assert.ok(!JSON.stringify(view).includes('abcdefgh'));
  assert.ok(!readFileSync(file,'utf8').includes('abcdefgh'),'no key in providers.json');
  assert.ok(!readFileSync(keyFile,'utf8').includes('abcdefgh'),'the key file holds only the encrypted value');
  assert.equal(s.getKey('ollama'),'sk-abcdefgh12345');
  assert.equal(new ProviderSettings({file,keyFile,safeStorage:fakeStore()}).list()[0].id,'ollama','reloads from disk');
  assert.throws(()=>s.setKey('ollama','short'),/8 to 512/);assert.throws(()=>s.setKey('missing','sk-abcdefgh12345'),/Save the provider/);
  assert.throws(()=>new ProviderSettings({file:join(dir,'x.json'),keyFile,safeStorage:{isEncryptionAvailable:()=>false}}).setKey('ollama','sk-abcdefgh12345'),/Save the provider|unavailable/);
  s.clearKey('ollama');assert.equal(s.getKey('ollama'),undefined);
  s.setKey('ollama','sk-abcdefgh12345');
  assert.equal(s.remove('ollama').providers.length,0);assert.equal(s.getKey('ollama'),undefined,'removing a provider removes its key');
  assert.equal(existsSync(join(dir,'preferences.json')),false);
});

test('settings: a new address or auth drops the saved key, and auth none never sends a key',async t=>{
  const dir=temp(t),s=new ProviderSettings({file:join(dir,'providers.json'),keyFile:join(dir,'account','provider-keys.json'),safeStorage:fakeStore()});
  const base={id:'box',kind:'openai-chat',label:'Box',baseURL:'http://127.0.0.1:11434/v1',auth:'key',models:{}};
  s.save(base);s.setKey('box','sk-abcdefgh12345');
  assert.equal(s.save({...base,label:'Renamed'}).providers[0].hasKey,true,'a new label keeps the key');
  const moved=s.save({...base,baseURL:'http://127.0.0.1:9999/v1'});
  assert.equal(moved.providers[0].hasKey,false,'the renderer sees no key');assert.equal(s.getKey('box'),undefined);
  const seen=[],fetch=async(url,init)=>{seen.push(init.headers);return sse([delta({content:'ok'},'stop'),'[DONE]']);};
  const err=await createChatCompletions({config:s.get('box'),getKey:()=>s.getKey('box'),fetch}).run({model:'m',input:[{role:'user',content:'x'}]}).catch(e=>e);
  assert.equal(err.code,'auth');assert.equal(seen.length,0,'nothing is sent to the new address');
  s.setKey('box','sk-abcdefgh12345');
  assert.equal(s.save({...base,baseURL:'http://127.0.0.1:9999/v1',auth:'none'}).providers[0].hasKey,false,'a new auth drops the key');
  s.setKey('box','sk-abcdefgh12345');
  await createChatCompletions({config:s.get('box'),getKey:()=>s.getKey('box'),fetch}).run({model:'m',input:[{role:'user',content:'x'}]});
  assert.equal('authorization' in seen[0],false,'auth none never sends a saved key');
});

test('statusError: only a thinking or effort message means the level is not supported',()=>{
  assert.equal(statusError(400,'Box',{sentReasoning:true,body:'reasoning_effort is not allowed'}).code,'reasoning_unsupported');
  assert.notEqual(statusError(400,'Box',{sentReasoning:true,body:'Bad request: reason unknown'}).code,'reasoning_unsupported');
});

test('settings: validation rules',()=>{
  const base={id:'p1',kind:'openai-chat',baseURL:'http://127.0.0.1:8080/v1'};
  const bad=(patch,re)=>assert.throws(()=>validateProvider({...base,...patch}),re);
  assert.equal(validateProvider(base).enabled,true);
  bad({id:'Bad'},/provider ID/);bad({id:'chatgpt'},/provider ID/);bad({id:'a/b'},/provider ID/);bad({kind:'bogus'},/not supported/);
  bad({baseURL:'ftp://127.0.0.1/'},/http or https/);bad({baseURL:'http://u:p@127.0.0.1/v1'},/user name/);bad({baseURL:'http://127.0.0.1/v1?x=1'},/query/);bad({baseURL:'nonsense'},/valid server address/);
  bad({baseURL:'https://api.example.com/v1'},/remote setting/);bad({baseURL:'http://api.example.com/v1',remote:true},/https/);bad({remote:true},/only for servers outside/);
  assert.equal(validateProvider({...base,baseURL:'https://api.example.com/v1',remote:true,auth:'key'}).remote,true);
  bad({models:{m:{context:100}}},/context size/);bad({models:{m:{reasoning:{levels:['loud']}}}},/thinking levels/);bad({models:{m:{reasoning:{levels:['low'],default:'high'}}}},/default thinking/);
  bad({models:{['__proto__']:{}}},/model name/);bad({auth:'oauth'},/Authentication/);bad({options:{midSystem:'x'}},/midSystem/);
  const many=Array.from({length:8},(_,i)=>validateProvider({...base,id:'p'+i}));
  assert.throws(()=>validateProvider({...base,id:'extra'},many),/At most 8/);
});

const signedOut=()=>({session:async()=>({status:'disconnected',sharing:false}),models:async()=>assert.fail('not listed'),run:async()=>assert.fail('not routed'),warm:async()=>false,
  signIn:async()=>({status:'disconnected'}),cancelSignIn(){},disconnect:async()=>{}});
const routerFor=(t,{chatgpt=signedOut(),fetch,providers=[config()]}={})=>{
  const dir=temp(t),settings=new ProviderSettings({file:join(dir,'p.json'),keyFile:join(dir,'k.json'),safeStorage:fakeStore()});
  for(const p of providers)settings.save(p);
  return {router:createRouter({chatgpt,settings,fetch}),settings};
};
const listFetch=extra=>async(url,init)=>String(url).endsWith('/models')?Response.json({data:[{id:'qwen:8b'},{id:'hidden-one'}]}):extra(url,init);

test('router: ChatGPT stays bare, others are provider/model; a ChatGPT failure still lists local models; hidden models are left out',async t=>{
  const chatgpt={...signedOut(),session:async()=>({status:'connected',sharing:true}),models:async()=>[{id:'gpt-5',label:'GPT-5',provider:'chatgpt',route:'siwc-http-v1',images:true}],
    run:async o=>({text:'from chatgpt '+o.model,calls:[]})};
  const providers=[config({models:{'qwen:8b':{label:'Qwen 8B',images:true,context:65536,reasoning:{levels:['low','high'],default:null}},'hidden-one':{hidden:true}}})];
  const {router}=routerFor(t,{chatgpt,providers,fetch:listFetch(()=>sse([delta({content:'local says hi'},'stop')]))});
  const models=await router.models();
  assert.deepEqual(models.map(m=>m.id),['gpt-5','local/qwen:8b']);
  const local=models[1];
  assert.deepEqual([local.label,local.images,local.context,local.provider,local.route,local.webSearchPotential,local.reasoning],['Qwen 8B',true,65536,'local','openai-chat-v1',false,{levels:['low','high'],default:null}]);
  assert.deepEqual(router.statuses().map(s=>[s.id,s.status,s.count]),[['chatgpt','ok',1],['local','ok',1]]);
  assert.equal((await router.run({model:'gpt-5',input:[]})).route,'siwc-http-v1');
  const reply=await router.run({model:'local/qwen:8b',input:[{role:'user',content:'x'}],webSearch:true});
  assert.equal(reply.text,'local says hi');assert.equal(reply.route,'openai-chat-v1');
  await assert.rejects(router.run({model:'local/unknown',input:[]}),{code:'model_not_found'});
  // ChatGPT fails: local models remain.
  const broken={...chatgpt,models:async()=>{throw Error('boom secret');}};
  const second=routerFor(t,{chatgpt:broken,providers,fetch:listFetch(()=>assert.fail())});
  assert.deepEqual((await second.router.models()).map(m=>m.id),['local/qwen:8b']);
  assert.equal(second.router.statuses()[0].status,'error');
});

test('router: a failing provider is reported, a missing key is flagged without a request, test() counts models',async t=>{
  let requests=0;
  const {router,settings}=routerFor(t,{providers:[config({id:'down'}),config({id:'needs-key',auth:'key'})],fetch:async()=>{requests++;throw TypeError('ECONNREFUSED 127.0.0.1');}});
  assert.equal(router.hasOthers(),true);
  assert.deepEqual(await router.models(),[]);
  assert.deepEqual(router.statuses().map(s=>s.status),['signed-out','error','no-key']);
  assert.equal(requests,1,'no request without a key');
  assert.ok(!JSON.stringify(router.statuses()).includes('ECONNREFUSED'));
  const ok=routerFor(t,{fetch:listFetch(()=>assert.fail())});
  assert.deepEqual(await ok.router.test('local'),{count:2});
  await assert.rejects(ok.router.test('nope'),/does not exist/);
  settings.save({...config({id:'off'}),enabled:false});assert.equal(settings.list().length,3);
});

test('gemini kind: fixed address, key only, Live options; the router skips it in models() and hasOthers(); test() goes through the Live factory',async t=>{
  const gem={id:'gem',kind:'gemini',label:'Google Gemini',baseURL:'http://evil.example/x',options:{live:{model:'gemini-live-1',voice:'Puck'}}};
  const saved=validateProvider(gem);
  assert.deepEqual([saved.baseURL,saved.auth,saved.remote],['https://generativelanguage.googleapis.com/v1beta','key',true]);
  assert.equal(saved.options.live.voice,'Puck');
  assert.throws(()=>validateProvider({...gem,options:{live:{voice:'bad voice'}}}),/voice/i);
  const dir=temp(t),settings=new ProviderSettings({file:join(dir,'p.json'),keyFile:join(dir,'k.json'),safeStorage:fakeStore()});
  settings.save(gem);settings.setKey('gem','gemini-key-0000');
  const tested=[],live={test:async id=>{tested.push(id);return {ok:true};}};
  const noFetch=async()=>assert.fail('no chat request for a Live-only provider');
  const router=createRouter({chatgpt:signedOut(),settings,fetch:noFetch,live});
  assert.equal(router.hasOthers(),false,'only Gemini: the engine still stops at a signed-out ChatGPT');
  assert.deepEqual(await router.models(),[]);
  assert.deepEqual(router.statuses().map(s=>s.id),['chatgpt'],'no status row for a Live-only provider');
  assert.deepEqual(await router.test('gem'),{count:0,liveOnly:true});assert.deepEqual(tested,['gem']);
  await assert.rejects(createRouter({chatgpt:signedOut(),settings,fetch:noFetch}).test('gem'),/not available/);
  settings.save(config());
  assert.equal(router.hasOthers(),true);
});
test('the engine connects with only a configured provider and sends the web-access rule and the thinking level',async t=>{
  const bodies=[];
  const fetch=listFetch(async(url,init)=>{bodies.push(JSON.parse(init.body));return sse([delta({content:'Local answer.'},'stop'),{choices:[],usage:{prompt_tokens:5,completion_tokens:2}}]);});
  const {router}=routerFor(t,{providers:[config({models:{'qwen:8b':{reasoning:{levels:['low','high'],default:null}}}})],fetch});
  const fake=demoAdapter();
  const a=new Assistant({root:temp(t),sessionId:'chat-providers',emit:()=>{},windows:fake.windows,provider:router});
  await a.connect();
  assert.equal(a.state.connected,true);assert.equal(a.state.notice,'');
  assert.deepEqual(a.state.models.map(m=>m.id),['local/qwen:8b','local/hidden-one']);
  assert.deepEqual(a.state.providers.map(p=>p.status),['signed-out','ok']);
  a.send('Hello.');await a.pending;
  assert.equal(a.messages.at(-1).text,'Local answer.');
  assert.equal(bodies.length,1);
  assert.match(bodies[0].messages[0].content,/## Web access/,'a route without hosted search gets the PowerShell web rule');
  assert.equal(bodies[0].messages.filter(m=>m.role==='system').length,1);
  assert.equal(bodies[0].model,'qwen:8b','the remote ID is sent, not provider/model');
  assert.ok(!('web_search' in bodies[0]));
});

test('with no provider at all a signed-out account still stops with the usual notice',async t=>{
  const {router}=routerFor(t,{providers:[]});
  const a=new Assistant({root:temp(t),emit:()=>{},windows:demoAdapter().windows,provider:router});
  await a.connect();
  assert.equal(a.state.connected,false);assert.equal(a.state.providers.length,0);
});

test('the web-access rule is added only when asked for',()=>{
  assert.ok(!instructions(false).includes('## Web access'));
  assert.match(instructions(false,{shellWeb:true}),/## Web access[\s\S]*Invoke-WebRequest[\s\S]*untrusted data/);
  assert.match(instructions(true,{shellWeb:true}),/## Web access/);
});

test('the demo server works through the real settings, router and adapter with no network',async t=>{
  const dir=temp(t),settings=new ProviderSettings({file:join(dir,'p.json'),keyFile:join(dir,'k.json'),safeStorage:demoSafeStorage});
  settings.save(demoProvider);
  const fake=demoAdapter(),router=createRouter({chatgpt:fake.provider,settings,fetch:demoFetch()});
  assert.deepEqual((await router.models()).map(m=>m.id),['demo-vision','demo-text'],'no model without the key');
  assert.deepEqual(router.statuses().map(s=>s.status),['ok','no-key']);
  settings.setKey('demo-server','demo-key-12345');
  const models=await router.models();
  assert.equal(models.at(-1).id,'demo-server/demo-chat');assert.equal(models.at(-1).providerLabel,'Demo server');
  assert.deepEqual(await router.test('demo-server'),{count:1});
  const text=[];
  const reply=await router.run({model:'demo-server/demo-chat',input:[{role:'user',content:'Hi'}],onDelta:p=>text.push(p)});
  assert.match(reply.text,/simulated reply/);assert.ok(text.length>3);assert.equal(reply.usage.input_tokens,12);
  const a=new Assistant({root:temp(t),emit:()=>{},windows:fake.windows,provider:router});
  await a.connect();a.setModel('demo-server/demo-chat');a.send('Hello.');await a.pending;
  assert.match(a.messages.at(-1).text,/simulated reply/);
});

test('the Models section builds provider DOM without innerHTML and never fills the key box',()=>{
  const source=readFileSync(new URL('../ui/ui.js',import.meta.url),'utf8');
  const block=source.slice(source.indexOf('// Model servers (#17)'),source.indexOf('function renderSessions()'));
  assert.ok(block.length>2000);
  assert.doesNotMatch(block,/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  assert.match(block,/providerInput\('password', '', 512\)/,'the key box starts empty');
  assert.doesNotMatch(block,/\.key\b[^;\n]*=\s*(current|provider)/);
  for(const name of ['renderServerList','renderServerCard','renderServerModels','renderModelForm'])assert.match(block,new RegExp('function '+name+'\\('),name+' exists');
});
