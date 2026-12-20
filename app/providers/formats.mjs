import {createChatCompletions,ROUTE as CHAT_ROUTE} from './chat-completions.mjs';
import {createResponses,ROUTE as RESPONSES_ROUTE} from './openai-responses.mjs';
import {createAnthropic,ROUTE as ANTHROPIC_ROUTE} from './anthropic.mjs';
import {loopbackHost} from './common.mjs';

// API formats and server presets (pure data and helpers, no I/O). A server is an address + a key + how the key is sent; each model on it has one API format.
// Live formats have no chat adapter here: app/live.mjs builds them. Speech-to-text formats (`stt`) are sent by app/stt.mjs.
export const FORMATS={
  chat:{name:'Chat Completions',create:createChatCompletions,route:CHAT_ROUTE,path:'/chat/completions'},
  responses:{name:'Responses',create:createResponses,route:RESPONSES_ROUTE,path:'/responses'},
  anthropic:{name:'Anthropic Messages',create:createAnthropic,route:ANTHROPIC_ROUTE,path:'/messages'},
  realtime:{name:'OpenAI Realtime (Live)',live:true},
  'gpt-live':{name:'gpt-live (Live)',live:true},
  'gemini-live':{name:'Google Gemini Live',live:true},
  transcriptions:{name:'Audio transcriptions (speech-to-text)',stt:true,path:'/audio/transcriptions'},
  deepgram:{name:'Deepgram (speech-to-text)',stt:true,path:'/listen'}
};
export const CHAT_FORMATS=new Set(['chat','responses','anthropic']);
export const STT_FORMATS=new Set(['transcriptions','deepgram']);
export const HEADER_STYLES=['bearer','api-key','x-api-key'];
const FREE_HEADER={default:'bearer',anthropic:'x-api-key'};
const LOCAL=['chat','responses','anthropic'];
// `base` is the pinned address of a fixed preset, or the suggested address of an editable one. `live` is the Live format a server of this preset offers without a chosen entry.
export const PRESETS={
  openai:{label:'OpenAI',base:'https://api.openai.com/v1',formats:['responses','chat','realtime','gpt-live','transcriptions'],header:{default:'bearer'},live:'realtime',help:'Your messages and screenshots go to api.openai.com with your key.'},
  anthropic:{label:'Anthropic',base:'https://api.anthropic.com/v1',formats:['anthropic'],header:{default:'x-api-key'},help:'Your messages and screenshots go to api.anthropic.com with your key.'},
  gemini:{label:'Google Gemini (Live)',base:'https://generativelanguage.googleapis.com/v1beta',formats:['gemini-live'],header:{default:'goog'},live:'gemini-live',help:'Used only for Live voice. It does not appear in the model list.'},
  azure:{label:'Azure (Microsoft Foundry)',base:null,azure:true,formats:['chat','responses','anthropic','realtime','gpt-live','transcriptions'],header:{default:'api-key',anthropic:'x-api-key'},help:'Enter the resource name. Add each deployment by name.'},
  openrouter:{label:'OpenRouter',base:'https://openrouter.ai/api/v1',formats:['chat'],header:{default:'bearer'},help:'Many models through one key. Your messages go to openrouter.ai.'},
  groq:{label:'Groq',base:'https://api.groq.com/openai/v1',formats:['chat','transcriptions'],header:{default:'bearer'},help:'Fast hosted models. Your messages go to api.groq.com with your key.'},
  deepgram:{label:'Deepgram',base:'https://api.deepgram.com/v1',formats:['deepgram'],header:{default:'token'},sttModel:'nova-3',help:'Speech-to-text only. Your microphone audio goes to api.deepgram.com with your key.'},
  ollama:{label:'Ollama',base:'http://127.0.0.1:11434/v1',editable:true,formats:['chat','anthropic','responses'],header:FREE_HEADER,help:'On this PC. No key is needed.'},
  lmstudio:{label:'LM Studio',base:'http://127.0.0.1:1234/v1',editable:true,formats:['chat','responses'],header:FREE_HEADER,help:'On this PC. Start the LM Studio server first.'},
  llamacpp:{label:'llama.cpp',base:'http://127.0.0.1:8080/v1',editable:true,formats:['chat','anthropic'],header:FREE_HEADER,help:'On this PC. Start llama-server first.'},
  vllm:{label:'vLLM',base:'http://127.0.0.1:8000/v1',editable:true,formats:['chat','responses','transcriptions'],header:FREE_HEADER,help:'A vLLM server, on this PC or another one.'},
  litellm:{label:'LiteLLM / company gateway',base:'http://127.0.0.1:4000/v1',editable:true,formats:['chat','responses','anthropic','realtime','transcriptions'],header:FREE_HEADER,help:'A gateway can forward to many vendors. Set the key header it expects.'},
  other:{label:'Other',base:null,editable:true,formats:['chat','responses','anthropic','realtime','transcriptions'],header:FREE_HEADER,help:'Any server with one of these API formats.'}
};
// Model kinds: the job a model can do. `chat`, `live` (a Live API format), `stt` (speech to text) or `tts` (text to speech: not supported yet, shown only in Models & servers).
// Pure: from the API format and the name. A saved `kind` (Model settings → Type) wins when it fits the format: `live` needs a Live format, `stt` a chat or speech-to-text format, `chat` a chat format.
// A speech-to-text format (Audio transcriptions, Deepgram) is always `stt`.
export const KINDS=['chat','live','stt','tts'],KIND_CHOICES=['chat','live','stt'];
const STT_NAME=/transcri|whisper|speech[-_ ]?to[-_ ]?text|(?:^|[^a-z0-9])(?:stt|asr)(?:[^a-z0-9]|$)|(?:^|[^a-z0-9])nova-?\d/i;
const TTS_NAME=/(?:^|[^a-z0-9])tts(?:[^a-z0-9]|$)|text[-_ ]?to[-_ ]?speech|mai-voice/i;
// Speech-to-text names no adapter here can use yet: MAI-Transcribe on Azure needs the Azure Speech API (files) or /mai/v1/realtime (streaming), not
// audio transcriptions or Realtime input transcription. They stay listed but cannot be chosen, and Live never uses one. ui.js sttUnsupported is the same rule (a test keeps both in step).
export const STT_UNSUPPORTED=/^MAI-Transcribe/i;
export const kindFits=(kind,format)=>kind==='live'?Boolean(FORMATS[format]?.live):FORMATS[format]?.stt?kind==='stt':KIND_CHOICES.includes(kind)&&!FORMATS[format]?.live;
export function modelKind(name,format,kind){
  if(kind!==undefined&&kindFits(kind,format))return kind;
  if(FORMATS[format]?.live)return 'live';
  if(FORMATS[format]?.stt)return 'stt';
  const text=String(name??'');
  return TTS_NAME.test(text)?'tts':STT_NAME.test(text)?'stt':'chat';
}
// Get models (router.list): the Live format a listed name fits, only when the server type offers it (gpt-live → gpt-live, realtime → realtime). A speech name keeps the server format (stt by name).
export function listedFormat(name,preset){
  const text=String(name??''),offered=preset?.formats??[];
  if(TTS_NAME.test(text)||STT_NAME.test(text))return undefined;
  return /gpt-live/i.test(text)&&offered.includes('gpt-live')?'gpt-live':/realtime/i.test(text)&&offered.includes('realtime')?'realtime':undefined;
}
// The kind of every saved model entry, per server ({serverId:{remoteId:kind}}). Listed models that are not saved are chat (the router lists only chat models).
export const kindsOf=providers=>Object.fromEntries(providers.map(p=>[p.id,Object.fromEntries(Object.entries(p.models??{}).map(([name,m])=>[name,modelKind(name,m.format??p.defaultFormat,m.kind)]))]));
export const isFixed=preset=>Boolean(preset.base)&&!preset.editable;
export const hasChat=preset=>preset.formats.some(f=>CHAT_FORMATS.has(f));
export const hasLive=preset=>preset.formats.some(f=>FORMATS[f].live);
export const hasStt=preset=>preset.formats.some(f=>STT_FORMATS.has(f));

