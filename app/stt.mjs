import {existsSync,readFileSync} from 'node:fs';
import {endpoint,keyHeaders} from './providers/common.mjs';
import {LANGUAGE,checkCount,validId,validLabel,validateAddress,validateServer} from './providers/settings.mjs';
import {PRESETS,STT_FORMATS,STT_UNSUPPORTED,azureBase,azureResource,baseFor,headerFor,modelKind,viewFor} from './providers/formats.mjs';
import {atomic} from './history.mjs';
import {wav} from './voice.mjs';

// Speech-to-text (#25, Phase 2). On-device Whisper stays the default (id 'whisper'); nothing is sent anywhere unless the user adds a speech-to-text model to a server and selects it.
// A speech-to-text model is a model of a normal server (Models & servers, providers.json): its API format is Audio transcriptions (OpenAI-compatible POST {base}/audio/transcriptions) or Deepgram (/v1/listen).
// The old separate store (stt-providers.json, account/stt-keys.json) is read only to migrate it once (migrateSttServers), and used as before only when that migration failed.
export const WHISPER_ID='whisper';
export const STT_KINDS=Object.freeze({
  'stt-openai':{name:'OpenAI-compatible server',model:'whisper-1'},
  'stt-deepgram':{name:'Deepgram',model:'nova-3',base:'https://api.deepgram.com/v1'}
});
const fail=message=>{throw Error(message);};
// Half a second of 16 kHz 16-bit silence: the Check and Test audio, so no microphone is needed.
const SILENCE=Buffer.alloc(16000);

// Errors carry our own text and one of the diagnostic codes; a server message can echo the request, so it is never passed on.
export class SttError extends Error {
  constructor(code,message,{status}={}){
    super(message);this.name='SttError';this.code=code;this.stt=true;
    if(status!==undefined)this.status=status;
  }
}
// MAI-Transcribe on Azure is not an audio transcriptions model: MAI-Transcribe-2 uses the Azure Speech fast transcription API, and
// MAI-Transcribe-2-Streaming a Realtime WebSocket (/mai/v1/realtime). Neither is supported yet, so a 404 for such a name says so.
const MAI_NOTE=' MAI-Transcribe models on Azure use the Azure Speech API, which Glidebridge does not support yet.';
function statusError(status,label,model){
  if(status===401||status===403)return new SttError('auth',label+' refused the audio. Check the key and access rights.',{status});
  if(status===429)return new SttError('rate-limit',label+' is rate limiting requests. Try again later.',{status});
  if(status>=500)return new SttError('unavailable',label+' had a server error.',{status});
  // 404: the model (an Azure deployment) or the speech endpoint is not on the server. The model name is ours (saved), never server text.
  if(status===404)return new SttError('bad-response','The model "'+model+'" was not found on '+label+' (HTTP 404). Check that it is deployed there and takes audio files.'+(STT_UNSUPPORTED.test(model)?MAI_NOTE:''),{status});
  return new SttError('bad-response',label+' rejected the audio for "'+model+'" (HTTP '+status+').',{status});
}
function netError(err,signal,guard,label){
  if(err instanceof SttError)return err;
  if(signal?.aborted)return new SttError('aborted','Speech recognition was cancelled.');
  if(guard?.aborted)return new SttError('timeout',label+' did not answer in time.');
  return new SttError('network','Could not reach '+label+'.');
}
// One request: no redirects (a redirect could forward the audio), no retries, a 30 s deadline, and the caller's signal aborts the fetch.
async function post({fetch,url,headers,body,signal,label,model,timeout=30000}){
  const guard=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(timeout)]);
  let res;
  try{res=await fetch(url,{method:'POST',redirect:'error',signal:guard,headers,body});}
  catch(err){throw netError(err,signal,guard,label);}
  if(!res.ok){
    try{await res.body?.cancel();}catch{}
    throw statusError(res.status,label,model);
  }
  try{
    const text=await res.text();
    if(text.length>1_000_000)throw 0;
    return JSON.parse(text);
  }catch(err){
    if(signal?.aborted||guard.aborted)throw netError(err,signal,guard,label);
    throw new SttError('bad-response',label+' sent an answer that could not be read.');
  }
}
const clean=text=>String(text).replace(/[\u0000-\u001f\u007f]+/g,' ').replace(/\s+/g,' ').trim().slice(0,2000);
const address=(config,path,label)=>{
  try{return endpoint(config,path);}
  catch{throw new SttError('bad-response','The address of '+label+' is not valid.');}
};
const keyOf=(config,getKey,label)=>{
  if(config.auth!=='key')return undefined;
  let key;
  try{key=getKey();}catch{throw new SttError('auth','Windows credential encryption is unavailable.');}
  if(config.auth==='key'&&!key)throw new SttError('auth','No key is saved for '+label+'.');
  return key;
};

