import {endpoint} from './providers/common.mjs';
import {checkCount,validId,validLabel,validateAddress} from './providers/settings.mjs';
import {wav} from './voice.mjs';

// #25 optional speech-to-text servers. On-device Whisper stays the default (id 'whisper'); nothing is sent anywhere unless the user adds a server and selects it.
// The settings use the same store, key file logic and address rules as the model providers (app/providers/settings.mjs), in their own files.
export const WHISPER_ID='whisper';
export const STT_KINDS=Object.freeze({
  'stt-openai':{name:'OpenAI-compatible server',model:'whisper-1'},
  'stt-deepgram':{name:'Deepgram',model:'nova-3',base:'https://api.deepgram.com/v1'}
});
const fail=message=>{throw Error(message);};

// Errors carry our own text and one of the diagnostic codes; a server message can echo the request, so it is never passed on.
export class SttError extends Error {
  constructor(code,message,{status}={}){
    super(message);this.name='SttError';this.code=code;this.stt=true;
    if(status!==undefined)this.status=status;
  }
}
function statusError(status,label){
  if(status===401||status===403)return new SttError('auth',label+' refused the audio. Check the key and access rights.',{status});
  if(status===429)return new SttError('rate-limit',label+' is rate limiting requests. Try again later.',{status});
  if(status>=500)return new SttError('unavailable',label+' had a server error.',{status});
  if(status===404)return new SttError('bad-response',label+' does not have this speech endpoint or model.',{status});
  return new SttError('bad-response',label+' rejected the audio (HTTP '+status+').',{status});
}
function netError(err,signal,guard,label){
  if(err instanceof SttError)return err;
  if(signal?.aborted)return new SttError('aborted','Speech recognition was cancelled.');
  if(guard?.aborted)return new SttError('timeout',label+' did not answer in time.');
  return new SttError('network','Could not reach '+label+'.');
}
// One request: no redirects (a redirect could forward the audio), no retries, a 30 s deadline, and the caller's signal aborts the fetch.
async function post({fetch,url,headers,body,signal,label,timeout=30000}){
  const guard=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(timeout)]);
  let res;
  try{res=await fetch(url,{method:'POST',redirect:'error',signal:guard,headers,body});}
  catch(err){throw netError(err,signal,guard,label);}
  if(!res.ok){
    try{await res.body?.cancel();}catch{}
    throw statusError(res.status,label);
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
    const data=await post({fetch,url,signal,label,headers:{accept:'application/json',...(key?{authorization:'Bearer '+key}:{})},body:form});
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
    const data=await post({fetch,url,signal,label,headers:{accept:'application/json','content-type':'audio/wav',authorization:'Token '+key},body:wav(pcm)});
    const alternative=data?.results?.channels?.[0]?.alternatives?.[0];
    if(typeof alternative?.transcript!=='string')throw new SttError('bad-response',label+' sent an answer without text.');
    return clean(alternative.transcript);
  }};
}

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
    typeof input.language==='string'&&/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(input.language)?input.language:fail('The language is a short code such as en or fa.');
  return {id,kind:input.kind,label,baseURL:address.baseURL,auth:address.auth,remote:address.remote,enabled,options:{},models:{},model,...(language?{language}:{})};
}

// What the engine and the settings screen use: list, pick a transcriber for one saved server, test one without the microphone.
export function createStt({settings,fetch=globalThis.fetch}){
  const make=config=>(config.kind==='stt-deepgram'?createDeepgram:createOpenAiStt)({config,getKey:()=>settings.getKey(config.id),fetch});
  return {
    list:()=>settings.list().filter(p=>p.enabled).map(({id,label,kind})=>({id,label,kind})),
    transcriber(id){
      const config=settings.get(id);
      if(!config?.enabled)return null;
      const adapter=make(config);
      return {id,kind:config.kind,label:config.label,transcribe:(pcm,options)=>adapter.transcribe(pcm,options)};
    },
    // "Test": half a second of silence, so no microphone is needed. Any valid answer counts, even an empty transcript.
    async test(id,{signal}={}){
      const config=settings.get(id);
      if(!config)throw Error('That speech server does not exist.');
      await make(config).transcribe(Buffer.alloc(16000),{signal});
      return {ok:true};
    }
  };
}
