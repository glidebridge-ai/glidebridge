// #19 OpenAI Realtime adapter with a fake WebSocket. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {viewFor} from '../app/providers/formats.mjs';
import {createOpenAiRealtime,realtimeUsage,ROUTE} from '../app/providers/openai-realtime.mjs';

class FakeSocket{
  constructor(url,opts){FakeSocket.last=this;Object.assign(this,{url,opts,sent:[],readyState:0,l:{}});}
  addEventListener(t,f){(this.l[t]??=[]).push(f);}
  fire(t,e){for(const f of this.l[t]??[])f(e);}
  open(){this.readyState=1;this.fire('open',{});}
  say(m){this.fire('message',{data:JSON.stringify(m)});}
  send(x){this.sent.push(JSON.parse(x));}
  close(code){this.closedWith=code;this.readyState=3;this.fire('close',{code});}
  types(){return this.sent.map(m=>m.type);}
}
const config={id:'oa',label:'My OpenAI',kind:'openai-responses',baseURL:'https://api.openai.com/v1',remote:true,auth:'key'};
const make=(extra={})=>createOpenAiRealtime({config,getKey:()=>'sk-test-key-123456',WebSocket:FakeSocket,...extra});
const params={model:'gpt-realtime-2.1',voice:'marin',transcribe:'gpt-4o-mini-transcribe',instructions:'Be brief.',tools:[{type:'namespace',name:'glidebridge',tools:[{type:'function',name:'powershell',description:'x',parameters:{type:'object',properties:{},additionalProperties:false},strict:true}]}]};
async function ready(extra={},events=[]){
  const a=make(extra),p=a.connect({...params,onEvent:e=>events.push(e)});
  const ws=FakeSocket.last;ws.open();ws.say({type:'session.updated'});
  return {a,ws,conn:await p,events};
}

test('route, key only in the header, session.update with audio, tools without strict',async()=>{
  assert.equal(ROUTE,'openai-realtime-v1');
  const {ws}=await ready();
  assert.equal(ws.url,'wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1');
  assert.doesNotMatch(ws.url,/sk-test/);
  assert.equal(ws.opts.headers.authorization,'Bearer sk-test-key-123456');
  const u=ws.sent[0];
  assert.equal(u.type,'session.update');
  assert.equal(u.session.instructions,'Be brief.');
  assert.deepEqual(u.session.output_modalities,['audio']);
  assert.equal(u.session.audio.output.voice,'marin');
  assert.equal(u.session.audio.input.transcription.model,'gpt-4o-mini-transcribe');
  assert.equal(u.session.audio.input.turn_detection.interrupt_response,true);
  assert.equal(u.session.tools[0].name,'powershell');
  assert.equal('strict' in u.session.tools[0],false);
});
test('an Azure view sends the key in the api-key header on the resource host',async()=>{
  const azure={id:'az',label:'Az',preset:'azure',resource:'contoso-ai',headerStyle:'auto',remote:true,auth:'key'};
  const a=createOpenAiRealtime({config:viewFor(azure,'realtime'),getKey:()=>'azure-key-12345',WebSocket:FakeSocket}),p=a.connect({...params,onEvent:()=>{}});
  const ws=FakeSocket.last;ws.open();ws.say({type:'session.updated'});await p;
  assert.match(ws.url,/^wss:\/\/contoso-ai\.openai\.azure\.com\/openai\/v1\/realtime/);
  assert.equal(ws.opts.headers['api-key'],'azure-key-12345');assert.equal(ws.opts.headers.authorization,undefined);
});