// OpenAI-compatible POST {base}/audio/transcriptions (multipart: file, model, optional language, response_format=json) → {text}.
export function createOpenAiStt({config,getKey=()=>undefined,fetch=globalThis.fetch}){
  const label=config.label||config.id;
  return {async transcribe(pcm,{signal,language}={}){
    const key=keyOf(config,getKey,label),url=address(config,'/audio/transcriptions',label);
    const form=new FormData();
    form.append('file',new Blob([wav(pcm)],{type:'audio/wav'}),'speech.wav');
    form.append('model',config.model);
    const lang=config.language||(language&&language!=='auto'?language:'');
    if(lang)form.append('language',lang);
    form.append('response_format','json');
    // The key header of the server (Bearer by default; api-key for Azure).
    const data=await post({fetch,url,signal,label,model:config.model,headers:{accept:'application/json',...(key?keyHeaders(config.headerStyle,key):{})},body:form});
    if(typeof data?.text!=='string')throw new SttError('bad-response',label+' sent an answer without text.');
    return clean(data.text);
  }};
}
// Deepgram POST /v1/listen (raw WAV body, Token auth) → results.channels[0].alternatives[0].transcript.
export function createDeepgram({config,getKey=()=>undefined,fetch=globalThis.fetch}){
  const label=config.label||config.id;
  return {async transcribe(pcm,{signal,language}={}){
    const key=keyOf(config,getKey,label);
    const lang=config.language||(language&&language!=='auto'?language:'');
    const url=address(config,'/listen?model='+encodeURIComponent(config.model)+'&smart_format=true'+(lang?'&language='+encodeURIComponent(lang):''),label);
    const data=await post({fetch,url,signal,label,model:config.model,headers:{accept:'application/json','content-type':'audio/wav',authorization:'Token '+key},body:wav(pcm)});
    const alternative=data?.results?.channels?.[0]?.alternatives?.[0];
    if(typeof alternative?.transcript!=='string')throw new SttError('bad-response',label+' sent an answer without text.');
    return clean(alternative.transcript);
  }};
}

// The old speech server file (stt-providers.json): read only for the migration and for the fallback after a failed migration.
export function validateStt(input,existing=[]){
  input!==null&&typeof input==='object'&&!Array.isArray(input)||fail('The speech server settings are not valid.');
  const kind=STT_KINDS[input.kind]??fail('This speech server type is not supported.');
  input.id===WHISPER_ID&&fail('The ID "whisper" is used for on-device Whisper.');
  const id=validId(input.id),label=validLabel(input.label,id);
  const address=validateAddress({baseURL:input.baseURL,auth:input.auth,remote:input.remote,fixed:kind.base});
  checkCount(existing,id,8);
  const enabled=input.enabled===undefined?true:typeof input.enabled==='boolean'?input.enabled:fail('A setting must be true or false.');
  const model=input.model===undefined||input.model===''?kind.model:typeof input.model==='string'&&/^[\x21-\x7e]{1,100}$/.test(input.model)?input.model:fail('The model name is 1 to 100 characters, with no spaces.');
  const language=input.language===undefined||input.language===null||input.language===''?undefined:
    typeof input.language==='string'&&LANGUAGE.test(input.language)?input.language:fail('The language is a short code such as en or fa.');
  return {id,kind:input.kind,label,baseURL:address.baseURL,auth:address.auth,remote:address.remote,enabled,options:{},models:{},model,...(language?{language}:{})};
}

// The speech-to-text API format of one saved model, or null: its own format when that is a speech-to-text format,
// else (a model whose type is Speech-to-text, for example gpt-4o-transcribe on a chat format) the first speech-to-text format of its server type.
export function sttFormatOf(server,name){
  const preset=PRESETS[server?.preset],entry=server?.models?.[name];
  if(!preset||!entry||entry.hidden)return null;
  const format=entry.format??server.defaultFormat;
  if(STT_FORMATS.has(format))return preset.formats.includes(format)?format:null;
  if(modelKind(name,format,entry.kind)!=='stt')return null;
  return preset.formats.find(f=>STT_FORMATS.has(f))??null;
}
const adapterOf=(format,config,getKey,fetch)=>(format==='deepgram'||config.kind==='stt-deepgram'?createDeepgram:createOpenAiStt)({config,getKey,fetch});

