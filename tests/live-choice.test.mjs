// Phase 4 P6: choose the Live model and voice per server, and Azure realtime deployments for Live. Fake settings, socket and fetch only. No network.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createLive,LIVE_FORMATS,OPENAI_VOICES,GEMINI_VOICES} from '../app/live.mjs';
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
test('setOptions saves a realtime transcription model; another format refuses it and a format change drops it',async t=>{
  const {settings,file,live}=rig(t);
  settings.save({...azure,models:{...azure.models,'live-dep':{format:'gpt-live'}}});settings.setKey('az',KEY);
  const saved=()=>JSON.parse(readFileSync(file,'utf8')).providers[0].options.live;
  assert.equal(live.setOptions('az',{model:'rt-prod'}).transcribe,'gpt-4o-mini-transcribe');
  assert.equal(live.setOptions('az',{transcribe:'my-transcribe-dep'}).transcribe,'my-transcribe-dep');
  assert.equal(live.list()[0].transcribe,'my-transcribe-dep');
  assert.deepEqual(saved(),{model:'rt-prod',transcribe:'my-transcribe-dep'});
  assert.throws(()=>live.setOptions('az',{transcribe:'two words'}),/transcription model/);
  // the saved name is sent in session.update
  const a=live.adapter('az'),p=a.connect({model:a.info.model,voice:a.info.voice,transcribe:a.info.transcribe,instructions:'I',tools:[],onEvent:()=>{}});
  const ws=FakeSocket.last;ws.readyState=1;ws.fire('open',{});ws.fire('message',{data:JSON.stringify({type:'session.updated'})});
  await p;
  assert.deepEqual(ws.sent[0].session.audio.input.transcription,{model:'my-transcribe-dep'});
  // gpt-live has no transcription model: the change drops it, and setting one is refused
  const g=live.setOptions('az',{model:'live-dep'});
  assert.deepEqual([g.format,g.transcribe,saved().transcribe],['gpt-live',undefined,undefined]);
  assert.throws(()=>live.setOptions('az',{transcribe:'gpt-4o-transcribe'}),/Only OpenAI Realtime/);
  // the same change may choose the format and the transcription model; null goes back to the default
  assert.equal(live.setOptions('az',{model:'rt-prod',transcribe:'gpt-4o-transcribe'}).transcribe,'gpt-4o-transcribe');
  assert.equal(live.setOptions('az',{transcribe:null}).transcribe,'gpt-4o-mini-transcribe');
  assert.deepEqual(saved(),{model:'rt-prod'});
});
test('the default transcription model is an added (not hidden) model of the same server whose name has "transcribe", else gpt-4o-mini-transcribe',async t=>{
  const {settings,file,live}=rig(t);
  settings.save({...azure,models:{...azure.models,'old-transcribe':{hidden:true},'My-Transcribe':{},'live-dep':{format:'gpt-live'}}});settings.setKey('az',KEY);
  const [v]=live.list();
  assert.deepEqual([v.format,v.transcribe,v.transcribeDefault],['realtime','My-Transcribe','My-Transcribe']);
  // the default is what session.update sends when nothing is chosen
  const a=live.adapter('az'),p=a.connect({model:a.info.model,voice:a.info.voice,transcribe:a.info.transcribe,instructions:'I',tools:[],onEvent:()=>{}});
  const ws=FakeSocket.last;ws.readyState=1;ws.fire('open',{});ws.fire('message',{data:JSON.stringify({type:'session.updated'})});
  await p;
  assert.deepEqual(ws.sent[0].session.audio.input.transcription,{model:'My-Transcribe'});
  assert.equal(live.setOptions('az',{transcribe:'gpt-4o-transcribe'}).transcribe,'gpt-4o-transcribe');
  const back=live.setOptions('az',{transcribe:null});
  assert.deepEqual([back.transcribe,back.transcribeDefault],['My-Transcribe','My-Transcribe']);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).providers[0].options?.live?.transcribe,undefined,'the default is not saved');
  // gpt-live has no transcription model and no default
  const g=live.setOptions('az',{model:'live-dep'});
  assert.deepEqual([g.transcribe,g.transcribeDefault],[undefined,undefined]);
  // a server without such a model keeps the format default
  settings.save({...azure});
  assert.deepEqual([live.list()[0].transcribe,live.list()[0].transcribeDefault],['gpt-4o-mini-transcribe','gpt-4o-mini-transcribe']);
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
test('Use this model: a transcription model that is off is never the default; a saved one that is off is not used',t=>{
  const {settings,live}=rig(t);
  settings.save({...azure,models:{...azure.models,'tr-a-transcribe':{},'tr-b-transcribe':{}}});settings.setKey('az',KEY);
  live.setOptions('az',{model:'rt-prod'});
  assert.equal(live.list()[0].transcribeDefault,'tr-a-transcribe');
  let v=live.list(id=>id==='az/tr-a-transcribe')[0];
  assert.deepEqual([v.transcribeDefault,v.transcribe,v.transcribeOff],['tr-b-transcribe','tr-b-transcribe',undefined]);
  v=live.list(id=>['az/tr-a-transcribe','az/tr-b-transcribe','az/gpt-4o-mini-transcribe'].includes(id))[0];
  assert.deepEqual([v.transcribeDefault,v.transcribe],[undefined,undefined],'every one off: no default, nothing is sent');
  live.setOptions('az',{transcribe:'tr-b-transcribe'});
  v=live.list(id=>id==='az/tr-b-transcribe')[0];
  assert.deepEqual([v.transcribe,v.transcribeOff,v.transcribeDefault],[undefined,'tr-b-transcribe','tr-a-transcribe']);
});
test('engine: an off transcription model is refused in setLive and at start; with none on, Live starts and says your words are not written',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-live-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {settings}=rig(t);
  settings.save(demoLive);settings.setKey('demo-live','demo-live-key-0000');
  const adapter=demoAdapter();
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker,
    live:createLive({settings,WebSocket:DemoRealtimeSocket,fetch:demoFetch(),offline:true})});
  await a.connect();t.after(()=>a.stop({quiet:true}));
  a.setLive({provider:'demo-live'});a.setLive({transcribe:'gpt-4o-transcribe'});
  a.setPicker({models:['demo-live/gpt-4o-transcribe']});
  assert.deepEqual([a.state.liveOptions[0].transcribe,a.state.liveOptions[0].transcribeOff],[undefined,'gpt-4o-transcribe']);
  assert.throws(()=>a.setLive({transcribe:'gpt-4o-transcribe'}),/transcription model is off/);
  assert.throws(()=>a.microphone('live'),/transcription model gpt-4o-transcribe is off/);assert.equal(a.live,null);
  a.setLive({transcribe:''});a.setPicker({models:['demo-live/gpt-4o-mini-transcribe']});
  assert.deepEqual([a.state.liveOptions[0].transcribe,a.state.liveOptions[0].transcribeOff],[undefined,undefined]);
  a.microphone('live');
  assert.equal(a.live.transcribe,undefined,'no off transcription model is sent');
  assert.equal(a.state.notice,'No transcription model is on, so Live does not write your words in the chat.');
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
  assert.deepEqual([a.state.liveOptions[0].transcribe,a.state.liveOptions[0].transcribeDefault],['gpt-4o-mini-transcribe','gpt-4o-mini-transcribe']);
  a.setLive({transcribe:'gpt-4o-transcribe'});
  assert.equal(a.state.liveOptions[0].transcribe,'gpt-4o-transcribe');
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
