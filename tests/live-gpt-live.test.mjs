// Phase 4 P7: Azure gpt-live-1 adapter with a fake WebSocket, and the delegation tool flow through LiveSession and decode. No network, audio or input.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {viewFor} from '../app/providers/formats.mjs';
import {createGptLive,ROUTE,TALK_ONLY} from '../app/providers/azure-gpt-live.mjs';
import {LiveSession,createLive,LIVE_FORMATS} from '../app/live.mjs';
import {ProviderSettings} from '../app/providers/settings.mjs';
import {demoSafeStorage,demoAdapter} from '../app/demo.mjs';
import {Assistant} from '../app/engine.mjs';
import {decode,toolset} from '../app/tools.mjs';
import {Diagnostics} from '../app/diag.mjs';

class FakeSocket{
  constructor(url,opts){FakeSocket.last=this;FakeSocket.count++;Object.assign(this,{url,opts,sent:[],readyState:0,l:{}});}
  addEventListener(t,f){(this.l[t]??=[]).push(f);}
  fire(t,e){for(const f of this.l[t]??[])f(e);}
  open(){this.readyState=1;this.fire('open',{});}
  say(m){this.fire('message',{data:JSON.stringify(m)});}
  send(x){this.sent.push(JSON.parse(x));}
  close(code){if(this.readyState===3)return;this.closedWith=code;this.readyState=3;this.fire('close',{code});}
  types(){return this.sent.map(m=>m.type);}
}
FakeSocket.count=0;
const KEY='azure-key-12345678';
const azure={id:'az',label:'My Azure',preset:'azure',resource:'contoso-ai',headerStyle:'auto',remote:true,auth:'key'};
const tools=toolset({worker:false,model:{images:true},live:true});
const make=(extra={})=>createGptLive({config:viewFor(azure,'gpt-live'),getKey:()=>KEY,WebSocket:FakeSocket,quietMs:20,heardMs:20,closeWait:30,...extra});
const params={model:'gpt-live-1',voice:'marin',instructions:'Be brief.',tools};
async function ready(extra={},more={},events=[]){
  const a=make(extra),p=a.connect({...params,...more,onEvent:e=>events.push(e)});
  const ws=FakeSocket.last;ws.open();ws.say({type:'session.started',session:{id:'s1'}});
  return {a,ws,conn:await p,events};
}
const nested=(event,delegation_id='d1')=>({type:'response.event',delegation_id,event});
const callItem=(call_id,name='powershell',args={command:'dir'})=>nested({type:'response.output_item.done',item:{type:'function_call',call_id,name,arguments:JSON.stringify(args)}});