// Azure resource name: the first part of the address (contoso-ai in contoso-ai.openai.azure.com). A pasted address is accepted too. Returns null when it is not valid.
export const AZURE_HELP='The Azure resource name is the first part of the address, for example contoso-ai in contoso-ai.openai.azure.com.';
export function azureResource(input){
  if(typeof input!=='string')return null;
  const text=input.trim().toLowerCase().replace(/^https?:\/\//,'').split(/[/?#]/,1)[0];
  const name=text.includes('.')?/^([a-z0-9-]+)\.(?:openai|services\.ai|cognitiveservices)\.azure\.com$/.exec(text)?.[1]:text;
  return typeof name==='string'&&name.length>=2&&name.length<=64&&/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name)?name:null;
}
export const azureBase=(resource,format)=>format==='anthropic'?'https://'+resource+'.services.ai.azure.com/anthropic/v1':'https://'+resource+'.openai.azure.com/openai/v1';

// Common paste mistakes in a free address: spaces, a missing http(s) scheme, a trailing slash, or the full endpoint path instead of the base. Anything else is left for the address rules to refuse.
export function tidyAddress(input){
  if(typeof input!=='string')return input;
  let text=input.trim();
  if(!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)&&/^[\w.-]+(:\d+)?(\/|$)/.test(text)&&/[.:]|^localhost\b/.test(text.split('/')[0]))
    text=(loopbackHost(text.split('/')[0].replace(/:\d+$/,''))?'http://':'https://')+text;
  return text.replace(/\/+$/,'').replace(/\/(?:chat\/completions|responses|messages|models|realtime|audio\/transcriptions)$/i,'').replace(/\/+$/,'');
}

