// Model kinds (Phase 1 "Library + Jobs"): every server model gets a type (chat, live, stt, tts) from its API format and name, or from a saved Type.
// Only chat models reach the chat picker, the workers' models tool and the Check; a stale non-chat model id falls back to the first chat model. Offline.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {KINDS,KIND_CHOICES,PRESETS,kindFits,kindsOf,listedFormat,modelKind} from '../app/providers/formats.mjs';
import {ProviderSettings} from '../app/providers/settings.mjs';
import {createRouter} from '../app/providers/router.mjs';
import {createLive} from '../app/live.mjs';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';

const temp=t=>{const dir=mkdtempSync(join(tmpdir(),'gb-kinds-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const fakeStore=()=>({isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from('enc:'+s),decryptString:b=>b.toString().slice(4)});
const store=dir=>new ProviderSettings({file:join(dir,'providers.json'),keyFile:join(dir,'keys.json'),safeStorage:fakeStore()});
const chatgpt={session:async()=>({status:'disconnected',sharing:false}),models:async()=>[],run:async()=>({text:'',calls:[]}),warm:async()=>false};

test('modelKind: Live formats are live; speech names on a chat format are stt or tts; everything else is chat',()=>{
  assert.deepEqual(KINDS,['chat','live','stt','tts']);assert.deepEqual(KIND_CHOICES,['chat','live','stt']);
  const rows=[
    ['gpt-4o','chat','chat'],['claude-x','anthropic','chat'],['gpt-5','responses','chat'],['gpt-realtime','realtime','live'],['gpt-live-1','gpt-live','live'],
    ['gemini-2.5-flash-live','gemini-live','live'],['gpt-4o-transcribe','chat','stt'],['MAI-Transcribe-2-Streaming','chat','stt'],['whisper-1','chat','stt'],
    ['demo-whisper-7','chat','stt'],['nova-3','chat','stt'],['deepgram/nova2','chat','stt'],['my-stt-model','chat','stt'],['azure-asr','responses','stt'],['speech-to-text-1','chat','stt'],
    ['gpt-4o-mini-tts','chat','tts'],['tts-1-hd','chat','tts'],['text-to-speech','chat','tts'],['MAI-Voice-1','chat','tts'],
    ['amazon.nova-pro','chat','chat'],['bestseller','chat','chat'],['gpt-4o-transcribe','realtime','live'],['',undefined,'chat'],[undefined,'chat','chat']
  ];
  for(const [name,format,kind] of rows)assert.equal(modelKind(name,format),kind,String(name)+' '+format);
});

test('modelKind: a saved Type wins only when it fits the format',()=>{
  assert.equal(modelKind('gpt-4o-transcribe','chat','chat'),'chat','the user can say a guessed stt model is chat');
  assert.equal(modelKind('my-model','chat','stt'),'stt');
  assert.equal(modelKind('gpt-4o-mini-tts','chat','stt'),'stt');
  assert.equal(modelKind('my-model','chat','live'),'chat','live needs a Live format');
  assert.equal(modelKind('rt','realtime','chat'),'live','a Live format is never chat');
  assert.equal(modelKind('rt','realtime','live'),'live');
  assert.equal(modelKind('x','chat','tts'),'chat','tts cannot be chosen');
  assert.equal(modelKind('x','chat','nonsense'),'chat');
  assert.deepEqual([kindFits('live','gpt-live'),kindFits('live','chat'),kindFits('stt','responses'),kindFits('chat','gemini-live'),kindFits('tts','chat')],[true,false,true,false,false]);
});

test('kindsOf: per server, saved entries only, with the server default format',()=>{
  const kinds=kindsOf([{id:'az',defaultFormat:'chat',models:{'gpt-4o':{},'gpt-4o-transcribe':{},'gpt-4o-mini-tts':{},rt:{format:'realtime'},odd:{kind:'stt'}}},{id:'g',defaultFormat:'gemini-live',models:{m:{}}},{id:'e',defaultFormat:'chat'}]);
  assert.deepEqual(kinds,{az:{'gpt-4o':'chat','gpt-4o-transcribe':'stt','gpt-4o-mini-tts':'tts',rt:'live',odd:'stt'},g:{m:'live'},e:{}});
});

test('settings: Type is saved only when it is valid and fits the format; addByURL does not keep an old Type',t=>{
  const s=store(temp(t));
  s.save({id:'az',preset:'azure',label:'Az',resource:'r1',defaultFormat:'chat',models:{a:{added:true,kind:'stt'},b:{added:true,kind:'chat'},rt:{added:true,format:'realtime',kind:'live'}}});
  assert.deepEqual([s.get('az').models.a.kind,s.get('az').models.b.kind,s.get('az').models.rt.kind],['stt','chat','live']);
  const base={id:'az',preset:'azure',label:'Az',resource:'r1',defaultFormat:'chat'};
  assert.throws(()=>s.save({...base,models:{a:{kind:'tts'}}}),/chat, live or stt/);
  assert.throws(()=>s.save({...base,models:{a:{kind:'live'}}}),/Live API format/);
  assert.throws(()=>s.save({...base,models:{a:{format:'realtime',kind:'stt'}}}),/chat API format/);
  s.addByURL({url:'wss://r1.openai.azure.com/openai/v1/realtime?model=a',serverId:'az'});
  assert.equal(s.get('az').models.a.kind,undefined,'a new format drops the old Type');
  assert.equal(s.get('az').models.a.format,'realtime');
});

test('router: only chat models reach the model list; Check skips speech models with no request',async t=>{
  const s=store(temp(t)),sent=[];
  s.save({id:'az',preset:'azure',label:'Az',resource:'r1',defaultFormat:'chat',modelMode:'chosen',
    models:{'gpt-4o':{added:true},'gpt-4o-transcribe':{added:true},'MAI-Transcribe-2-Streaming':{added:true},fixed:{added:true,kind:'stt'},'whisper-chat':{added:true,kind:'chat'},rt:{added:true,format:'realtime'}}});
  s.setKey('az','azure-key-12345');
  const fetch=async(url,init)=>{sent.push(JSON.parse(init?.body??'{}').model);return Response.json({id:'x',choices:[{message:{content:'ok'}}]});};
  const router=createRouter({chatgpt,settings:s,fetch});
  const ids=(await router.models()).map(m=>m.id).sort();
  assert.deepEqual(ids,['az/gpt-4o','az/whisper-chat']);
  const all=await router.check('az');
  assert.deepEqual(all.results.map(r=>r.remoteId).sort(),['gpt-4o','rt','whisper-chat'],'speech models are not in the default check');
  const asked=await router.check('az',['gpt-4o-transcribe','gpt-4o-mini-tts']);
  assert.deepEqual(asked.results.map(r=>r.code),['unsupported','unsupported']);
  assert.equal(asked.failed,0,'unsupported is not a failure');
  assert.ok(!sent.includes('gpt-4o-transcribe')&&!sent.includes('gpt-4o-mini-tts'),'no request for a speech model');
});

test('settings: addByURL saves the Type chosen in the form when it fits the format; empty is Auto',t=>{
  const s=store(temp(t)),url='https://r1.openai.azure.com/openai/v1/chat/completions';
  s.addByURL({url,name:'my-dep'});
  const id=s.list()[0].id;
  assert.equal(s.get(id).models['my-dep'].kind,undefined);
  s.addByURL({url,name:'asr-dep',serverId:id,kind:'stt'});
  s.addByURL({url,name:'plain',serverId:id,kind:''});
  assert.deepEqual([s.get(id).models['asr-dep'].kind,s.get(id).models.plain.kind],['stt',undefined]);
  assert.throws(()=>s.addByURL({url,name:'x',serverId:id,kind:'live'}),/Live API format/);
  assert.throws(()=>s.addByURL({url,name:'y',serverId:id,kind:'tts'}),/chat, live or stt/);
  assert.equal(s.addByURL({url:'wss://r1.openai.azure.com/openai/v1/realtime?model=rt',serverId:id,kind:'live'}).providers[0].models.rt.kind,'live');
  assert.ok(!s.get(id).models.x&&!s.get(id).models.y,'a refused Type saves nothing');
});

test('ui.js: the speech name rules are the same as formats.mjs',()=>{
  const ui=readFileSync(new URL('../ui/ui.js',import.meta.url),'utf8'),formats=readFileSync(new URL('../app/providers/formats.mjs',import.meta.url),'utf8');
  const source=(text,re)=>re.exec(text)?.[1];
  assert.equal(source(ui,/const sttName = (\/.+\/i);/),source(formats,/const STT_NAME=(\/.+\/i);/));
  assert.equal(source(ui,/const ttsName = (\/.+\/i);/),source(formats,/const TTS_NAME=(\/.+\/i);/));
  assert.ok(source(ui,/const sttName = (\/.+\/i);/));
  // The speech-to-text models that cannot be used yet (MAI-Transcribe): disabled in both speech lists, never used by Live.
  assert.equal(source(ui,/const sttUnsupported = (\/.+\/i);/),source(formats,/export const STT_UNSUPPORTED=(\/.+\/i);/));
  assert.ok(source(ui,/const sttUnsupported = (\/.+\/i);/));
});

test('settings: a text-to-speech model cannot be saved or added by URL; a saved one is dropped when the file is read',t=>{
  const dir=temp(t),s=store(dir),base={id:'az',preset:'azure',label:'Az',resource:'r1',defaultFormat:'chat'};
  assert.throws(()=>s.save({...base,models:{'gpt-4o-mini-tts':{added:true}}}),/Text-to-speech models are not supported: gpt-4o-mini-tts/);
  assert.throws(()=>s.addByURL({url:'https://r1.openai.azure.com/openai/v1/chat/completions',name:'tts-1-hd'}),/Text-to-speech/);
  assert.equal(s.list().length,0,'nothing was saved');
  assert.equal(s.save({...base,models:{'gpt-4o-mini-tts':{added:true,kind:'chat'}}}).providers[0].models['gpt-4o-mini-tts'].kind,'chat','a saved Type other than tts is kept');
  writeFileSync(join(dir,'providers.json'),JSON.stringify({version:2,providers:[{...base,models:{'gpt-4o':{added:true},'tts-1':{added:true},'MAI-Voice-1':{}}}]}));
  const again=store(dir);
  assert.equal(again.error,'');assert.deepEqual(Object.keys(again.get('az').models),['gpt-4o']);
});

test('router.list: every row has a type badge; a saved Type and a Live hint count',async t=>{
  const s=store(temp(t));
  s.save({id:'oa',preset:'openai',label:'OA',models:{'whisper-1':{kind:'chat'}}});s.setKey('oa','sk-test-key-1234');
  const fetch=async()=>Response.json({data:[{id:'gpt-4o'},{id:'gpt-realtime-1'},{id:'gpt-live-1'},{id:'whisper-1'},{id:'gpt-4o-transcribe'},{id:'tts-1'}]});
  const list=await createRouter({chatgpt,settings:s,fetch}).list('oa');
  assert.deepEqual(list.items.map(i=>[i.remoteId,i.kind]),[['gpt-4o','chat'],['gpt-realtime-1','live'],['gpt-live-1','live'],['whisper-1','chat'],['gpt-4o-transcribe','stt'],['tts-1','tts']]);
  assert.deepEqual(list.items.map(i=>i.format),[undefined,'realtime','gpt-live',undefined,undefined,undefined],'a realtime or gpt-live name gets its Live format; speech names keep the server format');
});

test('listedFormat: a listed Live name gets a Live format only when the server type offers it',()=>{
  const rows=[['gpt-realtime','azure','realtime'],['gpt-4o-mini-realtime-preview','openai','realtime'],['gpt-live-1','azure','gpt-live'],['gpt-live-1','openai','gpt-live'],['gpt-live-1','litellm',undefined],
    ['gpt-realtime','ollama',undefined],['gpt-4o','azure',undefined],['whisper-1','azure',undefined],['gpt-realtime-transcribe','azure',undefined],['realtime-tts','litellm',undefined],[undefined,'azure',undefined]];
  for(const [name,preset,format] of rows)assert.equal(listedFormat(name,PRESETS[preset]),format,String(name)+' '+preset);
});

test('router.list: Azure lists Live and speech-to-text names with a type badge and a fitting format; nothing is filtered',async t=>{
  const s=store(temp(t));
  s.save({id:'az',preset:'azure',label:'Az',resource:'r1',defaultFormat:'chat',models:{saved:{added:true,format:'responses'}}});s.setKey('az','azure-key-12345');
  const no={chat_completion:false};
  const fetch=async()=>Response.json({data:[{id:'gpt-4o',capabilities:{chat_completion:true}},{id:'gpt-realtime',capabilities:no},{id:'gpt-live-1',capabilities:no},{id:'whisper',capabilities:no},{id:'tts-hd',capabilities:no},{id:'saved',capabilities:{chat_completion:true}}]});
  const list=await createRouter({chatgpt,settings:s,fetch}).list('az');
  assert.deepEqual(list.items.map(i=>[i.remoteId,i.chat,i.kind,i.format]),[['gpt-4o',true,'chat',undefined],['gpt-realtime',false,'live','realtime'],['gpt-live-1',false,'live','gpt-live'],
    ['whisper',false,'stt',undefined],['tts-hd',false,'tts',undefined],['saved',true,'chat','responses']]);
});

test('Live: a gpt-live server lists only its Live models; chat and speech-to-text models are not Live choices',t=>{
  const s=store(temp(t));
  s.save({id:'az',preset:'azure',label:'Az',resource:'r1',defaultFormat:'responses',
    models:{'gpt-live-1':{added:true,format:'gpt-live'},'gpt-5':{added:true},'gpt-4o-transcribe':{added:true},odd:{added:true,kind:'stt'},hid:{added:true,hidden:true}}});
  s.setKey('az','azure-key-12345');
  const live=createLive({settings:s,WebSocket:class{},fetch:async()=>Response.json({data:[]})});
  const entry=live.list().find(p=>p.id==='az');
  assert.equal(entry.format,'gpt-live');
  assert.deepEqual(entry.models.map(m=>m.name),['gpt-live-1']);
  assert.ok(!('backends' in entry));
});

test('engine: a saved non-chat model id falls back to the first chat model with no error',async t=>{
  const root=temp(t);
  writeFileSync(join(root,'preferences.json'),JSON.stringify({model:'demo-server/demo-transcribe'}));
  const adapter=demoAdapter(),notes=[];
  const a=new Assistant({root,emit(){},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker});
  a.diagnostics={record(){}};const note=a.note.bind(a);a.note=(text,kind,...rest)=>{notes.push(kind);return note(text,kind,...rest);};
  await a.connect();t.after(()=>a.stop({quiet:true}));
  assert.equal(a.state.model,a.state.models[0].id);assert.equal(a.state.connected,true);
  assert.ok(!notes.includes('error'));
});
