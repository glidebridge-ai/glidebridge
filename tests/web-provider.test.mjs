import assert from 'node:assert/strict';
import test from 'node:test';
import {describe} from '../app/provider.mjs';
import {streamResponse} from '../vendor/siwc/responses.js';
const model='gpt-6.3-astra';
const signal=new AbortController().signal;
const cite={type:'url_citation',url:'https://example.org/source',title:'Source',start_index:0,end_index:6};
function sse(events){
  return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')+'data: [DONE]\n\n',
    {headers:{'content-type':'text/event-stream'}});
}

test('web search potential is limited to the documented candidate models',()=>{
  for(const slug of [model,'gpt-6.2-sol','gpt-6.2-sol-2026-12-15'])
    assert.equal(describe({slug}).webSearchPotential,true);
  for(const slug of ['gpt-6.1-terra','unknown'])
    assert.equal(describe({slug}).webSearchPotential,false);
});

test('web search uses exact documented tool on authenticated route and sanitizes completed annotations',async t=>{
  let payload, sent=0;
  const output=[{type:'web_search_call'},{type:'message',role:'assistant',content:[
    {type:'output_text',text:'Answer',annotations:[cite,cite,{...cite,url:'javascript:alert(1)'},
       {...cite,url:'https://u:p@example.org/'},{...cite,end_index:20}]},
    {type:'output_text',text:' more',annotations:[{...cite,start_index:1,end_index:5,title:'Mo\u202ere'}]}
  ]}];
  t.mock.method(globalThis,'fetch',async (url, init)=>{
    sent++;
    assert.equal(String(url),'https://api.openai.com/v1/responses');
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer fake-test-token');
    payload=JSON.parse(init.body);
    return sse([{type:'response.output_text.delta',delta:'Answer'},{type:'response.output_text.delta',delta:' more'},
      {type:'response.completed',response:{output}}]);
  });
  const args={model,input:'Look up facts'};
  await assert.rejects(streamResponse('fake-test-token',{...args,model:'gpt-6.1-terra',webSearch:true},signal),{code:'web_search_unavailable'});
  assert.equal(sent,0);
  const result=await streamResponse('fake-test-token',{...args,webSearch:true},signal);
  assert.equal(payload.store,false);
  assert.deepEqual(payload.tools,[{type:'web_search'}]);
  assert.deepEqual(result.citations,[{url:'https://example.org/source',title:'Source',start:0,end:6},
    {url:'https://example.org/source',title:'More',start:7,end:11}]);
  const ordinary=await streamResponse('fake-test-token',args,signal);
  assert.equal(payload.tools,undefined);
  assert.equal(ordinary.citations,undefined);
});

test('web search rejected by account/model surfaces an availability error without fallback',async t=>{
  let sent=0;
  t.mock.method(globalThis,'fetch',async ()=>{
    sent++;
    return new Response(JSON.stringify({error:{code:'subscription_sharing_unsupported_capability',message:'private text'}}),
      {status:403,headers:{'content-type':'application/json'}});
  });
  await assert.rejects(streamResponse('fake-test-token',{model,input:'Find something',webSearch:true},signal),
    e=>e.code==='web_search_unavailable'&&!e.message.includes('private text'));
  assert.equal(sent,1);
});

test('context-limit rejection is not mistaken for a web search permission refusal',async t=>{
  let sent=0;
  t.mock.method(globalThis,'fetch',async ()=>{
    sent++;
    return new Response(JSON.stringify({error:{code:'context_length_exceeded',param:'input',message:'untrusted contents'}}),
      {status:400,headers:{'content-type':'application/json'}});
  });
  await assert.rejects(streamResponse('fake-test-token',{model,input:'Public query',webSearch:true},signal),
    e=>e.code==='web_search_context_limit'&&!e.message.includes('untrusted contents'));
  assert.equal(sent,1);
});
