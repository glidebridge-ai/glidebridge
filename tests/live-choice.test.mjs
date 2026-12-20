// Phase 4 P6: choose the Live model and voice per server, and Azure realtime deployments for Live. Fake settings, socket and fetch only. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLive,LIVE_FORMATS,LIVE_WHISPER,OPENAI_VOICES,GEMINI_VOICES} from '../app/live.mjs';
import {ProviderSettings} from '../app/providers/settings.mjs';
import {demoSafeStorage,demoLive} from '../app/demo.mjs';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter,DemoRealtimeSocket,demoFetch} from '../app/demo.mjs';

class FakeSocket{
  constructor(url,opts){FakeSocket.last=this;Object.assign(this,{url,opts,sent:[],readyState:0,l:{}});}
  addEventListener(t,f){(this.l[t]??=[]).push(f);}
  fire(t,e){for(const f of this.l[t]??[])f(e);}
  send(x){this.sent.push(JSON.parse(x));}
  close(code){this.readyState=3;this.fire('close',{code});}
}
const KEY='azure-key-12345678';
function rig(t){
  const dir=mkdtempSync(join(tmpdir(),'gb-livechoice-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'p.json'),settings=new ProviderSettings({file,keyFile:join(dir,'k.json'),safeStorage:demoSafeStorage});
  return {settings,file,live:createLive({settings,WebSocket:FakeSocket,fetch:async()=>{throw Error('no network');}})};
}
const azure={id:'az',label:'My Azure',preset:'azure',resource:'contoso-ai',models:{'gpt-5-chat':{},'rt-prod':{format:'realtime'},'rt-old':{format:'realtime',hidden:true}}};

test('the voice lists are the ones from the design',()=>{
  assert.deepEqual(OPENAI_VOICES,['marin','cedar','alloy','ash','ballad','coral','echo','sage','shimmer','verse']);
  assert.deepEqual(GEMINI_VOICES,['Puck','Charon','Kore','Fenrir','Aoede','Leda','Orus','Zephyr']);
  assert.equal(LIVE_FORMATS.realtime.voices,OPENAI_VOICES);assert.equal(LIVE_FORMATS['gemini-live'].voices,GEMINI_VOICES);
});
test('an OpenAI server lists only its added Live models (no preset default); Gemini keeps its default; both list their voices and the real host',t=>{
  const {settings,live}=rig(t);
  settings.save({id:'oa',preset:'openai'});settings.setKey('oa','sk-test-key-123456');
  assert.deepEqual(live.list(),[],'a key but no added Live model: not a Live choice');assert.equal(live.adapter('oa'),null);
  assert.throws(()=>live.setOptions('oa',{voice:'cedar'}),/Choose a provider/);
  settings.save({id:'oa',preset:'openai',models:{'gpt-5':{},'gpt-realtime-2.1':{format:'realtime'}}});
  settings.save({id:'gm',preset:'gemini'});settings.setKey('gm','AIza-test-key-123456');
  const [oa,gm]=live.list();
  assert.deepEqual(oa.models,[{name:'gpt-realtime-2.1',format:'realtime'}]);assert.equal(oa.voices,OPENAI_VOICES);assert.equal(oa.host,'api.openai.com');assert.equal(oa.voice,'marin');
  assert.deepEqual(gm.models,[{name:'gemini-live-1',format:'gemini-live'}]);assert.equal(gm.voices,GEMINI_VOICES);assert.equal(gm.host,'generativelanguage.googleapis.com');assert.equal(gm.voice,'Puck');
});
test('an Azure server is usable only with a Live entry; the list holds only its Live entries; the host is the resource host',t=>{
  const {settings,live}=rig(t);
  settings.save({id:'az',label:'My Azure',preset:'azure',resource:'contoso-ai',models:{'gpt-5-chat':{}}});settings.setKey('az',KEY);
  assert.deepEqual(live.list(),[]);assert.equal(live.adapter('az'),null);
  settings.save({...azure});
  const [v]=live.list();
  assert.equal(v.model,'rt-prod');assert.equal(v.format,'realtime');assert.deepEqual(v.models,[{name:'rt-prod',format:'realtime'}]);
  assert.equal(v.host,'contoso-ai.openai.azure.com');assert.equal(v.voices,OPENAI_VOICES);
});
test('setOptions saves a listed model and a voice, refuses a bad voice or a model with no Live format, and never touches the key',t=>{
  const {settings,file,live}=rig(t);
  settings.save({...azure,models:{...azure.models,'rt-two':{format:'realtime'}}});settings.setKey('az',KEY);
  assert.equal(live.setOptions('az',{model:'rt-two'}).model,'rt-two');
  assert.equal(live.setOptions('az',{voice:'cedar'}).voice,'cedar');
  assert.throws(()=>live.setOptions('az',{voice:'bad voice!'}),/voice/i);
  assert.throws(()=>live.setOptions('az',{voice:5}),/not valid/);
  assert.throws(()=>live.setOptions('az',{model:'unknown-deployment'}),/no Live format/);
  assert.throws(()=>live.setOptions('az',{model:'rt-old'}),/not an added Live model/,'a hidden (removed) entry is refused');
  assert.throws(()=>live.setOptions('az',{model:'two words'}),/model/i);
  assert.throws(()=>live.setOptions('nope',{voice:'cedar'}),/Choose a provider/);
  const saved=JSON.parse(readFileSync(file,'utf8')).providers[0];
  assert.deepEqual(saved.options.live,{model:'rt-two',voice:'cedar'});
  assert.ok(settings.hasKey('az'));assert.doesNotMatch(readFileSync(file,'utf8'),/azure-key/);
  assert.equal(live.setOptions('az',{voice:null}).voice,'marin');
});
test('a typed model that is not added is refused, even on OpenAI; a saved one (typed earlier) is modelMissing and never connects',async t=>{
  const {settings,file,live}=rig(t);
  settings.save({id:'oa',preset:'openai',models:{'gpt-realtime-2.1':{format:'realtime'}}});settings.setKey('oa','sk-test-key-123456');
  assert.throws(()=>live.setOptions('oa',{model:'gpt-realtime-mini'}),/not an added Live model/);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).providers[0].options?.live?.model,undefined);
  settings.save({id:'oa',preset:'openai',models:{'gpt-realtime-2.1':{format:'realtime'}},options:{live:{model:'gpt-realtime-mini'}}});
  const [v]=live.list();
  assert.deepEqual([v.model,v.format,v.modelMissing,v.modelOff,v.models.map(m=>m.name)],['gpt-realtime-mini','realtime',true,undefined,['gpt-realtime-2.1']]);
  assert.throws(()=>live.adapter('oa').connect({model:v.model,instructions:'I',tools:[],onEvent:()=>{}}),/not added/);
  // Gemini: the preset default counts as added; another name is refused
  settings.save({id:'gm',preset:'gemini'});settings.setKey('gm','AIza-test-key-123456');
  assert.equal(live.setOptions('gm',{model:'gemini-live-1'}).model,'gemini-live-1');
  assert.throws(()=>live.setOptions('gm',{model:'gemini-other'}),/not an added Live model/);
});
test('realtime transcription: the choices are the speech-to-text models of the same server and Whisper on this PC; other names are refused; a format change drops it',async t=>{
  const {settings,file,live}=rig(t);
  settings.save({...azure,models:{...azure.models,'my-transcribe-dep':{},'live-dep':{format:'gpt-live'}}});settings.setKey('az',KEY);
  const saved=()=>JSON.parse(readFileSync(file,'utf8')).providers[0].options.live;
  const v=live.setOptions('az',{model:'rt-prod'});
  assert.deepEqual([v.transcribe,v.transcribeChosen,v.transcribeModels,v.transcribeOffModels],['my-transcribe-dep',undefined,['my-transcribe-dep'],[]]);
  assert.equal(live.setOptions('az',{transcribe:LIVE_WHISPER}).transcribe,LIVE_WHISPER);
  assert.deepEqual(saved(),{model:'rt-prod',transcribe:LIVE_WHISPER});
  assert.equal(live.setOptions('az',{transcribe:'my-transcribe-dep'}).transcribe,'my-transcribe-dep');
  for(const name of ['gpt-4o-transcribe','gpt-5-chat','rt-prod'])assert.throws(()=>live.setOptions('az',{transcribe:name}),/not a speech-to-text model of this server/,name+' is not a speech-to-text model of this server');
  assert.throws(()=>live.setOptions('az',{transcribe:'two words'}),/transcription model/);
  assert.equal(saved().transcribe,'my-transcribe-dep');
  // the saved server model is sent in session.update
  const a=live.adapter('az'),p=a.connect({model:a.info.model,voice:a.info.voice,transcribe:a.info.transcribe,instructions:'I',tools:[],onEvent:()=>{}});
  const ws=FakeSocket.last;ws.readyState=1;ws.fire('open',{});ws.fire('message',{data:JSON.stringify({type:'session.updated'})});
  await p;
  assert.deepEqual(ws.sent[0].session.audio.input.transcription,{model:'my-transcribe-dep'});
  // gpt-live writes the words on the server: the change drops the choice, and setting one is refused
  const g=live.setOptions('az',{model:'live-dep'});
  assert.deepEqual([g.format,g.transcribe,g.transcribeModels,saved().transcribe],['gpt-live',undefined,undefined,undefined]);
  assert.throws(()=>live.setOptions('az',{transcribe:LIVE_WHISPER}),/Only OpenAI Realtime/);
  // the same change may choose the format and Whisper; null goes back to the default
  assert.equal(live.setOptions('az',{model:'rt-prod',transcribe:LIVE_WHISPER}).transcribe,LIVE_WHISPER);
  assert.equal(live.setOptions('az',{transcribe:null}).transcribe,'my-transcribe-dep');
  assert.deepEqual(saved(),{model:'rt-prod'});
});
test('realtime transcription: a MAI-Transcribe model is listed but never used (not as the first one, not when saved) and cannot be chosen',t=>{
  const {settings,live}=rig(t);
  const pick=v=>[v.transcribe,v.transcribeChosen,v.transcribeModels];
  settings.save({...azure,models:{...azure.models,'MAI-Transcribe-2-Streaming':{}}});settings.setKey('az',KEY);
  assert.deepEqual(pick(live.list()[0]),[LIVE_WHISPER,undefined,['MAI-Transcribe-2-Streaming']],'only MAI on the server: Whisper on this PC');
  settings.save({...azure,models:{...azure.models,'MAI-Transcribe-2-Streaming':{},'gpt-4o-transcribe':{}}});
  assert.deepEqual(pick(live.list()[0]),['gpt-4o-transcribe',undefined,['MAI-Transcribe-2-Streaming','gpt-4o-transcribe']],'nothing saved: the first one that can be used, not MAI');
  assert.throws(()=>live.setOptions('az',{transcribe:'MAI-Transcribe-2-Streaming'}),/not supported yet/);
  settings.save({...azure,models:{...azure.models,'MAI-Transcribe-2-Streaming':{},'gpt-4o-transcribe':{}},options:{live:{transcribe:'MAI-Transcribe-2-Streaming'}}});
  assert.deepEqual(pick(live.list()[0]),[LIVE_WHISPER,'MAI-Transcribe-2-Streaming',['MAI-Transcribe-2-Streaming','gpt-4o-transcribe']],'saved earlier: Whisper on this PC, never another server model');
});
test('realtime transcription: nothing saved uses the first speech-to-text model that is on, else Whisper; a saved one that is off, removed or not speech-to-text is never used (Whisper is)',async t=>{
  const {settings,live}=rig(t);
  settings.save({...azure,models:{...azure.models,'old-transcribe':{hidden:true},'tr-a-transcribe':{},'tr-b-transcribe':{}}});settings.setKey('az',KEY);
  const pick=v=>[v.transcribe,v.transcribeChosen,v.transcribeModels,v.transcribeOffModels];
  assert.deepEqual(pick(live.list()[0]),['tr-a-transcribe',undefined,['tr-a-transcribe','tr-b-transcribe'],[]],'a hidden (removed) model is not a choice');
  assert.deepEqual(pick(live.list(id=>id==='az/tr-a-transcribe')[0]),['tr-b-transcribe',undefined,['tr-b-transcribe'],['tr-a-transcribe']]);
  const allOff=id=>['az/tr-a-transcribe','az/tr-b-transcribe'].includes(id);
  assert.deepEqual(pick(live.list(allOff)[0]),[LIVE_WHISPER,undefined,[],['tr-a-transcribe','tr-b-transcribe']],'every one off: Whisper on this PC');
  // Whisper on this PC: session.update has no transcription (the session passes no name)
  const a=live.adapter('az'),p=a.connect({model:a.info.model,voice:a.info.voice,instructions:'I',tools:[],onEvent:()=>{}});
  const ws=FakeSocket.last;ws.readyState=1;ws.fire('open',{});ws.fire('message',{data:JSON.stringify({type:'session.updated'})});
  await p;
  assert.equal(ws.sent[0].session.audio.input.transcription,undefined);
  // saved and off: Whisper, never another server model
  live.setOptions('az',{transcribe:'tr-b-transcribe'});
  assert.deepEqual(pick(live.list(id=>id==='az/tr-b-transcribe')[0]),[LIVE_WHISPER,'tr-b-transcribe',['tr-a-transcribe'],['tr-b-transcribe']]);
  // saved and removed (hidden), or saved and not speech-to-text
  settings.save({...azure,models:{...azure.models,'tr-b-transcribe':{hidden:true}},options:{live:{transcribe:'tr-b-transcribe'}}});
  assert.deepEqual(pick(live.list()[0]),[LIVE_WHISPER,'tr-b-transcribe',[],[]]);
  settings.save({...azure,options:{live:{transcribe:'gpt-5-chat'}}});
  assert.deepEqual(pick(live.list()[0]),[LIVE_WHISPER,'gpt-5-chat',[],[]]);
  // gpt-live has no transcription choice
  settings.save({...azure,models:{...azure.models,'live-dep':{format:'gpt-live'},'tr-a-transcribe':{}},options:{live:{model:'live-dep'}}});
  assert.deepEqual(pick(live.list()[0]),[undefined,undefined,undefined,undefined]);
});
test('Azure realtime: the socket address and the api-key header come from the resource; the key is not in the address',async t=>{
  const {settings,live}=rig(t);
  settings.save({...azure});settings.setKey('az',KEY);
  const a=live.adapter('az'),p=a.connect({model:a.info.model,voice:a.info.voice,instructions:'I',tools:[],onEvent:()=>{}});
  const ws=FakeSocket.last;ws.readyState=1;ws.fire('open',{});ws.fire('message',{data:JSON.stringify({type:'session.updated'})});
  await p;
  assert.equal(ws.url,'wss://contoso-ai.openai.azure.com/openai/v1/realtime?model=rt-prod');
  assert.equal(ws.opts.headers['api-key'],KEY);assert.equal(ws.opts.headers.authorization,undefined);
  assert.doesNotMatch(ws.url,/azure-key/);
});
test('Azure realtime Check opens a session without audio and closes it; the key header is api-key',async t=>{
  const {settings,live}=rig(t);
  settings.save({...azure});settings.setKey('az',KEY);
  const p=live.check('az','rt-prod','realtime');
  const ws=FakeSocket.last;ws.readyState=1;ws.fire('open',{});ws.fire('message',{data:JSON.stringify({type:'session.updated'})});
  assert.deepEqual(await p,{code:'works'});
  assert.deepEqual(ws.sent.map(m=>m.type),['session.update']);assert.equal(ws.opts.headers['api-key'],KEY);
});
test('engine: setLive takes Whisper on this PC or a speech-to-text model of the server that is on; a saved one that is off starts with Whisper and a note',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-live-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {settings}=rig(t);
  settings.save(demoLive);settings.setKey('demo-live','demo-live-key-0000');
  const adapter=demoAdapter();
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,
    live:createLive({settings,WebSocket:DemoRealtimeSocket,fetch:demoFetch(),offline:true})});
  await a.connect();t.after(()=>a.stop({quiet:true}));
  a.setLive({provider:'demo-live'});
  a.setLive({transcribe:'gpt-4o-transcribe'});
  a.setPicker({models:['demo-live/gpt-4o-transcribe']});
  const o=a.state.liveOptions[0];
  assert.deepEqual([o.transcribe,o.transcribeChosen,o.transcribeModels,o.transcribeOffModels],[LIVE_WHISPER,'gpt-4o-transcribe',['gpt-4o-mini-transcribe'],['gpt-4o-transcribe']]);
  assert.throws(()=>a.setLive({transcribe:'gpt-4o-transcribe'}),/transcription model is off/);
  assert.throws(()=>a.setLive({transcribe:'whisper-typed'}),/not a speech-to-text model of this server/);
  a.microphone('live');
  assert.equal(a.live.transcribe,undefined,'Whisper on this PC: no transcription request');
  assert.equal(a.live.words.model,null,'Whisper base (Speech-to-text is not turbo)');assert.equal(typeof a.live.words.culture,'string');
  assert.equal(a.state.notice,'Transcription model gpt-4o-transcribe is not on, so Whisper on this PC writes your words.');
  a.microphone('off');
  // an on server model: sent by name, Whisper is not used
  a.setLive({transcribe:'gpt-4o-mini-transcribe'});
  a.microphone('live');
  assert.deepEqual([a.live.transcribe,a.live.words],['gpt-4o-mini-transcribe',null]);
  a.microphone('off');
  // Whisper chosen: no note
  a.setLive({transcribe:LIVE_WHISPER});a.state.notice=null;
  a.microphone('live');
  assert.deepEqual([a.live.transcribe,a.live.words.model,a.state.notice],[undefined,null,null]);
  a.stop({quiet:true});
});
test('engine: setLive changes the model and voice of the chosen provider only while the microphone is off; a bad name is refused',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-live-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {settings,live}=rig(t);
  settings.save({...demoLive,models:{...demoLive.models,'gpt-realtime-mini':{format:'realtime'}}});settings.setKey('demo-live','demo-live-key-0000');
  const adapter=demoAdapter();
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,
    live:createLive({settings,WebSocket:DemoRealtimeSocket,fetch:demoFetch(),offline:true})});
  await a.connect();t.after(()=>a.stop({quiet:true}));
  assert.throws(()=>a.setLive({voice:'cedar'}),/Choose a Live provider first/);
  a.setLive({provider:'demo-live'});
  const o=a.state.liveOptions[0];
  assert.deepEqual([o.model,o.voice,o.host,o.models.map(m=>m.name),o.voices.length],['gpt-realtime-2.1','marin',null,['gpt-realtime-2.1','gpt-realtime-mini'],10]);
  a.setLive({voice:'cedar'});
  assert.equal(a.state.liveOptions[0].voice,'cedar');
  assert.throws(()=>a.setLive({voice:'bad voice!'}),/short name/);
  assert.equal(a.state.liveOptions[0].voice,'cedar');
  a.setLive({provider:'demo-live',model:'gpt-realtime-mini'});
  assert.equal(a.state.liveOptions[0].model,'gpt-realtime-mini');
  assert.deepEqual([a.state.liveOptions[0].transcribe,a.state.liveOptions[0].transcribeModels],['gpt-4o-mini-transcribe',['gpt-4o-mini-transcribe','gpt-4o-transcribe']]);
  a.setLive({transcribe:'gpt-4o-transcribe'});
  assert.equal(a.state.liveOptions[0].transcribe,'gpt-4o-transcribe');
  a.setLive({transcribe:LIVE_WHISPER});
  assert.equal(a.state.liveOptions[0].transcribe,LIVE_WHISPER);
  assert.throws(()=>a.setLive({transcribe:'two words'}),/transcription model/);
  assert.throws(()=>a.setLive({model:'gpt-realtime-typed'}),/not an added Live model/);
  assert.equal(a.state.liveOptions[0].model,'gpt-realtime-mini');
  a.microphone('live');
  assert.throws(()=>a.setLive({voice:'ash'}),/Turn the microphone off/);
});
test('engine: a saved Live model that is not added is shown as missing and Live refuses to start (no switch to another model)',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-live-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {settings}=rig(t);
  settings.save({...demoLive,options:{live:{model:'gpt-realtime-typed'}}});settings.setKey('demo-live','demo-live-key-0000');
  const adapter=demoAdapter();
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,
    live:createLive({settings,WebSocket:DemoRealtimeSocket,fetch:demoFetch(),offline:true})});
  await a.connect();t.after(()=>a.stop({quiet:true}));
  a.setLive({provider:'demo-live'});
  const o=a.state.liveOptions[0];
  assert.deepEqual([o.model,o.modelMissing,o.modelOff,o.models.map(m=>m.name)],['gpt-realtime-typed',true,undefined,['gpt-realtime-2.1']]);
  assert.throws(()=>a.microphone('live'),/Live voice model gpt-realtime-typed is not added/);assert.equal(a.live,null);
  a.setLive({model:'gpt-realtime-2.1'});
  assert.equal(a.state.liveOptions[0].modelMissing,undefined);
});
