import {appendFileSync,lstatSync,mkdirSync,renameSync,unlinkSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import catalog from './capabilities.json' with {type:'json'};
import {usageFieldStatus} from './usage.mjs';
import {effort} from './reasoning.mjs';

const routes=new Set(['siwc-http-v1','openai-chat-v1','openai-responses-v1','anthropic-messages-v1','openai-realtime-v1','azure-gpt-live-v1','gemini-live-v1','offline']);
const requestKinds=new Set(['chat','worker','summary','follow-up','live']);
const models=new Set(Object.keys(catalog['chatgpt-plan'].models));
function providerUsage({usage,model,route,requestKind,reasoning}){
  const tokens=usage?.output_tokens_details?.reasoning_tokens;
  const known=typeof model==='string'&&model.length<=64&&
    models.has(model.replace(/-\d{4}-\d{2}-\d{2}$/,''));
  return {fields:usageFieldStatus(usage),
    ...(known?{model}:{}),
    ...(routes.has(route)?{route}:{}),
    ...(requestKinds.has(requestKind)?{requestKind}:{}),
    ...(effort(reasoning)?{reasoning}:{}),
    ...(Number.isSafeInteger(tokens)&&tokens>=0&&tokens<=1e9?{reasoningTokens:tokens}:{})};
}

const stages=new Set([
  'app-start','renderer-load','session-switch','session-reset','session-create',
  'provider-request','provider-usage','provider-error','provider-check','stream-error','voice-error','app-error',
  'provider-connect','provider-response','provider-stream','provider-first-token',
  'auth','desktop-capture','desktop-batch','desktop-stream','desktop-helper','speech-out','live','powershell','guard','voice','voice-turn','stt','stt-migration','model-download','provider-complete','provider-retry','provider-cancel','renderer-error','window-error','mcp'
]);
const codes=new Set([
  'EACCES','EPERM','ENOENT','ENOSPC','EIO','ETIMEDOUT','ECONNRESET','ECONNREFUSED',
  'ENOTFOUND','EAI_AGAIN','ABORT_ERR','ERR_ABORTED','ERR_NETWORK','UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET','auth','timeout','network','aborted','interrupted','rate-limit','low-confidence','no-match','too-long','language','microphone','model','runtime','cpu','asset-integrity','engine','helper','startup-timeout',
  'bad-response','busy','unavailable','unexpected','unknown','expired','queue-full','soft-tail',
  'start','restart','crash','fallback','user-active','failed','idle','go-away','step-limit','context',
  'no-provider','not-confirmed','widget-active','not-visible','setup-stopped','closing',
  'host','http','too-big','size','hash','disk','damaged'
]);
function voiceStat(input){
  const safe={};
  if(['resident','cli','cloud'].includes(input.backend))safe.backend=input.backend;
  if(['recognized','rejected','error','stopped'].includes(input.status))safe.event=input.status;
  for(const key of ['decodeMs','queueMs','afterQuietMs','afterSpeechMs','warmupMs','depth','endpointMs'])
    if(Number.isSafeInteger(input[key])&&input[key]>=0&&input[key]<=(key==='depth'?3:300000))safe[key]=input[key];
  if(['beam','greedy'].includes(input.strategy))safe.strategy=input.strategy;
  if(['base','large-v3-turbo'].includes(input.model))safe.model=input.model;
  if(Number.isSafeInteger(input.threads)&&input.threads>=1&&input.threads<=8)safe.threads=input.threads;
  if(typeof input.overlapped==='boolean')safe.overlapped=input.overlapped;
  return safe;
}
// #25 one speech-server request: only the kind, the duration and the class of the result. Never audio, text, address or key.
function sttStat({sttKind,ms,statusClass}){
  const safe={};
  if(['openai','deepgram'].includes(sttKind))safe.sttKind=sttKind;
  if(Number.isSafeInteger(ms)&&ms>=0&&ms<=300000)safe.ms=ms;
  if(['2xx','4xx','5xx','network','timeout','aborted'].includes(statusClass))safe.statusClass=statusClass;
  return safe;
}
// Phase 2 one-time move of the old speech servers: the result and three counts only. Never an id, an address, a model name or a key.
function migrationStat({result,servers,merged,noKey}){
  const safe={};
  if(['done','failed'].includes(result))safe.result=result;
  for(const [key,value] of Object.entries({servers,merged,noKey}))if(Number.isSafeInteger(value)&&value>=0&&value<=16)safe[key]=value;
  return safe;
}
// Phase 3 opt-in model download (On this PC): the phase and the code only. Never an address, a path or a size.
const downloadPhases=new Set(['start','done','failed','cancelled','deleted','fallback']);
const downloadStat=({phase})=>downloadPhases.has(phase)?{phase}:{};
// Optional size and encode time of one screen capture, for information only.
function captureStat({imageBytes,encodeMs}){
  const safe={};
  if(Number.isSafeInteger(imageBytes)&&imageBytes>=0&&imageBytes<=12_000_000)safe.imageBytes=imageBytes;
  if(Number.isSafeInteger(encodeMs)&&encodeMs>=0&&encodeMs<=60_000)safe.encodeMs=encodeMs;
  return safe;
}
// #18 one streamed desktop batch: counts and times only, never step text.
function streamStat(input){
  const safe={};
  for(const key of ['steps','sent'])if(Number.isSafeInteger(input[key])&&input[key]>=0&&input[key]<=12)safe[key]=input[key];
  for(const key of ['firstStepMs','responseMs'])if(Number.isSafeInteger(input[key])&&input[key]>=0&&input[key]<=600_000)safe[key]=input[key];
  return safe;
}
// Named counts ({name:count}): at most `max` names that pass `ok`, counts 1 to 10 million. Undefined when none is left.
function counts(input,ok,max){
  if(!input||typeof input!=='object'||Array.isArray(input))return undefined;
  const out={};let n=0;
  for(const [key,value] of Object.entries(input)){
    if(n>=max)break;
    if(ok(key)&&Number.isSafeInteger(value)&&value>=1&&value<=10_000_000){out[key]=value;n++;}
  }
  return n?out:undefined;
}
const wireType=/^[A-Za-z][\w.-]{0,63}$/;
// #19 one Live session start, end or refused start: provider kind, phase, counts and the duration only. The end row adds debug counts:
// audio frames and bytes sent, mic level, echo-guard time, server event type names, non-fatal error codes, and the server's error code/type names
// (`errorName` for the error that ended the session, `errorNames` counts all of them). Never audio, transcript, key, address or error message.
function liveStat({provider,phase,durationSec,turns,toolCalls,bargeIns,framesSent,bytesSent,levelMax,levelFrames,mutedMs,events,softErrors,errorName,errorNames}){
  const safe={};
  if(['openai','gemini','gpt-live'].includes(provider))safe.provider=provider;
  if(['start','end','refused'].includes(phase))safe.phase=phase;
  if(Number.isSafeInteger(durationSec)&&durationSec>=0&&durationSec<=3600)safe.durationSec=durationSec;
  for(const [key,value] of Object.entries({turns,toolCalls,bargeIns}))if(Number.isSafeInteger(value)&&value>=0&&value<=100000)safe[key]=value;
  for(const [key,value,max] of [['framesSent',framesSent,1_000_000],['bytesSent',bytesSent,4_000_000_000],['levelMax',levelMax,100],['levelFrames',levelFrames,1_000_000],['mutedMs',mutedMs,3_600_000]])
    if(Number.isSafeInteger(value)&&value>=0&&value<=max)safe[key]=value;
  const seen=counts(events,key=>wireType.test(key),30),soft=counts(softErrors,key=>codes.has(key),10);
  if(seen)safe.events=seen;
  if(soft)safe.softErrors=soft;
  const names=counts(errorNames,key=>wireType.test(key),10);
  if(names)safe.errorNames=names;
  if(typeof errorName==='string'&&wireType.test(errorName))safe.errorName=errorName;
  return safe;
}
// Check: counts only.
function checkStat({count,works,failed}){
  const safe={};
  for(const [key,value] of Object.entries({count,works,failed}))if(Number.isSafeInteger(value)&&value>=0&&value<=50)safe[key]=value;
  return safe;
}
// MCP server (app/mcp-server.mjs, app/mcp-tools.mjs): fixed words only. Never a key, address, session id, text or path.
const mcpWords={phase:new Set(['start','stop','failed','denied','call','cancel']),reason:new Set(['path','origin','auth','method','size','json','error']),
  tool:new Set(['list_models','create_session','ask','answer','get_status','stop','list_sessions','get_history','delete_session','screenshot']),
  result:new Set(['ok','done','question','stopped','error','running','idle'])};
function mcpStat(input){
  const safe={};
  for(const [key,words] of Object.entries(mcpWords))if(words.has(input[key]))safe[key]=input[key];
  return safe;
}
const turnOutcomes=new Set(['completed','stopped','error','steered','ignored']);
function voiceTurn({ordinal,phase,elapsedMs,afterSpeechMs,outcome}){
  if(!Number.isSafeInteger(ordinal)||ordinal<1||ordinal>1_000_000||
     !Number.isSafeInteger(elapsedMs)||elapsedMs<0||elapsedMs>3_600_000||
     !['accepted','request','first-text','first-desktop-input','first-final-view','ask-shown','ask-answered','turn-end'].includes(phase))return {};
  return {ordinal,phase,elapsedMs,
    ...(Number.isSafeInteger(afterSpeechMs)&&afterSpeechMs>=elapsedMs&&afterSpeechMs<=3_600_000?{afterSpeechMs}:{}),
    ...(phase==='turn-end'&&turnOutcomes.has(outcome)?{outcome}:{})};
}
function dirSafe(path){
  const parent=dirname(path);
  return (parent===path||dirSafe(parent))&&lstatSync(path,{throwIfNoEntry:false})?.isDirectory();
}
function file(path){
  const s=lstatSync(path,{throwIfNoEntry:false});
  if(s&&(!s.isFile()||s.nlink!==1))throw Error('Unsafe diagnostic file');
  return s;
}
export class Diagnostics{
  constructor({dir,maxBytes=128*1024}={}){
    try{
      if(typeof dir==='string'&&dir){
        this.dir=resolve(dir);
        this.maxBytes=Number.isSafeInteger(maxBytes)&&maxBytes>=180&&maxBytes<=1024*1024?
          maxBytes:128*1024;
      }
    }catch{} // diagnostics must never affect startup or control flow
  }
  get path(){return this.dir?join(this.dir,'diagnostics.jsonl'):null;}
  record(input={}){
    try{
      if(!this.dir||!dirSafe(dirname(this.dir)))return;
      if(!lstatSync(this.dir,{throwIfNoEntry:false}))mkdirSync(this.dir,{mode:0o700});
      if(!dirSafe(this.dir))return;
      const {stage,code,retryable,status}=input??{};
      const line=JSON.stringify({
        at:new Date().toISOString(),stage:stages.has(stage)?stage:'unknown',
        ...(stage==='provider-usage'?providerUsage(input):{}),
        ...(stage==='voice'?voiceStat(input):{}),
        ...(stage==='voice-turn'?voiceTurn(input):{}),
        ...(stage==='stt'?sttStat(input):{}),
        ...(stage==='stt-migration'?migrationStat(input):{}),
        ...(stage==='model-download'?downloadStat(input):{}),
        ...(stage==='desktop-capture'?captureStat(input):{}),
        ...(stage==='desktop-stream'?streamStat(input):{}),
        ...(stage==='live'?liveStat(input):{}),
        ...(stage==='provider-check'?checkStat(input):{}),
        ...(stage==='mcp'?mcpStat(input):{}),
        ...((stage==='desktop-helper'||stage==='speech-out')&&Number.isSafeInteger(input.startMs)&&input.startMs>=0&&input.startMs<=120_000?{startMs:input.startMs}:{}),
        ...(codes.has(code)?{code}:{}),
        ...(typeof retryable==='boolean'?{retryable}:{}),
        ...(Number.isInteger(status)&&status>=100&&status<=599?{status}:{})
      })+'\n';
      if(Buffer.byteLength(line)>this.maxBytes)return;
      const prev=join(this.dir,'diagnostics.previous.jsonl'),current=file(this.path);
      if((current?.size??0)+Buffer.byteLength(line)>this.maxBytes){
        if(file(prev))unlinkSync(prev);
        renameSync(this.path,prev);
      }
      appendFileSync(this.path,line,{mode:0o600});
    }catch{} // unavailable, redirected, or read-only storage must not block chat
  }
}