// What the engine, the router (Check, Test) and the settings screen use. `settings` is the model server store (providers.json and its key store).
// `legacy` (the old store) is given only when the migration failed; `renamed` maps an old speech server id to its new `serverId/model` reference.
export function createStt({settings,legacy=null,renamed={},fetch=globalThis.fetch}){
  const ready=p=>p.enabled&&(p.auth!=='key'||settings.hasKey(p.id));
  const config=(p,name,format)=>{const entry=p.models[name]??{};return {...viewFor(p,format),label:p.label,model:name,...(entry.language?{language:entry.language}:{})};};
  const make=(p,name,format)=>adapterOf(format,config(p,name,format),()=>settings.getKey(p.id),fetch);
  const models=()=>settings.list().filter(ready).flatMap(p=>Object.keys(p.models).map(name=>({p,name,format:sttFormatOf(p,name)})).filter(m=>m.format));
  return {
    // The Speech-to-text choices after On-device Whisper: every speech-to-text model on an enabled server that has its key ("model · server").
    options:()=>[...models().map(({p,name})=>({id:p.id+'/'+name,label:(p.models[name].label??name)+' · '+p.label})),
      ...(legacy?legacy.list().filter(p=>p.enabled).map(p=>({id:p.id,label:p.label+' (old speech server)'})):[])],
    renamed:id=>typeof id==='string'&&!id.includes('/')&&Object.hasOwn(renamed,id)?renamed[id]:id,
    // `ref` is `serverId/model` (the server id has no "/"; the model name may have one), or an old speech server id after a failed migration.
    transcriber(ref){
      if(typeof ref!=='string')return null;
      const at=ref.indexOf('/');
      if(at<0){
        const old=legacy?.get(ref);
        if(!old?.enabled)return null;
        const adapter=adapterOf(null,old,()=>legacy.getKey(old.id),fetch);
        return {id:ref,kind:old.kind,label:old.label,transcribe:(pcm,options)=>adapter.transcribe(pcm,options)};
      }
      const p=settings.get(ref.slice(0,at)),name=ref.slice(at+1),format=p&&ready(p)?sttFormatOf(p,name):null;
      if(!format)return null;
      const adapter=make(p,name,format);
      return {id:ref,kind:format==='deepgram'?'stt-deepgram':'stt-openai',label:name+' · '+p.label,transcribe:(pcm,options)=>adapter.transcribe(pcm,options)};
    },
    // Check model (router.check): the same silent request. Our own result codes only; a cancel is passed on.
    async check(id,name,{signal}={}){
      const p=settings.get(id),format=p&&sttFormatOf(p,name);
      if(!format)return {code:'no-format'};
      try{await make(p,name,format).transcribe(SILENCE,{signal});return {code:'works'};}
      catch(err){
        if(signal?.aborted||err?.code==='aborted')throw err;
        const status=err?.status;
        return {code:err?.code==='auth'?'auth':err?.code==='rate-limit'?'rate-limit':status===404?'not-deployed':'error',...(status?{status}:{})};
      }
    },
    // "Test connection" of a server with no chat format (Deepgram): half a second of silence to its first speech-to-text model, or the preset's default model. Any valid answer counts, even an empty transcript.
    async test(id,{signal}={}){
      const p=settings.get(id);
      if(!p)throw Error('That provider does not exist.');
      const preset=PRESETS[p.preset],name=Object.keys(p.models).find(n=>sttFormatOf(p,n))??preset?.sttModel;
      const format=name&&(sttFormatOf(p,name)??preset?.formats.find(f=>STT_FORMATS.has(f)));
      if(!format)throw Error('Add a speech-to-text model to this server first.');
      await make(p,name,format).transcribe(SILENCE,{signal});
      return {ok:true,model:name};
    }
  };
}

