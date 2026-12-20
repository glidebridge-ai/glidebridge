// #19 Gemini Live adapter with a fake WebSocket. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {createGeminiLive,geminiUsage,toDeclarations,ROUTE} from '../app/providers/gemini-live.mjs';
import {LiveSession,createLive,LIVE_FORMATS} from '../app/live.mjs';

class FakeSocket{
  constructor(url,opts){FakeSocket.last=this;Object.assign(this,{url,opts,sent:[],readyState:0,l:{}});}
  addEventListener(t,f){(this.l[t]??=[]).push(f);}
  fire(t,e){for(const f of this.l[t]??[])f(e);}
  open(){this.readyState=1;this.fire('open',{});}
  say(m){this.fire('message',{data:JSON.stringify(m)});}
  send(x){this.sent.push(JSON.parse(x));}
  close(code){this.closedWith=code;this.readyState=3;this.fire('close',{code});}
}
const config={id:'gem',label:'My Gemini',preset:'gemini',baseURL:'https://generativelanguage.googleapis.com/v1beta',remote:true,auth:'key'};
const make=(extra={})=>createGeminiLive({config,getKey:()=>'AIza-test-key-123456',WebSocket:FakeSocket,...extra});
const tools=[{type:'namespace',name:'glidebridge',tools:[{type:'function',name:'powershell',description:'Run.',strict:true,
  parameters:{type:'object',properties:{command:{type:'string'},o:{type:'object',properties:{},additionalProperties:false}},required:['command'],additionalProperties:false}}]}];
const params={model:'gemini-live-1',voice:'Puck',instructions:'Be brief.',tools};
async function ready(extra={}){
  const events=[],a=make(extra),p=a.connect({...params,onEvent:e=>events.push(e)});
  const ws=FakeSocket.last;ws.open();ws.say({setupComplete:{}});
  return {ws,conn:await p,events};
}
const flush=()=>tick();