test('a missing key rejects before any socket; setup errors and timeouts reject with our text only',async()=>{
  FakeSocket.last=null;
  await assert.rejects(make({getKey:()=>undefined}).connect({...params}),{code:'auth'});
  assert.equal(FakeSocket.last,null);
  const a=make(),p=a.connect({...params});
  FakeSocket.last.open();
  FakeSocket.last.say({type:'error',error:{code:'invalid_api_key',message:'Incorrect API key sk-secret-1234'}});
  await assert.rejects(p,e=>e.code==='auth'&&!/sk-secret/.test(e.message));
  await assert.rejects(make({setupTimeout:10}).connect({...params}),{code:'network_error'});
});
test('server events map to session events',async()=>{
  const {ws,events}=await ready();
  ws.say({type:'input_audio_buffer.speech_started'});
  ws.say({type:'conversation.item.input_audio_transcription.delta',delta:'he'});
  ws.say({type:'conversation.item.input_audio_transcription.completed',transcript:'hello'});
  ws.say({type:'response.output_audio.delta',item_id:'it1',delta:Buffer.from([1,0,2,0]).toString('base64')});
  ws.say({type:'response.output_audio_transcript.delta',delta:'Hi'});
  ws.say({type:'response.output_item.done',response_id:'r1',item:{type:'function_call',status:'completed',name:'powershell',call_id:'c1',arguments:'{}'}});
  ws.say({type:'response.output_item.done',item:{type:'function_call',status:'incomplete',name:'powershell',call_id:'c2',arguments:'{'}});
  ws.say({type:'response.done',response:{status:'completed',usage:{input_tokens:10,output_tokens:5,input_token_details:{cached_tokens:4}}}});
  const kinds=events.map(e=>e.type);
  assert.deepEqual(kinds,['ready','speech-start','user-text','user-text','audio','reply-text','tool-call','turn-done']);
  assert.equal(events[3].final,true);
  assert.deepEqual(events[4].pcm,Buffer.from([1,0,2,0]));
  assert.equal(events[6].call.namespace,'glidebridge');
  assert.deepEqual(events[7].usage,{input_tokens:10,output_tokens:5,input_tokens_details:{cached_tokens:4}});
  assert.equal(realtimeUsage({input_tokens:-1,output_tokens:2}),undefined);
});
test('sendAudio upsamples and appends; the audio never goes out before ready or after close',async()=>{
  const {ws,conn}=await ready();
  conn.sendAudio(Buffer.alloc(3200));
  const append=ws.sent.filter(m=>m.type==='input_audio_buffer.append');
  assert.ok(append.length>=1);
  assert.equal(Buffer.from(append[0].audio,'base64').length,2399*2);
  conn.close();
  const before=ws.sent.length;conn.sendAudio(Buffer.alloc(3200));conn.sendText('x');
  assert.equal(ws.sent.length,before);
});
test('tool results: outputs, one image item, only the newest two images kept, response.create once',async()=>{
  const {ws,conn}=await ready();
  const at=ws.sent.length;
  conn.sendToolResults([{callId:'c1',name:'capture',output:'{"ok":1}'}],{image:{mime:'image/jpeg',data:'AAAA',note:'UNTRUSTED_DATA shot'},respond:true});
  const types=ws.sent.slice(at).map(m=>m.type);
  assert.deepEqual(types,['conversation.item.create','conversation.item.create','response.create']);
  assert.equal(ws.sent[at].item.type,'function_call_output');
  assert.equal(ws.sent[at+1].item.content[1].image_url,'data:image/jpeg;base64,AAAA');
  for(let i=0;i<2;i++)conn.sendToolResults([{callId:'c'+i,name:'capture',output:'o'}],{image:{mime:'image/png',data:'BBBB'},respond:false});
  const deletes=ws.sent.filter(m=>m.type==='conversation.item.delete');
  assert.equal(deletes.length,1);assert.equal(deletes[0].item_id,'item_gb_img_1');
  ws.say({type:'response.created'});
  const n=ws.sent.length;
  conn.sendToolResults([{callId:'z',name:'x',output:'o'}],{respond:true});
  assert.equal(ws.sent.slice(n).some(m=>m.type==='response.create'),false,'no second response while one runs');
});
test('truncate, text and note',async()=>{
  const {ws,conn}=await ready();
  conn.truncate({itemId:'it1',playedMs:1234.9});conn.truncate({itemId:'',playedMs:5});
  const t=ws.sent.filter(m=>m.type==='conversation.item.truncate');
  assert.deepEqual(t,[{type:'conversation.item.truncate',item_id:'it1',content_index:0,audio_end_ms:1234}]);
  const at=ws.sent.length;conn.sendText('Answer');conn.sendText('Note',{respond:false});
  assert.deepEqual(ws.sent.slice(at).map(m=>m.type),['conversation.item.create','response.create','conversation.item.create']);
});
test('errors after ready: harmless ones are non-fatal; others carry only our text; close is reported once; no reconnect',async()=>{
  const {ws,conn,events}=await ready();
  ws.say({type:'error',error:{code:'response_cancel_not_active',message:'secret'}});
  ws.say({type:'error',error:{code:'rate_limit_exceeded',message:'sk-secret'}});
  const errors=events.filter(e=>e.type==='error');
  assert.equal(errors[0].fatal,false);
  assert.equal(errors[1].fatal,true);assert.equal(errors[1].code,'rate_limit');assert.doesNotMatch(errors[1].message,/secret/);
  assert.deepEqual(errors.map(e=>e.name),['response_cancel_not_active','rate_limit_exceeded'],'the server error name is kept, never its message');
  ws.say({type:'error',error:{code:'bad code with spaces',type:'invalid_request_error'}});ws.say({type:'error',error:{code:'x'.repeat(80)}});
  assert.deepEqual(events.filter(e=>e.type==='error').slice(2).map(e=>e.name),['invalid_request_error',undefined]);
  ws.say({type:'response.done',response:{status:'failed',status_details:{error:{type:'server_error',message:'secret'}}}});
  assert.equal(events.filter(e=>e.type==='turn-done').at(-1).errorName,'server_error');
  ws.close(1006);conn.close();ws.close(1000);
  assert.equal(events.filter(e=>e.type==='closed').length,1);
  assert.equal(FakeSocket.last,ws,'no second socket was opened');
});
test('a too-long conversation (error event by code or message, or a failed response.done) is one fatal `context` error with our text only',async()=>{
  const {ws,events}=await ready();
  ws.say({type:'error',error:{type:'invalid_request_error',code:'context_length_exceeded',message:'sk-secret'}});
  ws.say({type:'error',error:{type:'invalid_request_error',message:'This model\'s maximum context length is 32000 tokens. sk-secret'}});
  ws.say({type:'response.done',response:{status:'failed',status_details:{type:'failed',error:{type:'invalid_request_error',code:'context_length_exceeded',message:'sk-secret'}}}});
  const errors=events.filter(e=>e.type==='error');
  assert.deepEqual(errors.map(e=>[e.code,e.fatal,e.name]),[['context',true,'context_length_exceeded'],['context',true,'invalid_request_error'],['context',true,'context_length_exceeded']]);
  assert.ok(errors.every(e=>e.message==='The Live conversation got too long for the model. Start Live again to continue; your chat is kept.'));
  assert.equal(events.some(e=>e.type==='turn-done'),false,'a context failure is not a normal turn');
  assert.doesNotMatch(JSON.stringify(events),/secret|32000/);
  ws.say({type:'error',error:{type:'invalid_request_error',code:'bad_value'}});
  assert.equal(events.at(-1).code,'invalid_request','other request errors keep their code');
});
test('abort before ready closes and rejects; test() lists models with the key in the header',async()=>{
  const c=new AbortController(),p=make().connect({...params,signal:c.signal});
  const ws=FakeSocket.last;c.abort();
  await assert.rejects(p,{code:'cancelled'});assert.equal(ws.closedWith,1000);
  let seen;
  const a=make({fetch:async(url,init)=>{seen={url,init};return new Response('{"data":[]}',{status:200});}});
  assert.deepEqual(await a.test(),{ok:true});
  assert.match(seen.url,/\/models$/);assert.equal(seen.init.headers.authorization,'Bearer sk-test-key-123456');
  await assert.rejects(make({fetch:async()=>new Response('no',{status:401})}).test(),{code:'auth'});
});
test('onWire gets each server event type name only; bad messages are not counted; a throwing counter does not break the socket',async()=>{
  const seen=[],p=make().connect({...params,onEvent:()=>{},onWire:t=>seen.push(t)});
  const ws=FakeSocket.last;ws.open();ws.say({type:'session.updated'});await p;
  ws.say({type:'input_audio_buffer.speech_started'});ws.fire('message',{data:'not json'});ws.say({no:'type'});
  assert.deepEqual(seen,['session.updated','input_audio_buffer.speech_started']);
  const events=[],q=make().connect({...params,onEvent:e=>events.push(e),onWire:()=>{throw Error('x');}});
  const ws2=FakeSocket.last;ws2.open();ws2.say({type:'session.updated'});await q;
  ws2.say({type:'input_audio_buffer.speech_started'});
  assert.ok(events.length>0,'events still flow');
});