// One-time move of the old speech servers into providers.json (Phase 2). Nothing is changed in the old files.
// Each old server becomes a server of the matching type with its model as a speech-to-text model, or joins a saved server with the same address, key header and key.
// Keys move from the old key store to the provider key store (both encrypted by safeStorage; a key is never logged or returned). On any error nothing is kept and the error is thrown.
// Returns {map:{oldId:'serverId/model'}} (from the marker when it already ran), plus the counts when it ran now (`fresh`).
export const MIGRATION_MARKER='stt-migration.json';
// The server type an old speech server becomes. Only an exact vendor address becomes that vendor; anything else is Other with the same address, so the requests stay the same.
function targetOf(old){
  if(old.kind==='stt-deepgram')return {preset:'deepgram',format:'deepgram'};
  if(old.auth==='key'){
    const host=new URL(old.baseURL).hostname,resource=/\.openai\.azure\.com$/.test(host)?azureResource(host):null;
    if(resource&&old.baseURL===azureBase(resource,'transcriptions'))return {preset:'azure',resource,format:'transcriptions'};
    for(const preset of ['openai','groq'])if(old.baseURL===PRESETS[preset].base)return {preset,format:'transcriptions'};
  }
  return {preset:'other',format:'transcriptions'};
}
export function migrateSttServers({legacy,settings,marker}){
  if(existsSync(marker)){
    let data=null;
    try{data=JSON.parse(readFileSync(marker,'utf8'));}catch{/* An unreadable marker still means: done once. */}
    const map=data?.map!==null&&typeof data?.map==='object'?Object.fromEntries(Object.entries(data.map).filter(([k,v])=>typeof v==='string'&&/^[a-z0-9-]{1,32}$/.test(k))):{};
    return {map};
  }
  if(!existsSync(legacy.file))return {map:{}};
  legacy.error&&fail('The old speech servers could not be read.');
  // An unreadable providers.json is never written over.
  settings.error&&fail('The model servers could not be read.');
  const before=settings.list(),keysBefore=settings.readKeys();
  let next=settings.list();
  const pending=new Map(),map={},taken=new Set(next.map(p=>p.id));
  let servers=0,merged=0,noKey=0;
  const keyOf=p=>pending.has(p.id)?pending.get(p.id):before.some(b=>b.id===p.id)?settings.getKey(p.id):undefined;
  const put=server=>{const clean=validateServer(server,next),at=next.findIndex(p=>p.id===clean.id);next=at<0?[...next,clean]:next.map((p,i)=>i===at?clean:p);return clean;};
  for(const old of legacy.list()){
    const key=old.auth==='key'?legacy.getKey(old.id):undefined,target=targetOf(old),format=target.format,name=old.model;
    const shape={...target,auth:old.auth,headerStyle:'auto'},header=headerFor(shape,format),entry={added:true,...(old.language?{language:old.language}:{})};
    // The same address, key header and key (or both without a key): the model joins that server.
    const same=old.auth==='key'&&key===undefined?undefined:next.find(p=>PRESETS[p.preset]?.formats.includes(format)&&baseFor(p,format)===old.baseURL&&headerFor(p,format)===header&&p.auth===old.auth&&(old.auth!=='key'||keyOf(p)===key));
    let id;
    if(same){
      id=same.id;
      if(sttFormatOf(same,name)!==format){
        const {hidden:_h,kind:_k,format:_f,...rest}=same.models[name]??{};
        put({...same,models:{...same.models,[name]:{...rest,...entry,...(format!==same.defaultFormat?{format}:{})}}});
      }
      merged++;
    }else{
      const base=old.id.slice(0,29);
      id=old.id;
      for(let i=2;taken.has(id);i++)id=base+'-'+i;
      const fixed=target.preset!=='other',defaultFormat=target.preset==='other'?'chat':PRESETS[target.preset].formats[0];
      const made=put({id,label:old.label,preset:target.preset,...(target.resource?{resource:target.resource}:{}),...(fixed?{}:{baseURL:old.baseURL,auth:old.auth,remote:old.remote}),
        enabled:old.enabled,defaultFormat,modelMode:'chosen',models:{[name]:{...entry,...(format!==defaultFormat?{format}:{})}}});
      taken.add(id);
      if(key!==undefined)pending.set(id,key);else if(made.auth==='key')noKey++;
      servers++;
    }
    map[old.id]=id+'/'+name;
  }
  // Encrypt before anything is written, so a missing safeStorage changes nothing.
  const sealed={};
  for(const [id,key] of pending){
    settings.safeStorage?.isEncryptionAvailable?.()||fail('Windows credential encryption is unavailable.');
    sealed[id]=Buffer.from(settings.safeStorage.encryptString(key)).toString('base64');
  }
  try{
    if(servers||merged)settings.writeProviders(next);
    if(pending.size)settings.writeKeys({...keysBefore,...sealed});
    atomic(marker,{version:1,map,servers,merged,noKey});
  }catch(err){
    try{settings.writeProviders(before);settings.writeKeys(keysBefore);}catch{/* The old store still works; the next start tries again. */}
    throw err;
  }
  return {map,fresh:true,servers,merged,noKey};
}