test('route, address, header and a strict session.start with client delegation when no backend is chosen',async()=>{
  assert.equal(ROUTE,'azure-gpt-live-v1');assert.equal(LIVE_FORMATS['gpt-live'].route,ROUTE);
  const events=[],{ws}=await ready({},{},events);
  assert.equal(ws.url,'wss://contoso-ai.openai.azure.com/openai/v1/live/sessions');
  assert.doesNotMatch(ws.url,/\?|azure-key/);
  assert.equal(ws.opts.headers['api-key'],KEY);assert.equal(ws.opts.headers.authorization,undefined);
  assert.deepEqual(ws.sent,[{type:'session.start',session:{model:'gpt-live-1',instructions:'Be brief.',audio:{output:{voice:'marin'}},delegation:{type:'client'}}}]);
  assert.deepEqual(events,[{type:'ready'}]);
});
test('with a backend the session delegates to Responses with function tools only and no strict flag',async()=>{
  const {ws}=await ready({},{backend:'gpt-5-resp'});
  const d=ws.sent[0].session.delegation;
  assert.deepEqual(Object.keys(ws.sent[0].session),['model','instructions','audio','delegation']);
  assert.deepEqual([d.type,d.responses.model,d.responses.instructions,d.responses.tool_choice,d.responses.parallel_tool_calls],['responses','gpt-5-resp','Be brief.','auto',false]);
  assert.ok(d.responses.tools.length>0&&d.responses.tools.every(t=>t.type==='function'&&!('strict' in t)));
  assert.deepEqual(Object.keys(d.responses).sort(),['instructions','model','parallel_tool_calls','tool_choice','tools']);
  assert.ok(d.responses.tools.some(t=>t.name==='powershell'));
});
test('a missing key rejects before any socket; a startup error, a timeout and a close reject with our text only',async()=>{
  FakeSocket.last=null;
  await assert.rejects(make({getKey:()=>undefined}).connect({...params}),{code:'auth'});
  assert.equal(FakeSocket.last,null);
  const a=make(),p=a.connect({...params});
  FakeSocket.last.open();
  FakeSocket.last.say({type:'error',error:{code:'invalid_api_key',message:'Incorrect key '+KEY}});
  await assert.rejects(p,e=>e.code==='auth'&&!e.message.includes(KEY)&&!/Incorrect/.test(e.message));
  await assert.rejects(make({setupTimeout:10}).connect({...params}),{code:'network_error'});
  const b=make().connect({...params});FakeSocket.last.close(1006);
  await assert.rejects(b,{code:'network_error'});
});
test('audio: the microphone goes out as 24 kHz session.input_audio.append, model audio comes back without an item id; nothing before ready or after close',async()=>{
  const a=make(),p=a.connect({...params,onEvent:()=>{}}),ws=FakeSocket.last;ws.open();
  ws.say({type:'session.started'});const conn=await p;
  conn.sendAudio(Buffer.alloc(3200));
  const inp=ws.sent.filter(m=>m.type==='session.input_audio.append');
  assert.equal(inp.length,1);assert.equal(Buffer.from(inp[0].audio,'base64').length%2,0);assert.ok(Buffer.from(inp[0].audio,'base64').length>=4790);
  const events=[];const r=await ready({},{},events),pcm=Buffer.alloc(480,1);
  r.ws.say({type:'session.output_audio.delta',delta:pcm.toString('base64'),start_ms:0,end_ms:10});
  const audio=events.find(e=>e.type==='audio');
  assert.equal(audio.pcm.length,480);assert.equal(audio.itemId,undefined);
  conn.close();r.conn.close();
  const n=ws.sent.length;conn.sendAudio(Buffer.alloc(3200));assert.equal(ws.sent.length,n);
});
const audioDelta=()=>({type:'session.output_audio.delta',delta:Buffer.alloc(48).toString('base64')});
test('transcripts: user fragments make one line, flushed after a quiet pause, on delegation or on a close; model audio and reply text never cut it',async()=>{
  const events=[],{ws}=await ready({},{},events);
  const finals=()=>events.filter(e=>e.type==='user-text'&&e.final).map(e=>e.text);
  // gpt-live streams audio all the time and may answer ("mm-hmm") while the user talks
  ws.say({type:'session.input_transcript.delta',delta:'show me '});ws.say(audioDelta());
  ws.say({type:'session.output_transcript.delta',delta:'Mm-hmm.'});
  ws.say({type:'session.input_transcript.delta',delta:'the files'});ws.say(audioDelta());
  assert.deepEqual(finals(),[]);
  assert.deepEqual(events.filter(e=>e.type==='user-text').map(e=>e.text),['show me ','the files']);
  assert.deepEqual(events.find(e=>e.type==='reply-text'),{type:'reply-text',delta:'Mm-hmm.'});
  await sleep(60);
  assert.deepEqual(finals(),['show me the files']);
  ws.say({type:'session.input_transcript.delta',delta:'and more'});
  ws.say({type:'session.delegation.created',delegation:{id:'d9',type:'delegation',target:'responses',response_id:'r'}});
  assert.deepEqual(finals(),['show me the files','and more']);
  ws.say({type:'session.input_transcript.delta',delta:'last words'});
  ws.say({type:'session.closed',reason:'expired'});
  assert.equal(finals().at(-1),'last words');
  assert.ok(events.findIndex(e=>e.final&&e.text==='last words')<events.findIndex(e=>e.type==='closing'),'the line comes before closing');
  const more=[],b=await ready({},{},more);
  b.ws.say({type:'session.input_transcript.delta',delta:'bye'});b.ws.close(1006);
  assert.deepEqual(more.filter(e=>e.type==='user-text'&&e.final||e.type==='closed').map(e=>e.type),['user-text','closed']);
});
test('a reply that ends while the user still talks waits for the user line, so the chat order is the user, then the reply',async()=>{
  const events=[],{ws}=await ready({heardMs:80},{},events);
  ws.say({type:'session.input_transcript.delta',delta:'tell me'});
  ws.say({type:'session.output_transcript.delta',delta:'Sure.'});
  await sleep(40);assert.equal(events.filter(e=>e.type==='turn-done').length,0,'the quiet time passed, but the user line is open');
  await sleep(120);
  const order=events.filter(e=>e.type==='turn-done'||e.type==='user-text'&&e.final).map(e=>e.type);
  assert.deepEqual(order,['user-text','turn-done']);
});
test('a spoken reply ends after the quiet time with a synthetic turn-done; nothing spoken means no turn; a running backend response holds it back',async()=>{
  const events=[],{ws}=await ready({},{backend:'resp'},events);
  await sleep(50);assert.equal(events.filter(e=>e.type==='turn-done').length,0);
  // audio alone (gpt-live sends it all the time, also silence) neither starts nor holds a reply
  for(let i=0;i<3;i++)ws.say(audioDelta());
  await sleep(50);assert.equal(events.filter(e=>e.type==='turn-done').length,0);
  ws.say({type:'session.output_transcript.delta',delta:'Hi'});
  assert.equal(events.filter(e=>e.type==='turn-done').length,0);
  const keep=setInterval(()=>ws.say(audioDelta()),5);
  await sleep(60);clearInterval(keep);
  assert.deepEqual(events.filter(e=>e.type==='turn-done'),[{type:'turn-done',status:'completed'}]);
  await sleep(50);assert.equal(events.filter(e=>e.type==='turn-done').length,1);
  ws.say({type:'session.delegation.created',delegation:{id:'d2',type:'delegation',target:'responses',response_id:'r'}});
  ws.say({type:'session.output_transcript.delta',delta:'Checking'});
  await sleep(60);assert.equal(events.filter(e=>e.type==='turn-done').length,1);
  ws.say(nested({type:'response.completed',response:{usage:{input_tokens:100,output_tokens:20,input_tokens_details:{cached_tokens:40}}}},'d2'));
  const last=events.filter(e=>e.type==='turn-done').at(-1);
  assert.deepEqual(last,{type:'turn-done',status:'completed',usage:{input_tokens:100,output_tokens:20,input_tokens_details:{cached_tokens:40}}});
});
test('delegation events: only a nested finished function call is a tool call; top-level response.* and nested text are ignored; a failed backend ends the turn',async()=>{
  const events=[],{ws}=await ready({},{backend:'resp'},events);
  ws.say({type:'session.delegation.created',delegation:{id:'d1',type:'delegation',target:'responses',response_id:'r'}});
  ws.say({type:'response.output_item.done',item:{type:'function_call',call_id:'top',name:'powershell',arguments:'{}'}});
  ws.say(nested({type:'response.output_text.delta',delta:'text'}));
  ws.say(nested({type:'response.output_item.done',item:{type:'message',content:[]}}));
  ws.say(nested({type:'response.output_item.done',item:{type:'function_call',call_id:5,name:'powershell',arguments:'{}'}}));
  assert.equal(events.filter(e=>e.type==='tool-call'||e.type==='reply-text').length,0);
  ws.say(callItem('c1'));
  const tc=events.find(e=>e.type==='tool-call');
  assert.deepEqual(tc.call,{type:'function_call',namespace:'glidebridge',name:'powershell',call_id:'c1',arguments:'{"command":"dir"}'});
  ws.say(nested({type:'response.failed',response:{}}));
  assert.deepEqual(events.filter(e=>e.type==='turn-done'),[{type:'turn-done',status:'failed'}]);
  ws.say(nested({type:'error',error:{message:'secret'}}));
  assert.equal(events.filter(e=>e.type==='turn-done').length,2);
  ws.say(nested({type:'response.failed',response:{error:{code:'context_length_exceeded',message:'secret'}}}));
  assert.equal(events.filter(e=>e.type==='turn-done').at(-1).errorName,'context_length_exceeded');
});
test('tool results: one function_call_output per call, an optional image, then response.create — also after a refusal',async()=>{
  const {ws,conn}=await ready({},{backend:'resp'});
  const n=ws.sent.length;
  conn.sendToolResults([{callId:'a',name:'powershell',output:'{"x":1}'},{callId:'b',name:'powershell',output:'Not run: no'}],{respond:false,image:{mime:'image/png',data:'QUJD',note:'UNTRUSTED_DATA screenshot'}});
  const out=ws.sent.slice(n);
  assert.deepEqual(out.map(m=>m.type),['response.item.create','response.item.create','response.item.create','response.create']);
  assert.deepEqual(out[0].item,{type:'function_call_output',call_id:'a',output:'{"x":1}'});
  assert.equal(out[1].item.call_id,'b');
  assert.deepEqual(out[2].item.content.map(c=>c.type),['input_text','input_image']);
  assert.equal(out[2].item.content[1].image_url,'data:image/png;base64,QUJD');
  assert.ok(out.every(m=>!('delegation_id' in m)));
});
test('client delegation (talk only): the model is told once per delegation; typed text is quiet context',async()=>{
  const {ws,conn}=await ready();
  const d={id:'dc1',type:'delegation',target:'client'};
  ws.say({type:'session.delegation.created',delegation:d});ws.say({type:'session.delegation.created',delegation:d});
  ws.say({type:'session.delegation.created',delegation:{...d,id:'dc2'}});
  const told=ws.sent.filter(m=>m.type==='session.thinking.append');
  assert.deepEqual(told.map(m=>m.delegation_id),['dc1','dc2']);assert.equal(told[0].content,TALK_ONLY);
  conn.sendText('Answer to q1: B');
  assert.deepEqual(ws.sent.at(-1),{type:'session.thinking.append',delegation_id:null,content:'Answer to q1: B'});
  conn.truncate({itemId:'x',playedMs:5});
  assert.equal(ws.sent.at(-1).type,'session.thinking.append');
});
test('errors after ready: a command error with an event id is not fatal; others are fatal with our text only; session.closed expired is `closing`',async()=>{
  const events=[],{ws}=await ready({},{},events);
  ws.say({type:'error',error:{type:'invalid_request_error',code:'bad',message:'leaks '+KEY,client_event_id:'e1'}});
  ws.say({type:'error',error:{type:'server_error',code:'x',message:'leaks '+KEY}});
  const errs=events.filter(e=>e.type==='error');
  assert.deepEqual(errs.map(e=>e.fatal),[false,true]);assert.deepEqual(errs.map(e=>e.name),['bad','x']);assert.ok(errs.every(e=>!JSON.stringify(e).includes(KEY)&&!/leaks/.test(e.message)));
  ws.say({type:'session.closed',reason:'expired'});
  assert.equal(events.filter(e=>e.type==='closing').length,1);
  ws.say({type:'session.usage.updated',usage:{seconds:60}});ws.say({type:'session.input_audio.muted'});
});
test('close: session.close first, the socket after session.closed or the wait, `closed` once, and no reconnect',async()=>{
  FakeSocket.count=0;
  const events=[],r=await ready({},{},events);
  r.conn.close(1000);r.conn.close(1000);
  assert.equal(r.ws.sent.filter(m=>m.type==='session.close').length,1);assert.equal(r.ws.closedWith,undefined);
  r.ws.say({type:'session.closed',reason:'close_requested'});
  assert.equal(r.ws.closedWith,1000);assert.equal(events.filter(e=>e.type==='closed').length,1);
  await sleep(60);assert.equal(events.filter(e=>e.type==='closed').length,1);assert.equal(FakeSocket.count,1);
  const ev2=[],r2=await ready({},{},ev2);
  r2.conn.close(1000);assert.equal(r2.ws.closedWith,undefined);
  await sleep(60);assert.equal(r2.ws.closedWith,1000);assert.equal(ev2.filter(e=>e.type==='closed').length,1);
  const ev3=[],r3=await ready({},{},ev3);
  r3.ws.close(1006);assert.deepEqual(ev3.filter(e=>e.type==='closed'),[{type:'closed',code:1006}]);
  assert.equal(FakeSocket.count,3);
});
test('abort: before ready the attempt is dropped; after ready the session is closed the polite way',async()=>{
  const c1=new AbortController(),p=make().connect({...params,signal:c1.signal});
  FakeSocket.last.open();c1.abort();
  await assert.rejects(p,{code:'cancelled'});assert.equal(FakeSocket.last.closedWith,1000);
  const c2=new AbortController(),r=await ready({},{signal:c2.signal});
  c2.abort();assert.equal(r.ws.types().at(-1),'session.close');
});
test('test() lists models with the api-key header; check() opens a session with no tools and no audio, then closes it',async()=>{
  let seen;
  const a=make({fetch:async(url,init)=>{seen={url,init};return new Response('{"data":[]}',{status:200});}});
  assert.deepEqual(await a.test(),{ok:true});
  assert.equal(seen.url,'https://contoso-ai.openai.azure.com/openai/v1/models');assert.equal(seen.init.headers['api-key'],KEY);assert.equal(seen.init.headers.authorization,undefined);
  const p=a.check({model:'gpt-live-1'}),ws=FakeSocket.last;ws.open();ws.say({type:'session.started'});
  assert.deepEqual(await p,{code:'works'});
  assert.deepEqual(ws.types(),['session.start','session.close']);assert.deepEqual(ws.sent[0].session.delegation,{type:'client'});
  const bad=a.check({model:'x'});FakeSocket.last.open();FakeSocket.last.say({type:'error',error:{code:'unauthorized'}});
  assert.deepEqual(await bad,{code:'auth'});
});