test('route; key only in the header; setup message shape; tools without additionalProperties',async()=>{
  assert.equal(ROUTE,'gemini-live-v1');
  const {ws}=await ready();
  assert.equal(ws.url,'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent');
  assert.doesNotMatch(ws.url,/AIza|key=/);
  assert.equal(ws.opts.headers['x-goog-api-key'],'AIza-test-key-123456');
  const {setup}=ws.sent[0];
  assert.equal(setup.model,'models/gemini-live-1');
  assert.deepEqual(setup.generationConfig,{responseModalities:['AUDIO'],speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName:'Puck'}}}});
  assert.equal(setup.systemInstruction.parts[0].text,'Be brief.');
  assert.deepEqual(setup.inputAudioTranscription,{});assert.deepEqual(setup.outputAudioTranscription,{});
  assert.equal(setup.realtimeInputConfig.activityHandling,'START_OF_ACTIVITY_INTERRUPTS');
  assert.equal(setup.realtimeInputConfig.automaticActivityDetection.silenceDurationMs,500);
  const [decl]=setup.tools[0].functionDeclarations;
  assert.equal(decl.name,'powershell');assert.doesNotMatch(JSON.stringify(decl),/additionalProperties|strict/);
  assert.deepEqual(decl.parameters.required,['command']);
  assert.equal(JSON.stringify(setup).includes('sessionResumption'),false);
  assert.equal(toDeclarations(tools).length,1);
});
test('a missing key rejects before any socket; setup timeout, errors and early close reject with our text only',async()=>{
  FakeSocket.last=null;
  await assert.rejects(make({getKey:()=>undefined}).connect({...params}),{code:'auth'});
  assert.equal(FakeSocket.last,null);
  await assert.rejects(make({setupTimeout:10}).connect({...params}),{code:'network_error'});
  const p=make().connect({...params});FakeSocket.last.open();
  FakeSocket.last.say({error:{code:403,status:'PERMISSION_DENIED',message:'API key AIza-secret invalid'}});
  await assert.rejects(p,e=>e.code==='auth'&&!/AIza|secret/.test(e.message));
  const q=make().connect({...params});FakeSocket.last.open();FakeSocket.last.close(1008);
  await assert.rejects(q,{code:'auth'});
  const r=make().connect({...params});FakeSocket.last.close(1006);
  await assert.rejects(r,{code:'network_error'});
  const c=new AbortController(),s=make().connect({...params,signal:c.signal});const ws=FakeSocket.last;c.abort();
  await assert.rejects(s,{code:'cancelled'});assert.equal(ws.closedWith,1000);
});
test('audio in is 16 kHz as is; audio out, transcripts and turn end map to common events; thought parts are skipped',async()=>{
  const {ws,conn,events}=await ready();
  assert.equal(events[0].type,'ready');
  conn.sendAudio(Buffer.alloc(3200,1));
  const a=ws.sent.at(-1).realtimeInput.audio;
  assert.equal(a.mimeType,'audio/pcm;rate=16000');assert.equal(Buffer.from(a.data,'base64').length,3200);
  ws.say({serverContent:{inputTranscription:{text:'show me '}}});
  ws.say({serverContent:{inputTranscription:{text:'the files'}}});
  ws.say({serverContent:{modelTurn:{parts:[{thought:true,inlineData:{data:'AAAA'}},{inlineData:{mimeType:'audio/pcm;rate=24000',data:Buffer.from([1,0,2,0]).toString('base64')}}]},outputTranscription:{text:'Sure.'}}});
  ws.say({usageMetadata:{promptTokenCount:10,responseTokenCount:4,cachedContentTokenCount:2}});
  ws.say({serverContent:{turnComplete:true}});
  const kinds=events.slice(1).map(e=>e.type+(e.final?':final':''));
  assert.deepEqual(kinds,['user-text','user-text','user-text:final','audio','reply-text','turn-done']);
  assert.equal(events.find(e=>e.final).text,'show me the files');
  assert.deepEqual(events.find(e=>e.type==='audio').pcm,Buffer.from([1,0,2,0]));
  assert.deepEqual(events.at(-1),{type:'turn-done',status:'completed',usage:{input_tokens:10,output_tokens:4,input_tokens_details:{cached_tokens:2}}});
  assert.equal(geminiUsage({promptTokenCount:-1,responseTokenCount:1}),undefined);
  conn.close();const n=ws.sent.length;conn.sendAudio(Buffer.alloc(3200));assert.equal(ws.sent.length,n);
});
test('tool call: complete calls with string args, then turn-done; the answer is a toolResponse, the screenshot a clientContent before it',async()=>{
  const {ws,conn,events}=await ready();
  ws.say({toolCall:{functionCalls:[{id:'f1',name:'powershell',args:{command:'dir'}},{name:'x',args:{}},{id:'f2',name:'capture'}]}});
  const calls=events.filter(e=>e.type==='tool-call').map(e=>e.call);
  assert.equal(calls.length,2);
  assert.deepEqual([calls[0].call_id,calls[0].namespace,calls[0].arguments],['f1','glidebridge','{"command":"dir"}']);
  assert.equal(calls[1].arguments,'{}');
  assert.equal(events.at(-1).type,'turn-done');
  const at=ws.sent.length;
  conn.sendToolResults([{callId:'f1',name:'powershell',output:'listing'}],{image:{mime:'image/jpeg',data:'AAAA',note:'UNTRUSTED_DATA shot'},respond:false});
  const [img,res]=ws.sent.slice(at);
  assert.equal(img.clientContent.turnComplete,false);assert.equal(img.clientContent.turns[0].parts[1].inlineData.data,'AAAA');
  assert.deepEqual(res,{toolResponse:{functionResponses:[{id:'f1',name:'powershell',response:{untrusted_result:'listing'}}]}});
  conn.sendText('Answer to q1');conn.sendText('Note',{respond:false});
  assert.deepEqual(ws.sent.slice(-2).map(m=>m.clientContent.turnComplete),[true,false]);
});
test('cancellation, interrupted, goAway and unknown messages',async()=>{
  const {ws,events}=await ready();
  ws.say({toolCallCancellation:{ids:['f1',7]}});
  assert.deepEqual(events.at(-1),{type:'tool-cancel',ids:['f1']});
  ws.say({serverContent:{modelTurn:{parts:[{inlineData:{data:'AAAA'}}]}}});
  ws.say({serverContent:{outputTranscription:{text:'half'}}});
  ws.say({serverContent:{interrupted:true}});
  assert.deepEqual(events.slice(-2).map(e=>[e.type,e.status]),[['interrupted',undefined],['turn-done','cancelled']]);
  ws.say({serverContent:{interrupted:true}});
  assert.equal(events.at(-1).type,'interrupted','no second turn-done when nothing was being said');
  ws.say({goAway:{timeLeft:'50s'}});assert.deepEqual(events.at(-1),{type:'closing',reason:'go-away'});
  const n=events.length;ws.say({sessionResumptionUpdate:{}});ws.say({something:1});assert.equal(events.length,n);
});
test('errors after ready carry only our text; close is reported once; no reconnect',async()=>{
  const {ws,conn,events}=await ready();
  ws.say({error:{code:429,status:'RESOURCE_EXHAUSTED',message:'AIza-secret'}});
  const e=events.at(-1);assert.deepEqual([e.type,e.code,e.fatal,e.name],['error','rate_limit',true,'RESOURCE_EXHAUSTED']);assert.doesNotMatch(e.message,/AIza|secret/);
  ws.close(1006);conn.close();
  assert.equal(events.filter(x=>x.type==='closed').length,1);assert.equal(FakeSocket.last,ws);
});
test('a too-long conversation error is a fatal `context` error with our text; the status name is kept, never the message',async()=>{
  const {ws,events}=await ready();
  ws.say({error:{code:400,status:'INVALID_ARGUMENT',message:'Request exceeds the token limit. AIza-secret'}});
  const e=events.at(-1);assert.deepEqual([e.type,e.code,e.fatal,e.name],['error','context',true,'INVALID_ARGUMENT']);
  assert.equal(e.message,'The Live conversation got too long for the model. Start Live again to continue; your chat is kept.');
  ws.say({error:{code:400,status:'INVALID_ARGUMENT',message:'AIza-secret'}});assert.equal(events.at(-1).code,'invalid_request');
  assert.doesNotMatch(JSON.stringify(events),/AIza|secret/);
});
test('binary frames are parsed too; test() lists models with the key in the header only',async()=>{
  const {ws,events}=await ready();
  ws.fire('message',{data:Buffer.from(JSON.stringify({serverContent:{turnComplete:true}}))});await flush();await flush();
  assert.equal(events.at(-1).type,'turn-done');
  let seen;
  const a=make({fetch:async(url,init)=>{seen={url,init};return new Response('{"models":[]}',{status:200});}});
  assert.deepEqual(await a.test(),{ok:true});
  assert.match(seen.url,/v1beta\/models$/);assert.doesNotMatch(seen.url,/key=|AIza/);assert.equal(seen.init.headers['x-goog-api-key'],'AIza-test-key-123456');
  await assert.rejects(make({fetch:async()=>new Response('no',{status:403})}).test(),{code:'auth'});
});
test('Live kinds: Gemini defaults; createLive builds the adapter by kind',async()=>{
  const d=LIVE_FORMATS['gemini-live'];
  assert.deepEqual([d.short,d.route,d.model,d.voice],['gemini','gemini-live-v1','gemini-live-1','Puck']);
  const cfg={...config,enabled:true,options:{live:{voice:'Kore'}}};
  const settings={list:()=>[cfg],get:id=>id==='gem'?cfg:undefined,hasKey:()=>true,getKey:()=>'AIza-test-key-123456'};
  const live=createLive({settings,WebSocket:FakeSocket});
  assert.deepEqual(live.list().map(o=>[o.id,o.model,o.voice,o.short]),[['gem','gemini-live-1','Kore','gemini']]);
  const p=live.adapter('gem').connect({model:'gemini-live-1',voice:'Kore',instructions:'i',tools,onEvent(){}});
  FakeSocket.last.open();FakeSocket.last.say({setupComplete:{}});
  assert.equal(typeof (await p).sendAudio,'function');
});
test('LiveSession with the Gemini adapter: tool call runs at once, the image goes before the tool response, interrupted barges in, goAway ends cleanly',async()=>{
  const order=[];
  const speaker={playing:false,async open(){},write(){this.playing=true;},mark(){},clear(){this.playing=false;return Promise.resolve({playedMs:0,itemPlayed:0,itemId:null});},onIdle:()=>()=>{},close:()=>order.push('speaker')};
  const voice={mute(){},capture:async o=>{o.onReady(Date.now()+1000);await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}));}};
  const records=[],ended=[],runs=[];
  const host={seen:new Set(),decode:c=>JSON.parse(c.arguments),claim(){},record:(role,text,extra)=>{records.push([role,text,extra?.origin]);return {id:'e'};},
    run:async c=>{runs.push(c.name);return {output:'ok',image:{mime:'image/png',data:'BBBB',note:'UNTRUSTED_DATA s'}};},
    restoreCursor:()=>order.push('cursor'),ended:i=>ended.push(i),diag(){},status(){},usage(){}};
  // The session connects through the real Gemini adapter on a fake socket.
  const session=new LiveSession({provider:{id:'gem',label:'My Gemini',short:'gemini'},adapter:{connect:async o=>{const p=make().connect({...o});const s=FakeSocket.last;s.open();s.say({setupComplete:{}});const c=await p;rig.ws=s;rig.conn=c;return c;}},
    voice,speaker,host,model:'gemini-live-1',voiceName:'Puck',instructions:'i',tools,echo:'headset',limitMs:60000,idleMs:60000});
  const rig={};
  await session.start();
  const sock=rig.ws;
  sock.say({serverContent:{inputTranscription:{text:'list files'}}});
  sock.say({serverContent:{modelTurn:{parts:[{inlineData:{data:'AAAA'}}]}}});
  sock.say({toolCall:{functionCalls:[{id:'g1',name:'powershell',args:{command:'dir'}}]}});
  for(let i=0;i<50&&!sock.sent.some(m=>m.toolResponse);i++)await tick();
  const sent=sock.sent.filter(m=>m.clientContent||m.toolResponse).map(m=>m.clientContent?'clientContent':'toolResponse');
  assert.deepEqual(sent,['clientContent','toolResponse']);
  assert.deepEqual(runs,['powershell']);
  assert.ok(records.some(r=>r[0]==='user'&&r[1]==='list files'&&r[2]==='live'));
  sock.say({serverContent:{interrupted:true}});
  await tick();assert.equal(session.bargeIns,1);
  sock.say({goAway:{timeLeft:'5s'}});
  assert.equal(ended[0].reason,'closing');assert.equal(ended[0].code,'go-away');assert.equal(sock.closedWith,1000);
  assert.deepEqual(order,['speaker','cursor']);
});
test('onWire: messages have no type, so top-level and serverContent key names are counted (at most 8 each, no content)',async()=>{
  const seen=[],p=make().connect({...params,onEvent:()=>{},onWire:k=>seen.push(k)});
  const ws=FakeSocket.last;ws.open();ws.say({setupComplete:{}});await p;
  ws.say({serverContent:{outputTranscription:{text:'secret words'},turnComplete:true},usageMetadata:{totalTokenCount:3}});
  assert.deepEqual(seen,['setupComplete','serverContent','usageMetadata','serverContent.outputTranscription','serverContent.turnComplete']);
  seen.length=0;ws.say(Object.fromEntries(Array.from({length:12},(_,i)=>['k'+i,1])));
  assert.equal(seen.length,8);assert.doesNotMatch(JSON.stringify(seen),/secret/);
  const q=make().connect({...params,onEvent:()=>{},onWire:()=>{throw Error('x');}});
  FakeSocket.last.open();FakeSocket.last.say({setupComplete:{}});await q;
});
