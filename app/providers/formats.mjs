import {createChatCompletions,ROUTE as CHAT_ROUTE} from './chat-completions.mjs';
import {createResponses,ROUTE as RESPONSES_ROUTE} from './openai-responses.mjs';
import {createAnthropic,ROUTE as ANTHROPIC_ROUTE} from './anthropic.mjs';
import {loopbackHost} from './common.mjs';

// API formats and server presets (pure data and helpers, no I/O). A server is an address + a key + how the key is sent; each model on it has one API format.
// Live formats have no chat adapter here: app/live.mjs builds them.
export const FORMATS={
  chat:{name:'Chat Completions',create:createChatCompletions,route:CHAT_ROUTE,path:'/chat/completions'},
  responses:{name:'Responses',create:createResponses,route:RESPONSES_ROUTE,path:'/responses'},
  anthropic:{name:'Anthropic Messages',create:createAnthropic,route:ANTHROPIC_ROUTE,path:'/messages'},
  realtime:{name:'OpenAI Realtime (Live)',live:true},
  'gpt-live':{name:'Azure gpt-live (Live)',live:true},
  'gemini-live':{name:'Google Gemini Live',live:true}
};
export const CHAT_FORMATS=new Set(['chat','responses','anthropic']);
export const HEADER_STYLES=['bearer','api-key','x-api-key'];
const FREE_HEADER={default:'bearer',anthropic:'x-api-key'};
const LOCAL=['chat','responses','anthropic'];
// `base` is the pinned address of a fixed preset, or the suggested address of an editable one. `live` is the Live format a server of this preset offers without a chosen entry.
export const PRESETS={
  openai:{label:'OpenAI',base:'https://api.openai.com/v1',formats:['responses','chat','realtime'],header:{default:'bearer'},live:'realtime',help:'Your messages and screenshots go to api.openai.com with your key.'},
  anthropic:{label:'Anthropic',base:'https://api.anthropic.com/v1',formats:['anthropic'],header:{default:'x-api-key'},help:'Your messages and screenshots go to api.anthropic.com with your key.'},
  gemini:{label:'Google Gemini (Live)',base:'https://generativelanguage.googleapis.com/v1beta',formats:['gemini-live'],header:{default:'goog'},live:'gemini-live',help:'Used only for Live voice. It does not appear in the model list.'},
  azure:{label:'Azure (Microsoft Foundry)',base:null,azure:true,formats:['chat','responses','anthropic','realtime','gpt-live'],header:{default:'api-key',anthropic:'x-api-key'},help:'Enter the resource name. Add each deployment by name.'},
  openrouter:{label:'OpenRouter',base:'https://openrouter.ai/api/v1',formats:['chat'],header:{default:'bearer'},help:'Many models through one key. Your messages go to openrouter.ai.'},
  groq:{label:'Groq',base:'https://api.groq.com/openai/v1',formats:['chat'],header:{default:'bearer'},help:'Fast hosted models. Your messages go to api.groq.com with your key.'},
  ollama:{label:'Ollama',base:'http://127.0.0.1:11434/v1',editable:true,formats:['chat','anthropic','responses'],header:FREE_HEADER,help:'On this PC. No key is needed.'},
  lmstudio:{label:'LM Studio',base:'http://127.0.0.1:1234/v1',editable:true,formats:['chat','responses'],header:FREE_HEADER,help:'On this PC. Start the LM Studio server first.'},
  llamacpp:{label:'llama.cpp',base:'http://127.0.0.1:8080/v1',editable:true,formats:['chat','anthropic'],header:FREE_HEADER,help:'On this PC. Start llama-server first.'},
  vllm:{label:'vLLM',base:'http://127.0.0.1:8000/v1',editable:true,formats:['chat','responses'],header:FREE_HEADER,help:'A vLLM server, on this PC or another one.'},
  litellm:{label:'LiteLLM / company gateway',base:'http://127.0.0.1:4000/v1',editable:true,formats:['chat','responses','anthropic','realtime'],header:FREE_HEADER,help:'A gateway can forward to many vendors. Set the key header it expects.'},
  other:{label:'Other',base:null,editable:true,formats:['chat','responses','anthropic','realtime'],header:FREE_HEADER,help:'Any server with one of these API formats.'}
};
export const isFixed=preset=>Boolean(preset.base)&&!preset.editable;
export const hasChat=preset=>preset.formats.some(f=>CHAT_FORMATS.has(f));
export const hasLive=preset=>preset.formats.some(f=>FORMATS[f].live);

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
  return text.replace(/\/+$/,'').replace(/\/(?:chat\/completions|responses|messages|models|realtime)$/i,'').replace(/\/+$/,'');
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