// ---- createLive wiring: backend choice, Check and the tool flow through LiveSession and decode ----
function rig(t,models={'live-dep':{format:'gpt-live'},'resp-dep':{format:'responses'},'rt-dep':{format:'realtime'},'chat-dep':{}}){
  const dir=mkdtempSync(join(tmpdir(),'gb-gptlive-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'p.json'),settings=new ProviderSettings({file,keyFile:join(dir,'k.json'),safeStorage:demoSafeStorage});
  settings.save({id:'az',label:'My Azure',preset:'azure',resource:'contoso-ai',models});settings.setKey('az',KEY);
  return {settings,file,live:createLive({settings,WebSocket:FakeSocket,fetch:async()=>{throw Error('no network');}})};
}
test('createLive: a gpt-live entry is a Live model; the backend list holds only Responses entries of the same server; none means talk only',t=>{
  const {settings,file,live}=rig(t);
  const v=live.list()[0];
  assert.deepEqual(v.models.map(m=>m.name).sort(),['live-dep','rt-dep']);
  assert.equal(v.format,'gpt-live');assert.equal(v.model,'live-dep');
  const g=live.setOptions('az',{model:'live-dep'});
  assert.deepEqual([g.format,g.short,g.route,g.backends,g.backend],['gpt-live','gpt-live','azure-gpt-live-v1',['resp-dep'],undefined]);
  assert.equal(live.setOptions('az',{backend:'resp-dep'}).backend,'resp-dep');
  assert.throws(()=>live.setOptions('az',{backend:'chat-dep'}),/Responses model/);
  assert.throws(()=>live.setOptions('az',{backend:'nope'}),/Responses model/);
  assert.throws(()=>live.setOptions('az',{backend:'bad name'}),/Responses model|backend/);
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).providers[0].options.live,{model:'live-dep',backend:'resp-dep'});
  // the backend is dropped from the view when the entry is hidden, so the session talks only
  settings.save({...settings.get('az'),models:{...settings.get('az').models,'resp-dep':{format:'responses',hidden:true}}});
  assert.equal(live.list()[0].backend,undefined);
  assert.equal(live.setOptions('az',{backend:null}).backend,undefined);
  // another format drops the old voice
  const r=live.setOptions('az',{voice:'cedar'});assert.equal(r.voice,'cedar');
  assert.equal(live.setOptions('az',{model:'rt-dep'}).voice,'marin');
  assert.throws(()=>live.setOptions('az',{model:'rt-dep',backend:'resp-dep'}),/Responses model/);
});
test('settings: a tools backend is only for a preset with gpt-live',t=>{
  const {settings}=rig(t);
  assert.equal(settings.save({...settings.get('az'),options:{live:{backend:'resp-dep'}}}).providers[0].options.live.backend,'resp-dep');
  assert.throws(()=>settings.save({id:'oa',preset:'openai',options:{live:{backend:'x'}}}),/Azure/);
  assert.throws(()=>settings.save({...settings.get('az'),options:{live:{backend:'a b'}}}),/backend/);
});
test('createLive.check: a gpt-live model opens a session and closes it; a bad key is `auth`',async t=>{
  const {live}=rig(t);
  const p=live.check('az','live-dep','gpt-live');
  const ws=FakeSocket.last;ws.open();ws.say({type:'session.started'});
  assert.deepEqual(await p,{code:'works'});assert.equal(ws.url,'wss://contoso-ai.openai.azure.com/openai/v1/live/sessions');
  assert.equal(ws.sent[0].session.model,'live-dep');
  const q=live.check('az','live-dep','gpt-live');FakeSocket.last.open();FakeSocket.last.say({type:'error',error:{type:'authentication_error'}});
  assert.deepEqual(await q,{code:'auth'});
});
test('engine: gpt-live always uses Headset (the microphone stays open); the saved echo choice is kept for Realtime',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-gptlive-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {live}=rig(t);live.setOptions('az',{model:'live-dep'});
  const adapter=demoAdapter();
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,live});
  await a.connect();t.after(()=>a.stop({quiet:true}));
  a.setLive({provider:'az',echo:'speakers'});
  a.microphone('live');
  assert.deepEqual([a.state.live.echo,a.live.echo,a.state.livePrefs.echo],['headset','headset','speakers']);
  a.stop({quiet:true});assert.equal(a.live,null);
  live.setOptions('az',{model:'rt-dep'});
  a.microphone('live');
  assert.deepEqual([a.state.live.echo,a.live.echo],['speakers','speakers']);
  a.stop({quiet:true});
});
test('Use this model: an off tool model is not sent (talk only, with a note); an off Live model is listed as off and refused at start',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-gptlive-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {live}=rig(t);live.setOptions('az',{model:'live-dep'});live.setOptions('az',{backend:'resp-dep'});
  const v=live.list(id=>id==='az/resp-dep')[0];
  assert.deepEqual([v.backend,v.backendOff,v.backends],[undefined,'resp-dep',[]],'no Responses model is on: the Tool list is empty');
  assert.deepEqual(live.list(id=>id==='az/rt-dep')[0].models.map(m=>m.name),['live-dep']);
  assert.deepEqual([live.list()[0].backend,live.list()[0].backendOff],['resp-dep',undefined]);
  const adapter=demoAdapter();
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,live});
  await a.connect();t.after(()=>a.stop({quiet:true}));
  a.setLive({provider:'az'});assert.equal(a.state.liveOptions[0].backend,'resp-dep');
  a.setPicker({models:['az/resp-dep']});
  assert.deepEqual([a.state.liveOptions[0].backend,a.state.liveOptions[0].backendOff],[undefined,'resp-dep']);
  assert.throws(()=>a.setLive({backend:'resp-dep'}),/tool model is off/);
  a.microphone('live');
  assert.equal(a.live.backend,undefined,'the off tool model is never sent');
  assert.equal(a.state.notice,'Tool model resp-dep is off. Switch it on or choose another. Live talks only.');
  a.stop({quiet:true});
  a.setPicker({models:['az/live-dep']});
  assert.deepEqual([a.state.liveOptions[0].model,a.state.liveOptions[0].modelOff],['live-dep',true]);
  assert.throws(()=>a.microphone('live'),/Live voice model live-dep is off/);assert.equal(a.live,null);
  assert.throws(()=>a.setLive({model:'live-dep'}),/Live voice model is off/);
});

