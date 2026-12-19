import {copyFileSync,existsSync,mkdirSync,readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {atomic} from '../history.mjs';
import {loopbackHost} from './common.mjs';
import {EFFORTS} from '../reasoning.mjs';
import {AZURE_HELP,CHAT_FORMATS,FORMATS,HEADER_STYLES,KIND_CHOICES,PRESETS,azureBase,azureResource,hasChat,hasLive,isFixed,kindFits,modelKind,tidyAddress,MODEL_NAME,parseModelURL} from './formats.mjs';
export const LANGUAGE=/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

// Server settings live in providers.json (no secrets, not in preferences.json: persist() there keeps known keys only). Keys live in account/provider-keys.json, encrypted with the injected safeStorage, and are write-only: nothing here returns one to the renderer.
// File version 2: a server has a preset (see formats.mjs) and each model entry may have its own API format. A version 1 file (Phase 3 kinds) is migrated in memory by migrateV1 and written as version 2 at the next save, after a one-time copy to providers.v1.json.
const RESERVED=new Set(['chatgpt','demo']);
export const LIMITS={servers:16,perServer:300,total:500};
const fail=message=>{throw Error(message);};
const plain=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const bool=(v,fallback)=>v===undefined?fallback:typeof v==='boolean'?v:fail('A setting must be true or false.');
const printable=(v,max)=>typeof v==='string'&&v.length>=1&&v.length<=max&&!/[\x00-\x1f\x7f]/.test(v);

export const validId=id=>typeof id==='string'&&/^[a-z0-9-]{1,32}$/.test(id)&&!RESERVED.has(id)?id:fail('The provider ID must be 1 to 32 characters: a-z, 0-9 and "-". "chatgpt" and "demo" are taken.');
export const validLabel=(label,id)=>label===undefined?id:printable(label,60)?label:fail('The label must be 1 to 60 characters.');
export function checkCount(existing,id,max){
  existing.some(p=>p.id===id)||existing.length<max||fail('At most '+max+' providers are allowed.');
}
// The address rules shared by model servers and speech servers (app/stt.mjs). A fixed address ignores the input and always needs a key.
export function validateAddress({baseURL,auth,remote,fixed}){
  const kind=fixed?'key':auth===undefined?'none':['none','key'].includes(auth)?auth:fail('Authentication must be none or key.');
  let url,far=true;
  if(fixed)url=new URL(fixed);
  else{
    try{url=new URL(baseURL);}catch{fail('Enter a valid server address (for example http://127.0.0.1:11434/v1).');}
    typeof baseURL==='string'&&baseURL.length<=200&&['http:','https:'].includes(url.protocol)&&!url.username&&!url.password&&!url.search&&!url.hash||
      fail('The server address must be http or https, up to 200 characters, with no user name, password, query or fragment.');
    far=bool(remote,false);
    if(!loopbackHost(url.hostname)){
      far||fail('This server is not on this PC. Turn on the remote setting to send text and screenshots to it.');
      url.protocol==='https:'||fail('A server outside this PC must use https.');
    }else if(far)fail('The remote setting is only for servers outside this PC.');
  }
  return {baseURL:url.origin+url.pathname.replace(/\/+$/,''),auth:kind,remote:far};
}

function validateModel(key,m,preset,defaultFormat){
  if(!printable(key,200)||key==='__proto__')fail('A model name must be 1 to 200 printable characters.');
  if(!plain(m))fail('A model setting is not valid.');
  const out={};
  if(m.format!==undefined){
    typeof m.format==='string'&&FORMATS[m.format]&&preset.formats.includes(m.format)||fail('This server does not offer that API format.');
    out.format=m.format;
  }
  if(m.label!==undefined){printable(m.label,80)||fail('A model label must be 1 to 80 characters.');out.label=m.label;}
  if(m.images!==undefined)out.images=bool(m.images);
  if(m.tools!==undefined)out.tools=bool(m.tools);
  if(m.hidden!==undefined)out.hidden=bool(m.hidden);
  if(m.added!==undefined)out.added=bool(m.added);
  // Type (Model settings): optional; no field means Auto (formats.mjs modelKind).
  if(m.kind!==undefined){
    KIND_CHOICES.includes(m.kind)||fail('The model type is chat, live or stt.');
    const format=out.format??defaultFormat;
    kindFits(m.kind,format)||fail(m.kind==='live'?'A Live voice model needs a Live API format.':FORMATS[format]?.stt?'A speech-to-text API format is only for the Speech-to-text type.':'This type needs a chat API format, not a Live one.');
    out.kind=m.kind;
  }
  // Speech-to-text only: the language sent with the audio (for example en). No field means the Voice language.
  if(m.language!==undefined){typeof m.language==='string'&&LANGUAGE.test(m.language)||fail('The language is a short code such as en or fa.');out.language=m.language;}
  if(m.maxOutput!==undefined){
    Number.isInteger(m.maxOutput)&&m.maxOutput>=256&&m.maxOutput<=1000000||fail('The reply limit must be a whole number from 256 to 1,000,000.');
    out.maxOutput=m.maxOutput;
  }
  if(m.maxOutputParam!==undefined){
    (out.format??defaultFormat)==='chat'||fail('The reply limit name is only for the Chat Completions format.');
    ['max_tokens','max_completion_tokens'].includes(m.maxOutputParam)||fail('The reply limit name is max_tokens or max_completion_tokens.');
    out.maxOutputParam=m.maxOutputParam;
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
  // Text-to-speech models are not supported (spoken replies use Windows voices): they cannot be saved.
  modelKind(key,out.format??defaultFormat,out.kind)==='tts'&&fail('Text-to-speech models are not supported: '+key+'.');
  return out;
}
// Older files may have text-to-speech entries: they are dropped when the file is read (validateModel refuses them).
export const withoutTts=p=>plain(p)&&plain(p.models)?{...p,models:Object.fromEntries(Object.entries(p.models).filter(([k,m])=>
  modelKind(k,(plain(m)?m.format:undefined)??p.defaultFormat??PRESETS[p.preset]?.formats[0],plain(m)?m.kind:undefined)!=='tts'))}:p;
// #19 Live options: only for a preset that has a Live format (OpenAI, Google Gemini, Azure, a gateway or Other).
function validateLive(preset,v){
  hasLive(preset)||fail('Live voice is only available for an OpenAI, Google Gemini, Azure or gateway server.');
  plain(v)||fail('The Live options are not valid.');
  const name=(x,what)=>typeof x==='string'&&/^[\x21-\x7e]{1,100}$/.test(x)?x:fail('The Live '+what+' is 1 to 100 characters, with no spaces.');
  return {...(v.model!==undefined?{model:name(v.model,'model')}:{}),
    ...(v.backend!==undefined?{backend:preset.formats.includes('gpt-live')?name(v.backend,'tools backend'):fail('Only an Azure server has a tools backend for Live.')}:{}),
    ...(v.transcribe!==undefined?{transcribe:name(v.transcribe,'transcription model')}:{}),
    ...(v.voice!==undefined?{voice:typeof v.voice==='string'&&/^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(v.voice)?v.voice:fail('The Live voice is a short name such as marin.')}:{})};
}
export function validateServer(input,existing=[]){
  plain(input)||fail('The provider settings are not valid.');
  const id=validId(input.id);
  const preset=PRESETS[input.preset]??fail('This server type is not supported.');
  const label=validLabel(input.label,id);
  let resource,address;
  if(preset.azure){
    resource=azureResource(input.resource)??fail(AZURE_HELP);
    address=validateAddress({fixed:azureBase(resource,'chat')});
  }else if(isFixed(preset))address=validateAddress({fixed:preset.base});
  else address=validateAddress({baseURL:tidyAddress(input.baseURL??preset.base),auth:input.auth,remote:input.remote});
  // The key header can be chosen only for an address the user types; vendor and Azure servers always use their own.
  const style=input.headerStyle;
  const headerStyle=!preset.editable||style===undefined||style==='auto'?'auto':HEADER_STYLES.includes(style)?style:fail('The key header must be auto, bearer, api-key or x-api-key.');
  const defaultFormat=input.defaultFormat===undefined?preset.formats[0]:preset.formats.includes(input.defaultFormat)?input.defaultFormat:fail('This server does not offer that API format.');
  const loopback=loopbackHost(new URL(address.baseURL).hostname);
  const modelMode=preset.azure||!hasChat(preset)?'chosen':input.modelMode===undefined?(loopback?'all':'chosen'):['all','chosen'].includes(input.modelMode)?input.modelMode:fail('The model list is all or chosen.');
  modelMode==='chosen'||CHAT_FORMATS.has(defaultFormat)||fail('A server that lists its models needs a chat API format as its default.');
  const o=input.options??{};
  plain(o)||fail('The options are not valid.');
  const options={streamUsage:bool(o.streamUsage,true),midSystem:o.midSystem===undefined?'user':['user','system'].includes(o.midSystem)?o.midSystem:fail('midSystem must be user or system.'),
    ...(o.maxTokensParam!==undefined&&o.maxTokensParam!==null?{maxTokensParam:['max_tokens','max_completion_tokens'].includes(o.maxTokensParam)?o.maxTokensParam:fail('The token limit name is not valid.')}:{}),
    ...(o.maxTokens!==undefined&&o.maxTokens!==null?{maxTokens:Number.isInteger(o.maxTokens)&&o.maxTokens>=1&&o.maxTokens<=1000000?o.maxTokens:fail('The token limit is not valid.')}:{}),
    ...(o.live!==undefined&&o.live!==null?{live:validateLive(preset,o.live)}:{})};
  const entries=Object.entries(input.models??{});
  entries.length<=LIMITS.perServer||fail('Too many model settings.');
  const models=Object.fromEntries(entries.map(([k,m])=>[k,validateModel(k,m,preset,defaultFormat)]));
  const total=existing.filter(p=>p.id!==id).reduce((n,p)=>n+Object.keys(p.models).length,0)+entries.length;
  total<=LIMITS.total||fail('Too many model settings.');
  checkCount(existing,id,LIMITS.servers);
  return {id,label,preset:input.preset,...(resource?{resource}:{}),baseURL:address.baseURL,auth:address.auth,headerStyle,remote:address.remote,enabled:bool(input.enabled,true),defaultFormat,modelMode,options,models};
}
// Phase 3 kinds → presets. The model entries and options are copied as they are, so every migrated server sends the same address and key header as before.
const MIGRATE={
  'openai-chat':{preset:'other',defaultFormat:'chat',modelMode:'all'},
  'openai-responses':{preset:'openai',defaultFormat:'responses',modelMode:'all'},
  anthropic:{preset:'anthropic',defaultFormat:'anthropic',modelMode:'all'},
  gemini:{preset:'gemini',defaultFormat:'gemini-live',modelMode:'chosen'}
};
export function migrateV1(p){
  plain(p)||fail('The provider settings are not valid.');
  const {kind,...rest}=p;
  return {...rest,...(MIGRATE[kind]??fail('This provider type is not supported.')),headerStyle:'auto'};
}
export class ProviderSettings {
  // The model store passes nothing and gets version 2. Another store (speech-to-text servers, app/stt.mjs) passes its own `validate` and stays on version 1 with no migration, unless `version` and `migrate` are given.
  constructor({file,keyFile,safeStorage,validate,version,migrate}){
    const models=validate===undefined;
    this.validate=validate??validateServer;this.version=version??(models?2:1);this.migrate=migrate===undefined?(models?migrateV1:null):migrate;
    this.file=file;this.keyFile=keyFile;this.safeStorage=safeStorage;this.providers=[];this.error='';this.legacy=false;
    try{
      if(existsSync(file)){
        const data=JSON.parse(readFileSync(file,'utf8'));
        const old=Boolean(this.migrate)&&data?.version===1;
        (data?.version===this.version||old)&&Array.isArray(data.providers)||fail('Unknown provider file.');
        this.legacy=old;
        for(const p of data.providers){const raw=old?this.migrate(p):p;this.providers.push(this.validate(models?withoutTts(raw):raw,this.providers));}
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
  writeProviders(providers){
    // A Phase 3 build reads a version 2 file as unknown and could overwrite it, so the old file is copied once before the first version 2 write.
    if(this.legacy){const backup=this.file.replace(/\.json$/,'.v1.json');if(!existsSync(backup))copyFileSync(this.file,backup);this.legacy=false;}
    mkdirSync(dirname(this.file),{recursive:true});atomic(this.file,{version:this.version,providers});this.providers=providers;
  }
  publicView(){return {providers:this.providers.map(p=>({...structuredClone(p),hasKey:this.hasKey(p.id)})),...(this.error?{error:this.error}:{})};}
  save(input){
    const clean=this.validate(input,this.providers),at=this.providers.findIndex(p=>p.id===clean.id),old=this.providers[at];
    // A key belongs to one address and one header style: a new preset, resource, address, auth, place or header style drops the saved key, so it is never sent somewhere else.
    const fields=this.version===2?['preset','resource','baseURL','auth','remote','headerStyle']:['kind','baseURL','auth','remote'];
    if(old&&fields.some(k=>old[k]!==clean[k]))this.clearKey(clean.id);
    this.writeProviders(at<0?[...this.providers,clean]:this.providers.map((p,i)=>i===at?clean:p));
    return this.publicView();
  }
  remove(id){
    this.get(id)||fail('That provider does not exist.');
    this.writeProviders(this.providers.filter(p=>p.id!==id));
    this.clearKey(id);
    return this.publicView();
  }
  // Add a model by URL (E4): the address is read again here (the renderer's reading is never trusted). It joins the matching server, or makes a new one with chosen models. No request is sent.
  // `kind`: the Type chosen in the form (empty = Auto); this.save checks that it fits the format.
  addByURL({url,name,key,remote,serverId,kind}){
    const parsed=parseModelURL(url,this.providers),model=name===undefined||name===''?parsed.name:name;
    typeof model==='string'&&MODEL_NAME.test(model)||fail('Enter the model name: 1 to 200 characters, with no spaces.');
    key===undefined||key===''||typeof key==='string'&&/^[\x21-\x7e]{8,512}$/.test(key)||fail('A key is 8 to 512 characters, with no spaces.');
    serverId===undefined||serverId===(parsed.server?.id??null)||fail('The server for this address changed. Check the address again.');
    const type=kind===undefined||kind===''?{}:{kind};
    const given=typeof key==='string'&&key!=='',def=PRESETS[parsed.preset],found=parsed.server&&this.get(parsed.server.id);
    let id;
    if(found){
      id=found.id;
      given&&found.auth!=='key'&&fail('This server is saved without a key. Edit the server to use a key.');
      const old=found.models[model]??{},{format:_f,kind:_k,...rest}=old;
      this.save({...found,models:{...found.models,[model]:{...rest,added:true,...(parsed.format!==found.defaultFormat?{format:parsed.format}:{}),...type}}});
    }else{
      id=this.newId(parsed.host);
      const free=Boolean(def.editable);
      free&&parsed.needsRemote&&remote!==true&&fail('Tick the box to confirm that this server is on another computer.');
      // A speech-to-text address keeps a chat format as the server default (when the preset has one), so later chat models need no format of their own.
      const defaultFormat=FORMATS[parsed.format].stt&&hasChat(def)?def.formats.find(f=>CHAT_FORMATS.has(f)):parsed.format;
      this.save({id,label:parsed.host.slice(0,60),preset:parsed.preset,...(parsed.resource?{resource:parsed.resource}:{}),...(free?{baseURL:parsed.base,remote:parsed.needsRemote}:{}),
        auth:free&&!given?'none':'key',defaultFormat,modelMode:'chosen',models:{[model]:{added:true,...(parsed.format!==defaultFormat?{format:parsed.format}:{}),...type}}});
    }
    if(given)this.setKey(id,key);
    return {...this.publicView(),added:{id,name:model}};
  }
  newId(host){
    const base=host.toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'').slice(0,24)||'server';
    let id=base;
    for(let i=2;this.get(id)||RESERVED.has(id);i++)id=base+'-'+i;
    return id;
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
