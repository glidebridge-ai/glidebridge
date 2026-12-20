// Phase 4 P7: Azure gpt-live-1 adapter with a fake WebSocket, and client delegation: LiveSession builds the task, the engine runs it with the chat model of the
// main page and the result goes back as commentary. No network, audio or input.
import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {mkdtempSync,rmSync,readFileSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {viewFor} from '../app/providers/formats.mjs';
import {createGptLive,ROUTE} from '../app/providers/azure-gpt-live.mjs';
import {LiveSession,createLive,LIVE_FORMATS} from '../app/live.mjs';
import {ProviderSettings} from '../app/providers/settings.mjs';
import {demoSafeStorage,demoAdapter} from '../app/demo.mjs';
import {Assistant} from '../app/engine.mjs';
import {toolset} from '../app/tools.mjs';
import {event} from '../app/history.mjs';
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
const client=id=>({type:'session.delegation.created',delegation:{id,type:'delegation',target:'client'}});

test('route, address, header and a strict session.start with client delegation',async()=>{
  assert.equal(ROUTE,'azure-gpt-live-v1');assert.equal(LIVE_FORMATS['gpt-live'].route,ROUTE);
  const events=[],{ws}=await ready({},{},events);
  assert.equal(ws.url,'wss://contoso-ai.openai.azure.com/openai/v1/live/sessions');
  assert.doesNotMatch(ws.url,/\?|azure-key/);
  assert.equal(ws.opts.headers['api-key'],KEY);assert.equal(ws.opts.headers.authorization,undefined);
  assert.deepEqual(ws.sent,[{type:'session.start',session:{model:'gpt-live-1',instructions:'Be brief.',audio:{output:{voice:'marin'}},delegation:{type:'client'}}}]);
  assert.deepEqual(events,[{type:'ready'}]);
});
test('the session config stays strict: client delegation only, no tools and no other fields, also when old options are passed',async()=>{
  const {ws}=await ready({},{backend:'gpt-5-resp',transcribe:'x'});
  assert.deepEqual(Object.keys(ws.sent[0].session),['model','instructions','audio','delegation']);
  assert.deepEqual(ws.sent[0].session.delegation,{type:'client'});
  assert.doesNotMatch(JSON.stringify(ws.sent),/gpt-5-resp|responses|tools/);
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
  ws.say(client('d9'));
  assert.deepEqual(finals(),['show me the files','and more']);
  assert.ok(events.findIndex(e=>e.final&&e.text==='and more')<events.findIndex(e=>e.type==='delegate'),'the words come before the task');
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
test('a spoken reply ends after the quiet time with a synthetic turn-done; nothing spoken means no turn; a spoken task result is one more reply',async()=>{
  const events=[],{ws,conn}=await ready({},{},events);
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
  ws.say(client('d2'));
  ws.say({type:'session.output_transcript.delta',delta:'Working on it.'});
  await sleep(60);assert.equal(events.filter(e=>e.type==='turn-done').length,2,'the short "working on it" is its own reply');
  assert.ok(conn.answer('d2','Done. Notepad is open.'));
  ws.say({type:'session.output_transcript.delta',delta:'Done. Notepad is open.'});
  await sleep(60);assert.equal(events.filter(e=>e.type==='turn-done').length,3);
});
test('delegation: each client id becomes one `delegate` event; other targets, response.event and repeats are ignored; nothing is answered by itself',async()=>{
  const events=[],{ws}=await ready({},{},events);
  ws.say({type:'session.delegation.created',delegation:{id:'r1',type:'delegation',target:'responses'}});
  ws.say({type:'response.event',delegation_id:'r1',event:{type:'response.output_item.done',item:{type:'function_call',call_id:'c1',name:'powershell',arguments:'{}'}}});
  ws.say({type:'session.delegation.created',delegation:{target:'client'}});
  ws.say(client('dc1'));ws.say(client('dc1'));ws.say(client('dc2'));
  assert.deepEqual(events.filter(e=>e.type!=='ready'),[{type:'delegate',id:'dc1'},{type:'delegate',id:'dc2'}]);
  assert.deepEqual(ws.types(),['session.start'],'the app answers, the adapter never does');
});
test('answer: commentary (spoken) or thinking (quiet) with the delegation id, cut to 1500 characters; only for a delegated id and an open session',async()=>{
  const {ws,conn}=await ready();
  assert.equal(conn.answer('dc1','early'),false,'an id the server did not delegate is never sent');
  ws.say(client('dc1'));
  assert.equal(conn.answer('dc1','Done. The file is saved.'),true);
  assert.deepEqual(ws.sent.at(-1),{type:'session.commentary.append',delegation_id:'dc1',content:'Done. The file is saved.'});
  conn.answer('dc1','x'.repeat(4000),{speak:false});
  assert.deepEqual([ws.sent.at(-1).type,ws.sent.at(-1).delegation_id,ws.sent.at(-1).content.length],['session.thinking.append','dc1',1500]);
  ws.say({type:'session.commentary.appended',delegation_id:'dc1'});
  conn.close();
  assert.equal(conn.answer('dc1','late'),false);
});
test('typed text is quiet context with no delegation; truncate sends nothing',async()=>{
  const {ws,conn}=await ready();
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
test('test() lists models with the api-key header; check() opens a session with no audio, then closes it',async()=>{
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
test('OpenAI server type: wss://api.openai.com/v1/live/sessions with a Bearer key, the model in session.start; test() and check() use the same base and header',async()=>{
  const openai={id:'oa',label:'My OpenAI',preset:'openai',headerStyle:'auto',remote:true,auth:'key'};
  let seen;
  const a=createGptLive({config:viewFor(openai,'gpt-live'),getKey:()=>'sk-test-key-123456',WebSocket:FakeSocket,closeWait:30,
    fetch:async(url,init)=>{seen={url,init};return new Response('{"data":[]}',{status:200});}});
  const p=a.connect({...params,onEvent:()=>{}}),ws=FakeSocket.last;ws.open();ws.say({type:'session.started'});await p;
  assert.equal(ws.url,'wss://api.openai.com/v1/live/sessions');assert.doesNotMatch(ws.url,/\?|sk-test/);
  assert.equal(ws.opts.headers.authorization,'Bearer sk-test-key-123456');assert.equal(ws.opts.headers['api-key'],undefined);
  assert.deepEqual(ws.sent[0].session,{model:'gpt-live-1',instructions:'Be brief.',audio:{output:{voice:'marin'}},delegation:{type:'client'}});
  assert.deepEqual(await a.test(),{ok:true});
  assert.equal(seen.url,'https://api.openai.com/v1/models');assert.equal(seen.init.headers.authorization,'Bearer sk-test-key-123456');
  const c=a.check({model:'gpt-live-1'}),cs=FakeSocket.last;cs.open();cs.say({type:'session.started'});
  assert.deepEqual(await c,{code:'works'});assert.equal(cs.url,'wss://api.openai.com/v1/live/sessions');
});
test('createLive: a gpt-live entry on an OpenAI server is a Live model and its check uses the OpenAI address',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-gptlive-oa-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const settings=new ProviderSettings({file:join(dir,'p.json'),keyFile:join(dir,'k.json'),safeStorage:demoSafeStorage});
  settings.save({id:'oa',label:'My OpenAI',preset:'openai',models:{'gpt-live-1':{format:'gpt-live'}}});settings.setKey('oa','sk-test-key-123456');
  const live=createLive({settings,WebSocket:FakeSocket,fetch:async()=>{throw Error('no network');}});
  const v=live.list()[0];
  assert.deepEqual([v.format,v.model,v.host],['gpt-live','gpt-live-1','api.openai.com']);
  const p=live.check('oa','gpt-live-1','gpt-live'),ws=FakeSocket.last;ws.open();ws.say({type:'session.started'});
  assert.deepEqual(await p,{code:'works'});
  assert.equal(ws.url,'wss://api.openai.com/v1/live/sessions');assert.equal(ws.opts.headers.authorization,'Bearer sk-test-key-123456');
});
test('a too-long conversation error is fatal with our own code and text; the server name is kept, never its message',async()=>{
  const events=[],{ws}=await ready({},{},events);
  ws.say({type:'error',error:{type:'invalid_request_error',code:'context_length_exceeded',message:'leaks '+KEY}});
  const e=events.at(-1);
  assert.deepEqual([e.type,e.code,e.fatal,e.name],['error','context',true,'context_length_exceeded']);
  assert.equal(e.message,'The Live conversation got too long for the model. Start Live again to continue; your chat is kept.');
  assert.ok(!JSON.stringify(events).includes(KEY));
});

// ---- createLive wiring: no tool model choice, Check and the tool flow through LiveSession and decode ----
function rig(t,models={'live-dep':{format:'gpt-live'},'resp-dep':{format:'responses'},'rt-dep':{format:'realtime'},'chat-dep':{}}){
  const dir=mkdtempSync(join(tmpdir(),'gb-gptlive-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'p.json'),settings=new ProviderSettings({file,keyFile:join(dir,'k.json'),safeStorage:demoSafeStorage});
  settings.save({id:'az',label:'My Azure',preset:'azure',resource:'contoso-ai',models});settings.setKey('az',KEY);
  return {settings,file,live:createLive({settings,WebSocket:FakeSocket,fetch:async()=>{throw Error('no network');}})};
}
test('createLive: a gpt-live entry is a Live model; the view has no tool model and a backend in a patch is ignored',t=>{
  const {file,live}=rig(t);
  const v=live.list()[0];
  assert.deepEqual(v.models.map(m=>m.name).sort(),['live-dep','rt-dep']);
  assert.equal(v.format,'gpt-live');assert.equal(v.model,'live-dep');
  const g=live.setOptions('az',{model:'live-dep',backend:'resp-dep'});
  assert.deepEqual([g.format,g.short,g.route],['gpt-live','gpt-live','azure-gpt-live-v1']);
  assert.ok(['backend','backends','backendOff'].every(k=>!(k in g)));
  assert.deepEqual(JSON.parse(readFileSync(file,'utf8')).providers[0].options.live,{model:'live-dep'});
  // another format drops the old voice
  const r=live.setOptions('az',{voice:'cedar'});assert.equal(r.voice,'cedar');
  assert.equal(live.setOptions('az',{model:'rt-dep'}).voice,'marin');
});
test('settings: an old saved Live backend is dropped with no error, on save and on load',t=>{
  const {settings,file}=rig(t);
  assert.deepEqual(settings.save({...settings.get('az'),options:{live:{model:'live-dep',backend:'resp-dep'}}}).providers[0].options.live,{model:'live-dep'});
  const raw=JSON.parse(readFileSync(file,'utf8'));raw.providers[0].options.live.backend='resp-dep';writeFileSync(file,JSON.stringify(raw));
  const again=new ProviderSettings({file,keyFile:join(dirname(file),'k.json'),safeStorage:demoSafeStorage});
  assert.equal(again.error,'');assert.deepEqual(again.get('az').options.live,{model:'live-dep'});
  assert.equal(createLive({settings:again,WebSocket:FakeSocket}).list()[0].model,'live-dep');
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
test('engine: gpt-live always uses Headset and gets the delegation rules; Realtime keeps the saved echo choice and its tool rules',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-gptlive-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {live}=rig(t);live.setOptions('az',{model:'live-dep'});
  const adapter=demoAdapter();
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,live});
  await a.connect();t.after(()=>a.stop({quiet:true}));
  a.setLive({provider:'az',echo:'speakers'});
  a.microphone('live');
  assert.deepEqual([a.state.live.echo,a.live.echo,a.state.livePrefs.echo],['headset','headset','speakers']);
  assert.match(a.live.prompt,/You have no tools yourself\. The app runs tasks for you with the chat model the user selected/);
  assert.doesNotMatch(a.live.prompt,/talk only/i);
  a.stop({quiet:true});assert.equal(a.live,null);
  live.setOptions('az',{model:'rt-dep'});
  a.microphone('live');
  assert.deepEqual([a.state.live.echo,a.live.echo],['speakers','speakers']);
  assert.doesNotMatch(a.live.prompt,/You have no tools yourself/);
  a.stop({quiet:true});
});
test('Use this model: an off Live model is listed as off and refused at start; an old backend key in setLive changes nothing',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-gptlive-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {live}=rig(t);live.setOptions('az',{model:'live-dep'});
  assert.deepEqual(live.list(id=>id==='az/rt-dep')[0].models.map(m=>m.name),['live-dep']);
  const adapter=demoAdapter();
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,live});
  await a.connect();t.after(()=>a.stop({quiet:true}));
  a.setLive({provider:'az'});
  assert.doesNotThrow(()=>a.setLive({backend:'resp-dep'}));
  assert.ok(!('backend' in a.state.liveOptions[0])&&!('backends' in a.state.liveOptions[0]));
  a.setPicker({models:['az/live-dep']});
  assert.deepEqual([a.state.liveOptions[0].model,a.state.liveOptions[0].modelOff],['live-dep',true]);
  assert.throws(()=>a.microphone('live'),/Live voice model live-dep is off/);assert.equal(a.live,null);
  assert.throws(()=>a.setLive({model:'live-dep'}),/Live voice model is off/);
});

// LiveSession with the real gpt-live adapter. `delegate` null: a host without the delegate hook; by default every task waits for the test to settle it.
function session(t,{delegate}={}){
  const {live}=rig(t);live.setOptions('az',{model:'live-dep'});
  const chosen=live.adapter('az'),order=[],records=[],statuses=[],tasks=[];
  const voice={mute(){},capture:async o=>{o.signal.addEventListener('abort',()=>order.push('mic'),{once:true});o.onReady(Date.now()+1000);await new Promise(res=>o.signal.addEventListener('abort',res,{once:true}));}};
  const speaker={playing:false,async open(){},write(){},mark(){},clear(){return Promise.resolve({});},onIdle:()=>()=>{},close(){order.push('speaker');}};
  const host={seen:new Set(),decode:()=>{throw Error('gpt-live names no tool calls');},claim:()=>{},run:async()=>{throw Error('gpt-live names no tool calls');},
    record:(role,text)=>{records.push([role,text]);return {id:'e'+records.length};},diag:()=>{},restoreCursor:()=>order.push('cursor'),status:s=>statuses.push(s.status),ended:()=>{},
    ...(delegate===null?{}:{delegate:delegate??(task=>new Promise((resolve,reject)=>tasks.push({...task,resolve,reject})))})};
  const s=new LiveSession({provider:chosen.info,adapter:chosen,voice,speaker,host,model:chosen.info.model,voiceName:chosen.info.voice,instructions:'I',tools,limitMs:60000,idleMs:60000});
  return {s,records,statuses,tasks,order,start:async()=>{const p=s.start();await sleep(5);const ws=FakeSocket.last;ws.open();ws.say({type:'session.started'});await p;return ws;}};
}
const heard=(ws,text)=>ws.say({type:'session.input_transcript.delta',delta:text});
test('LiveSession + gpt-live: a delegation sends the words since the last one to the host; the result is spoken with its id; acting until it is done',async t=>{
  const r=session(t),ws=await r.start();
  heard(ws,'open notepad');ws.say(client('d1'));
  await until(()=>r.tasks.length===1,'task 1');
  assert.deepEqual([r.tasks[0].id,r.tasks[0].task,r.tasks[0].context],['d1','open notepad','']);
  assert.deepEqual([r.statuses.at(-1),r.s.working],['acting',true]);
  // "Working on it" while the task runs is a reply of its own; the status stays acting
  r.s.onEvent({type:'reply-text',delta:'Working on it.'});r.s.onEvent({type:'turn-done',status:'completed'});
  await until(()=>r.records.some(x=>x[0]==='assistant'),'reply saved');
  assert.equal(r.statuses.at(-1),'acting');
  r.tasks[0].resolve('Done. Notepad is open.');
  await until(()=>ws.types().includes('session.commentary.append'),'answer');
  assert.deepEqual(ws.sent.at(-1),{type:'session.commentary.append',delegation_id:'d1',content:'Done. Notepad is open.'});
  assert.deepEqual([r.statuses.at(-1),r.s.working],['listening',false]);
  // only the new words, with the last reply as context; with no new words, the last user line
  heard(ws,'and type hello');ws.say(client('d2'));
  await until(()=>r.tasks.length===2,'task 2');
  assert.deepEqual([r.tasks[1].task,r.tasks[1].context],['and type hello','Working on it.']);
  r.tasks[1].resolve('ok');
  ws.say(client('d3'));
  await until(()=>r.tasks.length===3,'task 3');
  assert.equal(r.tasks[2].task,'and type hello');
  assert.deepEqual(r.records.filter(x=>x[0]==='user').map(x=>x[1]),['open notepad','and type hello'],'no extra user line');
  r.s.end('stopped');
  r.tasks[2].resolve('late');await sleep(5);
  assert.ok(!ws.sent.some(m=>m.content==='late'),'nothing is sent after the end');
  assert.deepEqual(r.order,['mic','speaker','cursor']);
});
test('LiveSession + gpt-live: a newer delegation replaces the task; the old result is quiet context only; a failed task is said in our words',async t=>{
  const r=session(t),ws=await r.start();
  heard(ws,'open notepad');ws.say(client('d1'));
  heard(ws,'no, open paint');ws.say(client('d2'));
  await until(()=>r.tasks.length===2,'two tasks');
  assert.deepEqual(r.tasks.map(x=>x.task),['open notepad','no, open paint']);
  r.tasks[0].resolve('Notepad is open.');
  await until(()=>ws.sent.some(m=>m.delegation_id==='d1'),'quiet note');
  const old=ws.sent.find(m=>m.delegation_id==='d1');
  assert.equal(old.type,'session.thinking.append');assert.match(old.content,/^Replaced by a newer request/);
  assert.deepEqual([r.s.working,r.statuses.at(-1)],[true,'acting']);
  r.tasks[1].reject(Error('boom'));
  await until(()=>ws.sent.some(m=>m.delegation_id==='d2'),'answer 2');
  assert.deepEqual(ws.sent.find(m=>m.delegation_id==='d2'),{type:'session.commentary.append',delegation_id:'d2',content:'The task failed: boom'});
  assert.equal(r.s.working,false);
  r.s.end('stopped');
});
test('LiveSession + gpt-live: no words or no host means a short spoken reason and nothing runs',async t=>{
  const r=session(t),ws=await r.start();
  ws.say(client('d1'));
  await until(()=>ws.sent.some(m=>m.delegation_id==='d1'),'reason');
  assert.match(ws.sent.find(m=>m.delegation_id==='d1').content,/did not catch the task/);assert.equal(r.tasks.length,0);
  r.s.end('stopped');
  const q=session(t,{delegate:null}),ws2=await q.start();
  heard(ws2,'open notepad');ws2.say(client('x1'));
  await until(()=>ws2.sent.some(m=>m.delegation_id==='x1'),'no host');
  assert.equal(ws2.sent.find(m=>m.delegation_id==='x1').content,'This app cannot run tasks now.');
  q.s.end('stopped');
});
test('LiveSession + gpt-live: a spoken reply is saved after the quiet time; a dropped socket ends Live with no reconnect',async t=>{
  const r=session(t),ws=await r.start();
  heard(ws,'hello');
  ws.say({type:'session.output_transcript.delta',delta:'Hi there.'});
  await until(()=>r.records.some(x=>x[0]==='assistant'),'reply saved',4000);
  assert.deepEqual(r.records.filter(x=>x[0]!=='system'),[['user','hello'],['assistant','Hi there.']]);
  FakeSocket.count=0;
  ws.close(1006);
  await sleep(30);assert.equal(FakeSocket.count,0);assert.ok(r.s.ended);
});

// The engine side of a delegated task: the demo chat model (it lists files with PowerShell when asked) and a stand-in Live session.
async function engine(t,{connect=true}={}){
  const root=mkdtempSync(join(tmpdir(),'glide-gptlive-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const adapter=demoAdapter(),inputs=[],run=adapter.provider.run;
  adapter.provider.run=async o=>{inputs.push(o.input);return run(o);};
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker});
  if(connect)await a.connect();
  t.after(()=>a.stop({quiet:true}));
  const ended=[];a.live={end:r=>ended.push(r),note(){},sendText(){}};
  const said=text=>{const e=event('user',text,{origin:'live'});a.record(a.history,e);a.latestMessageId=e.id;};
  return {a,inputs,ended,said};
}
const events=a=>a.history.current.events;
test('engine: a delegated Live task runs with the chat model of the main page, with tools, no extra user line and a spoken summary',async t=>{
  const {a,inputs,said}=await engine(t);
  said('list the files in my folder');
  const users=events(a).filter(e=>e.role==='user').length;
  const spoken=await a.delegateLive('d1',a.live);
  assert.match(spoken,/simulated workspace contains two items/);
  assert.doesNotMatch(spoken,/[*`#]/);
  assert.equal(events(a).filter(e=>e.role==='user').length,users,'no duplicate user line');
  assert.ok(events(a).some(e=>e.role==='tool'),'the PowerShell tool ran');
  assert.ok(events(a).some(e=>e.role==='system'&&e.text==='Live task sent to the chat model '+a.state.model+'.'));
  assert.ok(inputs.length>=2&&inputs.every(i=>i.at(-1).role==='developer'&&/^Mode: Live task\./.test(i.at(-1).content)));
  assert.deepEqual([a.main,a.liveTask],[null,null]);
});
test('engine: a newer Live task aborts the running one and its late result is not used; Stop and the end of Live abort a task',async t=>{
  const {a,said}=await engine(t);
  said('list the files');
  const first=a.delegateLive('d1',a.live);
  await until(()=>events(a).some(e=>e.role==='assistant'),'first task running',3000);
  said('no, list the folder');
  const second=a.delegateLive('d2',a.live);
  assert.equal(await first,'Replaced by a newer request.');
  assert.match(await second,/simulated workspace/);
  assert.ok(events(a).some(e=>e.role==='system'&&/preceding Live task was stopped/.test(e.text)));
  assert.equal(a.main,null);
  said('list the files again');
  const third=a.delegateLive('d3',a.live);
  await sleep(50);assert.ok(a.main?.live);
  a.stop({quiet:true});
  assert.equal(await third,'The task was stopped.');
  await until(()=>a.main===null,'stopped',3000);
  const b=(await engine(t)).a;
  const fourth=b.delegateLive('d4',b.live);
  await sleep(50);
  b.microphone('off');
  assert.equal(await fourth,'The task was stopped.');
  await until(()=>b.main===null,'Live off',3000);
});
test('engine: with no chat model, or the chat model off, the task gets a short spoken reason at once and nothing runs',async t=>{
  const {a}=await engine(t,{connect:false});
  assert.equal(await a.delegateLive('d1',a.live),'No chat model is selected. Choose one on the main page.');
  const b=(await engine(t)).a;
  b.setPicker({models:b.state.models.map(m=>m.id)});
  assert.match(await b.delegateLive('d1',b.live),/^The chat model is off/);
  assert.equal(b.main,null);
  assert.equal(await b.delegateLive('d2',{}),'Live has ended.');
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
test('onWire gets the type names of server events only; a throwing counter does not break the socket',async()=>{
  const seen=[],{ws}=await ready({},{onWire:t=>seen.push(t)});
  const nested={type:'response.event',delegation_id:'d1',event:{type:'response.created'}};
  ws.say(nested);ws.say({type:'session.updated',session:{instructions:'private words'}});ws.fire('message',{data:'{bad'});
  assert.deepEqual(seen,['session.started','response.event','session.updated']);
  const b=await ready({},{onWire:()=>{throw Error('x');}});
  b.ws.say({type:'session.updated'});b.ws.say(nested);
  assert.equal(b.ws.readyState,1,'the socket stays open');
});