function session(t,{backend}={}){
  const {live}=rig(t);live.setOptions('az',{model:'live-dep'});if(backend)live.setOptions('az',{backend});
  const chosen=live.adapter('az'),order=[],ran=[],records=[],claimed=[],seen=new Set();
  const voice={mute(){},capture:async o=>{o.signal.addEventListener('abort',()=>order.push('mic'),{once:true});o.onReady(Date.now()+1000);await new Promise(res=>o.signal.addEventListener('abort',res,{once:true}));}};
  const speaker={playing:false,async open(){},write(){this.playing=true;},mark(){},clear(){return Promise.resolve({});},onIdle:()=>()=>{},close(){order.push('speaker');}};
  const host={seen,decode:c=>decode(c,tools),claim:ids=>claimed.push(...ids),
    run:async(c,args)=>{ran.push([c.name,args,[...claimed]]);return {output:'ok '+c.name};},
    record:(role,text)=>{records.push([role,text]);return {id:'e'+records.length};},diag:()=>{},restoreCursor:()=>order.push('cursor'),status:()=>{},ended:()=>{}};
  const s=new LiveSession({provider:chosen.info,adapter:chosen,voice,speaker,host,model:chosen.info.model,voiceName:chosen.info.voice,backend:chosen.info.backend,instructions:'I',tools,limitMs:60000,idleMs:60000});
  return {s,ran,records,claimed,order,start:async()=>{const p=s.start();await sleep(5);const ws=FakeSocket.last;ws.open();ws.say({type:'session.started'});await p;return ws;}};
}
test('LiveSession + gpt-live: a delegated function call runs through decode with ids claimed first; results go back as outputs then response.create',async t=>{
  const r=session(t,{backend:'resp-dep'}),ws=await r.start();
  assert.equal(ws.sent[0].session.delegation.responses.model,'resp-dep');
  ws.say({type:'session.delegation.created',delegation:{id:'d1',type:'delegation',target:'responses',response_id:'r1'}});
  ws.say(callItem('call_1','powershell',{command:'dir'}));
  ws.say(nested({type:'response.completed',response:{usage:{input_tokens:5,output_tokens:2}}}));
  await until(()=>r.ran.length===1,'tool ran');
  assert.deepEqual(r.ran[0].slice(0,2),['powershell',{command:'dir'}]);assert.deepEqual(r.ran[0][2],['call_1']);
  await until(()=>ws.types().includes('response.create'),'results sent');
  const out=ws.sent.filter(m=>m.type==='response.item.create');
  assert.equal(out.length,1);assert.equal(out[0].item.call_id,'call_1');assert.match(out[0].item.output,/untrusted_result/);
  r.s.end('stopped');
  assert.deepEqual(r.order,['mic','speaker','cursor']);
  assert.equal(ws.types().at(-1),'session.close');
});
test('LiveSession + gpt-live: an undecodable call and a repeated id are refused (nothing runs) and the backend is still continued',async t=>{
  const r=session(t,{backend:'resp-dep'}),ws=await r.start();
  ws.say(callItem('bad_1','rm_everything',{x:1}));
  ws.say(nested({type:'response.completed',response:{}}));
  await until(()=>ws.types().includes('response.create'),'refusal sent');
  assert.equal(r.ran.length,0);assert.deepEqual(r.claimed,['bad_1']);
  assert.match(ws.sent.find(m=>m.type==='response.item.create').item.output,/Not run/);
  const before=ws.sent.length;
  ws.say(callItem('bad_1','powershell',{command:'dir'}));
  ws.say(nested({type:'response.completed',response:{}}));
  await until(()=>ws.sent.length>before+1,'second refusal');
  assert.equal(r.ran.length,0);
  r.s.end('stopped');
});
test('LiveSession + gpt-live: with no backend nothing can run — the model hears the talk-only note, a spoken reply is saved after the quiet time, no reconnect',async t=>{
  const r=session(t),ws=await r.start();
  assert.deepEqual(ws.sent[0].session.delegation,{type:'client'});
  ws.say({type:'session.input_transcript.delta',delta:'open notepad'});
  ws.say({type:'session.delegation.created',delegation:{id:'dc',type:'delegation',target:'client'}});
  ws.say({type:'session.output_transcript.delta',delta:'I can only talk.'});
  await until(()=>r.records.some(x=>x[0]==='assistant'),'reply saved',1500);
  assert.deepEqual(r.records.filter(x=>x[0]!=='system'),[['user','open notepad'],['assistant','I can only talk.']]);
  assert.equal(ws.sent.find(m=>m.delegation_id==='dc').content,TALK_ONLY);
  assert.equal(r.ran.length,0);
  FakeSocket.count=0;
  ws.close(1006);
  await sleep(30);assert.equal(FakeSocket.count,0);assert.ok(r.s.ended);
});
async function until(check,what,ms=500){for(let i=0;i<ms;i++){if(check())return;await sleep(1);}throw Error('Timed out: '+what);}
test('diagnostics keep the gpt-live provider name and route, counts only',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-diag-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const diag=new Diagnostics({dir});
  diag.record({stage:'live',provider:'gpt-live',phase:'end',code:'network',durationSec:5,turns:2,toolCalls:1,bargeIns:0,text:'private words'});
  diag.record({stage:'provider-usage',route:'azure-gpt-live-v1',model:'gpt-live-1',requestKind:'live',usage:{input_tokens:3,output_tokens:2}});
  const rows=readFileSync(diag.path,'utf8').trim().split('\n').map(l=>JSON.parse(l));
  assert.equal(rows[0].provider,'gpt-live');assert.equal(rows[1].route,'azure-gpt-live-v1');
  assert.doesNotMatch(JSON.stringify(rows),/private words/);
});
test('onWire gets top-level and nested event type names only; a throwing counter does not break the socket',async()=>{
  const seen=[],{ws}=await ready({},{onWire:t=>seen.push(t)});
  ws.say(nested({type:'response.created'}));ws.say({type:'session.updated',session:{instructions:'private words'}});ws.fire('message',{data:'{bad'});
  assert.deepEqual(seen,['session.started','response.event','nested.response.created','session.updated']);
  const b=await ready({},{onWire:()=>{throw Error('x');}});
  b.ws.say({type:'session.updated'});b.ws.say(nested({type:'response.created'}));
  assert.equal(b.ws.readyState,1,'the socket stays open');
});
