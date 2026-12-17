import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {atomic} from '../history.mjs';
import {loopbackHost} from './common.mjs';
import {EFFORTS} from '../reasoning.mjs';

// Provider settings live in providers.json (no secrets, not in preferences.json: persist() there keeps known keys only). Keys live in account/provider-keys.json, encrypted with the injected safeStorage, and are write-only: nothing here returns one to the renderer.
// Kinds: a Chat Completions server (any address) and two key-only cloud APIs with a fixed address (the address in a saved file or request is ignored).
export const FIXED_BASE={'openai-responses':'https://api.openai.com/v1',anthropic:'https://api.anthropic.com/v1',gemini:'https://generativelanguage.googleapis.com/v1beta'};
const KINDS=new Set(['openai-chat',...Object.keys(FIXED_BASE)]);
const RESERVED=new Set(['chatgpt','demo']);
const MAX_PROVIDERS=8,MAX_MODELS=200;
const fail=message=>{throw Error(message);};
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const bool=(v,fallback)=>v===undefined?fallback:typeof v==='boolean'?v:fail('A setting must be true or false.');
const printable=(v,max)=>typeof v==='string'&&v.length>=1&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v);

function validateModel(key,m){
  if(!printable(key,200)||key==='__proto__')fail('A model name must be 1 to 200 printable characters.');
  if(!plain(m))fail('A model setting is not valid.');
  const out={};
  if(m.label!==undefined){printable(m.label,80)||fail('A model label must be 1 to 80 characters.');out.label=m.label;}
  if(m.images!==undefined)out.images=bool(m.images);
  if(m.tools!==undefined)out.tools=bool(m.tools);
  if(m.hidden!==undefined)out.hidden=bool(m.hidden);
  if(m.maxOutput!==undefined){
    Number.isInteger(m.maxOutput)&&m.maxOutput>=256&&m.maxOutput<=1000000||fail('The reply limit must be a whole number from 256 to 1,000,000.');
    out.maxOutput=m.maxOutput;
  }
  if(m.context!==undefined){
    Number.isInteger(m.context)&&m.context>=4096&&m.context<=2000000||fail('The context size must be a whole number from 4096 to 2,000,000.');
    out.context=m.context;
  }
  if(m.reasoning!==undefined&&m.reasoning!==null){
    const levels=plain(m.reasoning)&&Array.isArray(m.reasoning.levels)?m.reasoning.levels:fail('The thinking levels are not valid.');
    levels.every(l=>EFFORTS.includes(l))&&new Set(levels).size===levels.length&&levels.length>0||fail('The thinking levels are not valid.');
    const def=m.reasoning.default??null;
    def===null||levels.includes(def)||fail('The default thinking level must be one of the levels.');
    out.reasoning={levels,default:def};
  }
  return out;
}
// #19 Live options: only for key providers that offer a live voice model (OpenAI and Google Gemini).
const LIVE_OPTION_KINDS=new Set(['openai-responses','gemini']);
function validateLive(kind,v){
  LIVE_OPTION_KINDS.has(kind)||fail('Live voice is only available for an OpenAI or Google Gemini key.');
  plain(v)||fail('The Live options are not valid.');
  const name=(x,what)=>typeof x==='string'&&/^[\x21-\x7e]{1,100}$/.test(x)?x:fail('The Live '+what+' is 1 to 100 characters, with no spaces.');
  return {...(v.model!==undefined?{model:name(v.model,'model')}:{}),
    ...(v.transcribe!==undefined?{transcribe:name(v.transcribe,'transcription model')}:{}),
    ...(v.voice!==undefined?{voice:typeof v.voice==='string'&&/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(v.voice)?v.voice:fail('The Live voice is a short name such as marin.')}:{})};
}
export function validateProvider(input,existing=[]){
  plain(input)||fail('The provider settings are not valid.');
  const id=input.id;
  typeof id==='string'&&/^[a-z0-9-]{1,32}$/.test(id)&&!RESERVED.has(id)||fail('The provider ID must be 1 to 32 characters: a-z, 0-9 and "-". "chatgpt" and "demo" are taken.');
  KINDS.has(input.kind)||fail('This provider type is not supported.');
  const label=input.label===undefined?id:printable(input.label,60)?input.label:fail('The label must be 1 to 60 characters.');
  const fixed=FIXED_BASE[input.kind];
  const auth=fixed?'key':input.auth===undefined?'none':['none','key'].includes(input.auth)?input.auth:fail('Authentication must be none or key.');
  let url,remote=true;
  if(fixed)url=new URL(fixed);
  else{
    try{url=new URL(input.baseURL);}catch{fail('Enter a valid server address (for example http://127.0.0.1:11434/v1).');}
    typeof input.baseURL==='string'&&input.baseURL.length<=200&&['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash||
      fail('The server address must be http or https, up to 200 characters, with no user name, password, query or fragment.');
    remote=bool(input.remote,false);
    if(!loopbackHost(url.hostname)){
      remote||fail('This server is not on this PC. Turn on the remote setting to send text and screenshots to it.');
      url.protocol==='https:'||fail('A server outside this PC must use https.');
    }else if(remote)fail('The remote setting is only for servers outside this PC.');
  }
  const o=input.options??{};
  plain(o)||fail('The options are not valid.');
  const options={streamUsage:bool(o.streamUsage,true),midSystem:o.midSystem===undefined?'user':['user','system'].includes(o.midSystem)?o.midSystem:fail('midSystem must be user or system.'),
    ...(o.maxTokensParam!==undefined&&o.maxTokensParam!==null?{maxTokensParam:['max_tokens','max_completion_tokens'].includes(o.maxTokensParam)?o.maxTokensParam:fail('The token limit name is not valid.')}:{}),
    ...(o.maxTokens!==undefined&&o.maxTokens!==null?{maxTokens:Number.isInteger(o.maxTokens)&&o.maxTokens>=1&&o.maxTokens<=1000000?o.maxTokens:fail('The token limit is not valid.')}:{}),
    ...(o.live!==undefined&&o.live!==null?{live:validateLive(input.kind,o.live)}:{})};
  const entries=Object.entries(input.models??{});
  entries.length<=MAX_MODELS||fail('Too many model settings.');
  const models=Object.fromEntries(entries.map(([k,m])=>[k,validateModel(k,m)]));
  const total=existing.filter(p=>p.id!==id).reduce((n,p)=>n+Object.keys(p.models).length,0)+entries.length;
  total<=MAX_MODELS||fail('Too many model settings.');
  existing.some(p=>p.id===id)||existing.length<MAX_PROVIDERS||fail('At most '+MAX_PROVIDERS+' providers are allowed.');
  return {id,kind:input.kind,label,baseURL:url.origin+url.pathname.replace(/\/+$/,''),auth,remote,enabled:bool(input.enabled,true),options,models};
}
export class ProviderSettings {
  // `validate` lets another store (speech-to-text servers, app/stt.mjs) reuse the same files-and-keys logic with its own rules.
  constructor({file,keyFile,safeStorage,validate=validateProvider}){
    this.validate=validate;this.file=file;this.keyFile=keyFile;this.safeStorage=safeStorage;this.providers=[];this.error='';
    try{
      if(existsSync(file)){
        const data=JSON.parse(readFileSync(file,'utf8'));
        data?.version===1&&Array.isArray(data.providers)||fail('Unknown provider file.');
        for(const p of data.providers)this.providers.push(this.validate(p,this.providers));
      }
    }catch{this.providers=[];this.error='The saved provider settings could not be read.';}
  }
  list(){return structuredClone(this.providers);}
  get(id){return this.providers.find(p=>p.id===id);}
  hasKey(id){return typeof this.readKeys()[id]==='string';}
  readKeys(){
    try{const data=existsSync(this.keyFile)?JSON.parse(readFileSync(this.keyFile,'utf8')):null;return data?.version===1&&plain(data.keys)?data.keys:{};}
    catch{return {};}
  }
  writeKeys(keys){mkdirSync(dirname(this.keyFile),{recursive:true});atomic(this.keyFile,{version:1,keys});}
  writeProviders(providers){mkdirSync(dirname(this.file),{recursive:true});atomic(this.file,{version:1,providers});this.providers=providers;}
  publicView(){return {providers:this.providers.map(p=>({...structuredClone(p),hasKey:this.hasKey(p.id)})),...(this.error?{error:this.error}:{})};}
  save(input){
    const clean=this.validate(input,this.providers),at=this.providers.findIndex(p=>p.id===clean.id),old=this.providers[at];
    // A key belongs to one address: a new kind, address, auth or place drops the saved key, so it is never sent somewhere else.
    if(old&&['kind','baseURL','auth','remote'].some(k=>old[k]!==clean[k]))this.clearKey(clean.id);
    this.writeProviders(at<0?[...this.providers,clean]:this.providers.map((p,i)=>i===at?clean:p));
    return this.publicView();
  }
  remove(id){
    this.get(id)||fail('That provider does not exist.');
    this.writeProviders(this.providers.filter(p=>p.id!==id));
    this.clearKey(id);
    return this.publicView();
  }
  setKey(id,key){
    this.get(id)||fail('Save the provider before adding a key.');
    typeof key==='string'&&/^[\x21-\x7e]{8,512}$/.test(key)||fail('A key is 8 to 512 characters, with no spaces.');
    this.safeStorage?.isEncryptionAvailable?.()||fail('Windows credential encryption is unavailable.');
    this.writeKeys({...this.readKeys(),[id]:Buffer.from(this.safeStorage.encryptString(key)).toString('base64')});
    return this.publicView();
  }
  clearKey(id){
    const {[id]:_,...rest}=this.readKeys();
    if(id in this.readKeys())this.writeKeys(rest);
    return this.publicView();
  }
  // For the adapters only; never part of a renderer reply.
  getKey(id){
    const stored=this.readKeys()[id];
    if(typeof stored!=='string')return undefined;
    this.safeStorage?.isEncryptionAvailable?.()||fail('Windows credential encryption is unavailable.');
    return this.safeStorage.decryptString(Buffer.from(stored,'base64'));
  }
}