export function baseFor(server,format){
  const preset=PRESETS[server.preset];
  if(preset?.azure)return azureBase(server.resource,format);
  return preset&&isFixed(preset)?preset.base:server.baseURL;
}
export function headerFor(server,format){
  if(server.headerStyle&&server.headerStyle!=='auto')return server.headerStyle;
  const header=PRESETS[server.preset]?.header??FREE_HEADER;
  return header[format]??header.default;
}
// The address and key header for one format of one saved server. Never a query, never the key.
export const viewFor=(server,format)=>({...server,format,baseURL:baseFor(server,format),headerStyle:headerFor(server,format)});
// Which capabilities.json section describes a model of this preset and format.
export const sectionFor=(preset,format)=>format==='anthropic'?'anthropic':(preset==='openai'||preset==='azure')&&(format==='chat'||format==='responses')?'openai-api':'openai-chat';

// Add a model by URL (E4): the pasted address of one model endpoint → server, API format and base. Pure: no request, no key. `servers` (the saved list) only lets it say which server the model would join.
const AZURE_HOST=/^([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\.(?:openai|services\.ai|cognitiveservices)\.azure\.com$/;
const HOST_PRESET={'api.openai.com':'openai','api.anthropic.com':'anthropic','openrouter.ai':'openrouter','api.groq.com':'groq','api.deepgram.com':'deepgram'};
export const MODEL_NAME=/^[\x21-\x7e]{1,200}$/;
const SUFFIXES=[['/chat/completions','chat'],['/responses','responses'],['/messages','anthropic'],['/realtime','realtime'],['/live/sessions','gpt-live'],['/audio/transcriptions','transcriptions'],['/listen','deepgram']];
export function parseModelURL(text,servers=[]){
  const fail=message=>{throw Error(message);};
  const raw=typeof text==='string'?text.trim():'';
  raw&&raw.length<=500||fail('Paste a model address of up to 500 characters.');
  let url;try{url=new URL(raw);}catch{fail('This is not a web address.');}
  ['http:','https:','ws:','wss:'].includes(url.protocol)||fail('The address must start with https://, http:// or wss://.');
  !url.username&&!url.password||fail('Remove the user name and password from the address.');
  const secure=url.protocol==='https:'||url.protocol==='wss:',path=url.pathname.replace(/\/+$/,'');
  let format,before,name='',classic=false,m;
  if(m=/^(.*)\/openai\/deployments\/([^/]+)\/chat\/completions$/.exec(path)){format='chat';before=m[1]+'/openai/v1';classic=true;try{name=decodeURIComponent(m[2]);}catch{name='';}}
  else{
    const hit=SUFFIXES.find(([suffix,f])=>path.endsWith(suffix)&&(f!=='anthropic'||path.endsWith('/v1/messages')));
    hit||fail('This address does not end in a known API path. Use the server address and Add server instead.');
    [,format]=hit;before=path.slice(0,-hit[0].length);
    if(format==='realtime')name=url.searchParams.get('model')??'';
    if(format==='gpt-live')name='gpt-live-1';
    // Deepgram names the model in the query (?model=nova-3); its default is nova-3.
    if(format==='deepgram')name=url.searchParams.get('model')||PRESETS.deepgram.sttModel;
  }
  name=MODEL_NAME.test(name)?name:'';
  const host=url.hostname.toLowerCase(),azure=AZURE_HOST.exec(host);
  const preset=azure?'azure':HOST_PRESET[host]??'other',def=PRESETS[preset],resource=azure?.[1];
  def.formats.includes(format)||fail(def.label+' does not offer this API format at this address.');
  const free=Boolean(def.editable),loopback=loopbackHost(url.hostname);
  free&&!loopback&&!secure&&fail('A server on another computer must use https.');
  const base=azure?azureBase(resource,format):free?(secure?'https':'http')+'://'+url.host+before:def.base;
  const server=servers.find(s=>s.preset===preset&&(azure?s.resource===resource:free?s.baseURL===base:true))??(free?servers.find(s=>PRESETS[s.preset]?.editable&&s.baseURL===base):undefined);
  return {host:url.host,preset,presetName:def.label,format,formatName:FORMATS[format].name,base,name,...(resource?{resource}:{}),server:server?{id:server.id,label:server.label}:null,needsRemote:free&&!loopback,
    ...(classic&&azure?{note:'Saved as the new v1 address; no api-version is needed.'}:{})};
}
