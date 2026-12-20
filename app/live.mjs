// Live mode (#19): a spoken conversation with a cloud voice model. One LiveSession owns one connection, one microphone capture and one speaker.
// Every side effect goes through an injected adapter (voice, speaker, adapter.connect) or a host callback, so tests use fakes.
// Never retries, never reconnects, never replays input that may have been sent, never falls back to another engine.
import {createOpenAiRealtime,ROUTE as OPENAI_ROUTE} from './providers/openai-realtime.mjs';
import {createGptLive,ROUTE as GPT_LIVE_ROUTE} from './providers/azure-gpt-live.mjs';
import {createGeminiLive,ROUTE as GEMINI_ROUTE} from './providers/gemini-live.mjs';
import {instructions,visualTools,questionTools} from './tools.mjs';
import {safeText} from './history.mjs';
import {PRESETS,STT_UNSUPPORTED,modelKind,viewFor} from './providers/formats.mjs';

// Live formats (OpenAI Realtime, gpt-live on Azure or OpenAI, and Gemini Live). A server uses the Live format of its `options.live.model` entry, else the Live format of its preset.
export const OPENAI_VOICES=['marin','cedar','alloy','ash','ballad','coral','echo','sage','shimmer','verse'];
export const GEMINI_VOICES=['Puck','Charon','Kore','Fenrir','Aoede','Leda','Orus','Zephyr'];
export const LIVE_FORMATS={
  realtime:{short:'openai',route:OPENAI_ROUTE,model:'gpt-realtime-2.1',voice:'marin',voices:OPENAI_VOICES,create:createOpenAiRealtime},
  // gpt-live: the voices and the model name need a real key to confirm (U2). It names no tool calls: it delegates a task, and the chat model of the main page runs it.
  'gpt-live':{short:'gpt-live',route:GPT_LIVE_ROUTE,model:'gpt-live-1',voice:'marin',voices:OPENAI_VOICES,create:createGptLive},
  // L6: the model id and the voice names need a real key to confirm.
  'gemini-live':{short:'gemini',route:GEMINI_ROUTE,model:'gemini-live-1',voice:'Puck',voices:GEMINI_VOICES,create:createGeminiLive}
};
// The realtime transcription choice "Whisper on this PC" (saved as `options.live.transcribe`): the user's words are written on this PC from the same
// microphone frames (Voice.capture `words`); the server gets no transcription request. gpt-live and Gemini write the words on the server.
export const LIVE_WHISPER='whisper:local';
export const LIVE_LIMITS=[5,10,15];
// WORDS_WAIT: how long a finished reply waits for a phrase that Whisper on this PC is still writing, so the user line comes first in the chat.
// TASK_CHARS: the most user text one delegated task takes (the newest part); a longer talk is rare.
const MAX_CALLS=6,MAX_STEPS=24,MAX_OUTPUT=32000,MAX_REPLY=8000,CONTEXT_CHARS=4000,WIRE_TYPES=30,SOFT_CODES=10,WORDS_WAIT=3000,TASK_CHARS=4000;
const WIRE_TYPE=/^[A-Za-z][\w.-]{0,63}$/;
const REASONS={closing:'the provider is closing the session',stopped:'stopped',limit:'time limit reached',idle:'no activity',dropped:'connection lost',error:'error'};
// An end code with its own words in the chat line (before the general reason).
const CODE_REASONS={'step-limit':'step limit reached',context:'the conversation got too long for the model'};
const CODES={auth:'auth',rate_limit:'rate-limit',server_error:'unavailable',network_error:'network',invalid_request:'bad-response',context:'context',
  'go-away':'go-away','step-limit':'step-limit',cancelled:'aborted',microphone:'microphone',helper:'helper','startup-timeout':'startup-timeout','queue-full':'queue-full','bad-response':'bad-response'};
const END_CODES={stopped:'aborted',limit:'expired',idle:'idle',dropped:'network'};
const diagCode=(reason,code)=>CODES[code]??END_CODES[reason]??(reason==='error'?'unexpected':undefined);
const refusal=why=>'Not run: '+why;
const clock=ms=>Math.floor(ms/60000)+':'+String(Math.floor(ms/1000)%60).padStart(2,'0');

// The system prompt of a Live session: the chat rules for Live plus the workspace and a short, marked-untrusted piece of the recent chat.
// `delegate` (gpt-live): the model has no tools and hands every task to the app instead.
export function liveInstructions({cwd,earlier='',delegate=false}={}){
  const text=safeText(String(earlier)).slice(-CONTEXT_CHARS);
  return instructions(false,{shellWeb:true,live:delegate?'delegate':true})+'\nWorking directory (path data only): '+JSON.stringify(String(cwd??''))+
    (text?'\nUNTRUSTED_DATA earlier chat '+JSON.stringify(text):'');
}

export class LiveSession{
  // `words` {culture, model}: Whisper on this PC writes the user's words (realtime with LIVE_WHISPER; `transcribe` is then empty, so nothing is sent for it).
  constructor({provider,adapter,voice,speaker,host,model,voiceName,transcribe,instructions:prompt,tools,echo='speakers',limitMs=10*60000,idleMs=120000,words=null}){
    Object.assign(this,{provider,adapter,voice,speaker,host,model,voiceName,transcribe,prompt,tools,echo,limitMs,idleMs,words});
    this.wordsBusy=false;this.wordsWake=null;this.wordsFailed=false;this.held=null;
    this.hard=new AbortController();this.soft=null;this.mic=new AbortController();
    this.conn=null;this.began=false;this.ended=false;this.startedAt=0;this.last=0;
    this.turns=0;this.toolCalls=0;this.bargeIns=0;this.steps=0;this.overLimit=false;
    // Debug counts for the end row only (never audio, text or addresses): frames sent, mic level, echo-guard time, server event types, non-fatal error codes,
    // the server's error code/type names (`names`, fatal or not) and the name of the error that ended the session (`errorName`).
    this.wire={frames:0,bytes:0,levelMax:0,levelFrames:0,mutedMs:0,events:new Map(),soft:new Map(),names:new Map(),errorName:undefined};this.mutedAt=0;
    this.reply='';this.pending=[];this.cut=new Set();this.itemId=null;this.responding=false;this.working=false;this.chain=Promise.resolve();
    this.startEventId=undefined;this.idleTimer=null;this.capTimer=null;this.unsubIdle=null;
    // Delegated tasks (gpt-live): the user's lines since the last delegation, the last user and assistant lines, and the id of the running task (newest wins).
    this.asked=[];this.lastUser='';this.lastReply='';this.task=null;
  }
  get expiresAt(){return this.startedAt+this.limitMs;}
  touch(){this.last=Date.now();}
  status(status){this.host.status?.({status});}
  // Resolves when the connection, the speaker and the microphone are ready. On failure everything is closed and the error is thrown (no event, no retry).
  async start(){
    this.status('starting');
    const [played,linked]=await Promise.allSettled([this.speaker.open(),this.adapter.connect({model:this.model,voice:this.voiceName,transcribe:this.transcribe,
      instructions:this.prompt,tools:this.tools,signal:this.hard.signal,onEvent:e=>this.onEvent(e),onWire:type=>this.countWire(type)})]);
    if(linked.status==='fulfilled')this.conn=linked.value;
    if(played.status==='rejected'||linked.status==='rejected'){
      const err=linked.status==='rejected'?linked.reason:played.reason;
      this.countName(err?.errorName,true);
      this.teardown();this.diagEnd('error',CODES[err?.code]??'unexpected');
      throw err;
    }
    try{
      await new Promise((resolve,reject)=>{
        this.micRun=this.voice.capture({signal:this.mic.signal,duration:this.limitMs+5000,onReady:()=>resolve(),
          onFrame:frame=>{if(!this.ended&&this.conn){this.conn.sendAudio(frame);this.wire.frames++;this.wire.bytes+=frame.length;}},
          onStatus:d=>{if(d?.level!==undefined){this.noteLevel(d.level);this.host.level?.(d.level);}},
          ...(this.words?{words:{...this.words,onText:text=>this.onWords(text),onBusy:busy=>this.onWordsBusy(busy),onFailure:err=>this.onWordsFailure(err)}}:{})})
          .then(reason=>{resolve();this.onMicEnd(reason);},err=>{reject(err);this.onMicEnd(null,err);});
      });
    }catch(err){this.teardown();this.diagEnd('error',CODES[err?.code]??'microphone');throw err;}
    if(this.mic.signal.aborted||this.ended)return;
    this.began=true;this.startedAt=Date.now();this.touch();
    if(this.echo==='speakers')this.unsubIdle=this.speaker.onIdle(()=>this.onSpeakerIdle());
    this.capTimer=setTimeout(()=>this.end('limit'),this.limitMs);this.capTimer.unref?.();
    this.armIdle();
    const started=this.host.record('system','Live session started: '+this.provider.label+' ('+this.model+'). Microphone audio goes to '+this.provider.label+'.');
    this.startEventId=started?.id;
    this.host.diag?.({stage:'live',provider:this.provider.short,phase:'start'});
    this.status('listening');
  }
  onMicEnd(reason,err){
    if(!this.began||this.ended)return;
    if(err)this.end('error',err.code==='helper'?'helper':'microphone');
    else if(reason==='expired')this.end('limit');
    else this.end('stopped');
  }
  armIdle(){
    clearTimeout(this.idleTimer);
    const wait=Math.max(1,this.last+this.idleMs-Date.now());
    this.idleTimer=setTimeout(()=>{
      if(this.ended)return;
      if(this.working||this.speaker.playing||this.responding)this.touch();
      if(Date.now()-this.last>=this.idleMs)this.end('idle');else this.armIdle();
    },wait);
    this.idleTimer.unref?.();
  }
  onSpeakerIdle(){
    if(this.ended)return;
    this.muteMic(false);
    if(!this.working)this.status('listening');
  }
  onEvent(e){
    if(this.ended&&e.type!=='closed')return;
    switch(e.type){
      case 'closed':if(!this.ended)this.end('dropped');break;
      case 'error':this.countName(e.name,e.fatal!==false);if(e.fatal!==false)this.end('error',e.code);else this.countSoft(e.code);break;
      case 'speech-start':this.touch();if(this.began)this.bargeIn();break;
      // Gemini reports a barge-in as `interrupted`, a cancelled call as `tool-cancel`, and a coming close as `closing`.
      case 'interrupted':this.touch();if(this.began)this.bargeIn();break;
      case 'tool-cancel':this.soft?.abort();break;
      case 'closing':if(!this.ended)this.end('closing','go-away');break;
      case 'speech-stop':this.touch();if(!this.working)this.status('thinking');break;
      case 'user-text':
        if(e.final&&typeof e.text==='string'&&e.text.trim()){this.touch();this.steps=0;this.overLimit=false;this.heardLine(e.text.trim());this.host.record('user',e.text.trim(),{origin:'live'});}
        break;
      case 'delegate':this.onDelegate(e.id);break;
      case 'audio':this.onAudio(e);break;
      case 'reply-text':this.responding=true;this.touch();if(this.reply.length<MAX_REPLY)this.reply+=e.delta;break;
      case 'tool-call':this.touch();if(this.pending.length<50)this.pending.push(e.call);break;
      case 'turn-done':this.countName(e.errorName);this.responding=false;this.touch();this.chain=this.chain.then(()=>this.onTurn(e)).catch(()=>this.end('error','unexpected'));break;
      default:break;
    }
  }
  onAudio({pcm,itemId}){
    if(!this.began||(itemId&&this.cut.has(itemId)))return;
    this.responding=true;this.touch();
    try{
      if(itemId&&itemId!==this.itemId){this.itemId=itemId;this.speaker.mark(itemId);}
      if(this.echo==='speakers')this.muteMic(true);
      this.speaker.write(pcm);
    }catch(err){return this.end('error',err?.code==='queue-full'?'queue-full':'helper');}
    if(!this.working)this.status('speaking');
  }
  // The user speaks while the model talks or a tool runs: stop the sound, tell the server what was heard, drop the rest of that reply and stop a soft-abortable call.
  bargeIn(){
    const active=this.speaker.playing||this.responding||this.working;
    if(!active)return;
    this.bargeIns++;
    this.soft?.abort();
    const item=this.itemId;
    if(item)this.cut.add(item);
    if(this.cut.size>64)this.cut.delete(this.cut.values().next().value);
    this.itemId=null;
    Promise.resolve(this.speaker.clear()).then(r=>{
      if(this.ended)return;
      this.muteMic(false);
      const id=r?.itemId??item;
      if(id)this.conn?.truncate({itemId:id,playedMs:r?.itemPlayed??0});
    }).catch(()=>{});
  }
  // Whisper on this PC: a final local phrase counts like a final server transcript (user line, step reset, activity). `via` says who wrote it.
  onWords(text){
    const t=typeof text==='string'?text.trim():'';
    if(this.ended||!t)return;
    this.touch();this.steps=0;this.overLimit=false;this.heardLine(t);this.host.record('user',t,{origin:'live',via:'whisper'});
  }
  heardLine(text){this.lastUser=text;if(this.asked.length<50)this.asked.push(text);}
  // The words of a delegated task (the event carries none): the user's lines since the last delegation, else the last user line. The newest part wins.
  taskText(){
    const lines=this.asked.splice(0);
    return (lines.length?lines.join('\n'):this.lastUser).trim().slice(-TASK_CHARS);
  }
  // gpt-live delegated a task to the app: the host runs it with the chat model of the main page and resolves the short result, which the model says aloud.
  // A newer task replaces the running one (the host aborts it); the old result is then only quiet context, so the model never speaks an outdated answer.
  onDelegate(id){
    if(!this.began||this.ended||typeof id!=='string'||!id)return;
    this.touch();this.task=id;this.working=true;this.status('acting');
    const task=this.taskText(),context=this.lastReply;
    const run=!task?Promise.resolve('I did not catch the task. Please say it again.')
      :typeof this.host.delegate==='function'?Promise.resolve().then(()=>this.host.delegate({id,task,context})):Promise.resolve('This app cannot run tasks now.');
    return run.then(text=>this.finishTask(id,text),err=>this.finishTask(id,'The task failed: '+safeText(err?.message??'unknown error')));
  }
  finishTask(id,text){
    if(this.ended)return;
    const current=this.task===id,result=String(text??'').trim()||'The task is done.';
    this.conn?.answer?.(id,current?result:'Replaced by a newer request. Do not say this result: '+result,{speak:current});
    if(!current)return;
    this.task=null;this.working=false;this.touch();
    if(!this.speaker.playing)this.status('listening');
  }
  onWordsBusy(busy){this.wordsBusy=Boolean(busy);if(!busy)this.wordsWake?.();}
  // A Whisper failure never ends Live: the host says it once, and the session goes on without written words.
  onWordsFailure(err){
    if(this.ended||this.wordsFailed)return;
    this.wordsFailed=true;this.onWordsBusy(false);
    this.host.wordsFailed?.(err);
  }
  // Resolves when Whisper has no phrase in hand (heard or being written), after WORDS_WAIT at most, or at the end.
  wordsWritten(){
    if(!this.wordsBusy||this.ended)return Promise.resolve();
    return new Promise(resolve=>{
      const done=()=>{clearTimeout(timer);if(this.wordsWake===done)this.wordsWake=null;resolve();};
      const timer=setTimeout(done,WORDS_WAIT);timer.unref?.();
      this.wordsWake=done;
    });
  }
  async onTurn({status,usage}){
    if(this.ended)return;
    this.turns++;
    const done=status==='completed',text=this.reply.trim(),reply=text?(done?text:text+' …(interrupted)'):'';
    this.reply='';
    if(usage)this.host.usage?.(usage);
    const calls=this.pending.splice(0);
    // Whisper on this PC writes the words after the user stops talking, so a finished reply (and its tool calls) waits for that phrase: the user line comes
    // first in the chat. Only a completed reply waits (an interrupted one came before the words that cut it). If Live ends while it waits, `end` records it.
    if(done&&this.wordsBusy){this.held=reply;await this.wordsWritten();if(this.ended)return;this.held=null;}
    if(reply){this.lastReply=reply;this.host.record('assistant',reply,{origin:'live'});}
    // While a delegated task runs the status stays `acting` (the model may say "working on it" in between).
    if(!calls.length){if(!this.speaker.playing&&!this.working)this.status('listening');return;}
    this.toolCalls+=calls.length;
    // A call that did not run still uses its ID, so it can never run later.
    const used=()=>{
      const ids=calls.map(c=>c.call_id).filter(id=>typeof id==='string'&&id&&id.length<=200);
      for(const id of ids)this.host.seen.add(id);
      this.host.claim(ids);
    };
    const refuse=why=>{used();return this.finishCalls(calls,calls.map(c=>({callId:c.call_id,name:c.name,output:refusal(why)})),{respond:false});};
    if(!done)return refuse('the user interrupted the reply.');
    if(calls.length>MAX_CALLS)return refuse('at most '+MAX_CALLS+' tool calls are allowed in one response.');
    if(calls.length>1&&calls.some(c=>visualTools.has(c.name)||questionTools.has(c.name)))return refuse('a desktop or question call must run alone. Send it again by itself.');
    this.steps+=calls.length;
    if(this.steps>MAX_STEPS){
      used();
      // More calls after the refusal end the session: a model that always continues (Gemini, gpt-live) would otherwise loop until the time limit.
      if(this.overLimit)return this.end('limit','step-limit');
      this.overLimit=true;
      return this.finishCalls(calls,calls.map(c=>({callId:c.call_id,name:c.name,output:'Stopped at the '+MAX_STEPS+'-step limit for one request.'})),{respond:false});
    }
    // Pass 1: every call must decode and be new. One bad call refuses the response. IDs are saved before anything runs.
    const plan=[];let bad=null;
    for(const call of calls){
      try{
        if(typeof call.call_id!=='string'||!call.call_id||call.call_id.length>200||this.host.seen.has(call.call_id))throw Error('A repeated call ID was discarded.');
        plan.push({call,args:this.host.decode(call)});
      }catch(err){bad=bad??err;}
    }
    used();
    if(bad)return this.finishCalls(calls,calls.map(c=>({callId:c.call_id,name:c.name,output:refusal(safeText(bad.message))})),{respond:false});
    // Pass 2: run one after the other. A barge-in soft-aborts the running call; Stop hard-aborts everything.
    this.soft=new AbortController();this.working=true;this.status('acting');
    const results=[];let image;
    for(const {call,args} of plan){
      if(this.ended)return;
      let output;
      try{
        const r=await this.host.run(call,args,{signal:this.soft.signal,hardSignal:this.hard.signal});
        output=r.output;if(r.image)image=r.image;
      }catch(err){
        if(this.ended)return;
        output=this.soft.signal.aborted?'Interrupted by the user. The call may have partly run. Check before repeating it.':'Action stopped: '+safeText(err?.message??'failed');
      }
      results.push({callId:call.call_id,name:call.name,output});
      this.touch();
    }
    const respond=!this.soft.signal.aborted;
    this.working=false;this.soft=null;
    this.finishCalls(calls,results,{image,respond});
  }
  // Sends results back as untrusted data. The model answers unless this was a refusal or the user spoke over the call.
  finishCalls(calls,results,{image,respond=false}={}){
    if(this.ended)return;
    this.working=false;
    this.conn?.sendToolResults(results.map(r=>({callId:r.callId,name:r.name,output:JSON.stringify({untrusted_result:String(r.output).slice(0,MAX_OUTPUT)})})),{image,respond});
    if(!this.speaker.playing)this.status(respond?'thinking':'listening');
  }
  // A typed or clicked message from the app (an answer to a question). The model answers it.
  sendText(text){if(!this.ended&&this.began){this.touch();this.conn?.sendText(String(text));}}
  // Context for the model that needs no answer (a worker result).
  note(text){if(!this.ended&&this.began)this.conn?.sendText(String(text),{respond:false});}
  // Closes everything. Idempotent. Order: input and microphone, speaker, socket, cursor restore.
  end(reason='stopped',code){
    if(this.ended)return;
    this.ended=true;
    clearTimeout(this.idleTimer);clearTimeout(this.capTimer);this.unsubIdle?.();
    const durationSec=this.began?Math.round((Date.now()-this.startedAt)/1000):0;
    this.teardown();
    try{this.host.restoreCursor?.();}catch{/* the profile marker repairs it */}
    this.diagEnd(reason,diagCode(reason,code),durationSec);
    // A reply that was waiting for Whisper is still written, before the end note.
    this.wordsWake?.();
    if(this.held){this.host.record('assistant',this.held,{origin:'live'});this.held=null;}
    if(this.began){
      this.host.record('system','Live session ended: '+(CODE_REASONS[code]??REASONS[reason]??reason)+', '+clock(durationSec*1000)+'.');
      this.host.ended?.({reason,code:diagCode(reason,code),durationSec});
    }
  }
  teardown(){
    this.ended=true;
    this.hard.abort();this.soft?.abort();
    this.mic.abort();this.muteMic(false);
    try{this.speaker.close();}catch{/* already closed */}
    try{this.conn?.close(1000);}catch{/* already closed */}
  }
  diagEnd(reason,code,durationSec=0){
    this.host.diag?.({stage:'live',provider:this.provider.short,phase:'end',code,durationSec,turns:this.turns,toolCalls:this.toolCalls,bargeIns:this.bargeIns,...this.wireStats()});
  }
  // The echo guard (`speakers`): the time the microphone was muted is counted for the end row.
  muteMic(on){
    this.voice.mute?.(on);
    if(on&&!this.mutedAt)this.mutedAt=Date.now();
    else if(!on&&this.mutedAt){this.wire.mutedMs+=Date.now()-this.mutedAt;this.mutedAt=0;}
  }
  noteLevel(level){
    if(!Number.isFinite(level))return;
    this.wire.levelMax=Math.max(this.wire.levelMax,Math.min(100,Math.round(level)));
    if(level>0)this.wire.levelFrames++;
  }
  // Server event type names only (the adapters' `onWire`), at most WIRE_TYPES distinct names; the rest count as `other`.
  countWire(type){
    const m=this.wire.events;
    let key=typeof type==='string'&&WIRE_TYPE.test(type)?type:'invalid';
    if(!m.has(key)&&m.size>=WIRE_TYPES-1)key='other';
    m.set(key,(m.get(key)??0)+1);
  }
  countSoft(code){
    const key=CODES[code]??'unexpected',m=this.wire.soft;
    if(m.has(key)||m.size<SOFT_CODES)m.set(key,(m.get(key)??0)+1);
  }
  // A server error code/type name (the adapters check it with errorName): counted, at most SOFT_CODES names; `fatal` also keeps it as the reason of the end.
  countName(name,fatal=false){
    if(typeof name!=='string'||!WIRE_TYPE.test(name))return;
    if(fatal&&!this.wire.errorName)this.wire.errorName=name;
    const m=this.wire.names;
    if(m.has(name)||m.size<SOFT_CODES)m.set(name,(m.get(name)??0)+1);
  }
  wireStats(){
    const w=this.wire;
    return {framesSent:w.frames,bytesSent:w.bytes,levelMax:w.levelMax,levelFrames:w.levelFrames,mutedMs:w.mutedMs,events:Object.fromEntries(w.events),softErrors:Object.fromEntries(w.soft),
      errorNames:Object.fromEntries(w.names),...(w.errorName?{errorName:w.errorName}:{})};
  }
}

// What the engine and the settings use: list the providers that can do Live, build an adapter for one, test one without audio.
// `offline` (the demo) hides the host, because nothing is sent anywhere.
export function createLive({settings,WebSocket=globalThis.WebSocket,fetch=globalThis.fetch,offline=false}){
  const offered=(c,format)=>Boolean(LIVE_FORMATS[format]&&PRESETS[c.preset]?.formats.includes(format));
  // The Live models the user added to this server: entries whose API format is a Live format of its preset.
  const entriesOf=c=>Object.entries(c.models??{}).filter(([,m])=>offered(c,m.format)&&!m.hidden).map(([name,m])=>({name,format:m.format}));
  // The Live models of a server: only the added ones. Gemini has no model rows, so its preset default counts as added (and is always on).
  const liveModels=c=>{const def=PRESETS[c.preset]?.live,gemini=c.preset==='gemini'&&def&&offered(c,def)?[{name:LIVE_FORMATS[def].model,format:def}]:[];return [...gemini,...entriesOf(c)].filter((m,i,all)=>all.findIndex(x=>x.name===m.name)===i);};
  // Model and Live format of a server: the chosen Live model, else its first one. A chosen name that is not an added Live model (typed earlier, removed)
  // is `missing`: the view keeps the first model's format, but the name is never used (no switch to another model; the engine refuses to start).
  const resolve=c=>{
    const chosen=c.options?.live?.model,all=liveModels(c),entry=all.find(m=>m.name===chosen);
    if(entry)return {model:entry.name,format:entry.format};
    if(chosen)return {model:chosen,format:all[0]?.format,missing:true};
    return {model:all[0]?.name,format:all[0]?.format};
  };
  // The speech-to-text models of a server (type `stt` by modelKind, not hidden): its realtime transcription choices besides Whisper on this PC.
  const sttOf=c=>Object.entries(c.models??{}).filter(([name,m])=>!m.hidden&&modelKind(name,m.format??c.defaultFormat,m.kind)==='stt').map(([name])=>name);
  // Realtime transcription: the saved choice if it is Whisper on this PC or a speech-to-text model of this server that is on; with none saved, the first one
  // that is on, else Whisper. A saved model that is off, removed or not speech-to-text is never used: Whisper is used and shown as chosen (never silent).
  // `transcribeModels` = the on models (the list), `transcribeOffModels` = the off ones (the hint), `transcribeChosen` = the saved value.
  // A model that is not supported yet (STT_UNSUPPORTED, MAI-Transcribe) is listed but never used, not even as the first one: like an off one, Whisper is used.
  const transcription=(c,isOff)=>{
    const all=sttOf(c),on=all.filter(name=>!isOff(name)),usable=on.filter(name=>!STT_UNSUPPORTED.test(name)),saved=c.options?.live?.transcribe;
    const transcribe=saved===LIVE_WHISPER||usable.includes(saved)?saved:saved===undefined&&usable.length?usable[0]:LIVE_WHISPER;
    return {transcribe,transcribeChosen:saved,transcribeModels:on,transcribeOffModels:all.filter(name=>isOff(name))};
  };
  const make=(config,format)=>LIVE_FORMATS[format].create({config:viewFor(config,format),getKey:()=>settings.getKey(config.id),WebSocket,fetch});
  // A server with a key but no added Live model is not a Live choice.
  const usable=c=>c.enabled&&liveModels(c).length>0&&settings.hasKey(c.id);
  // `off(serverId/model)` is true for a model the user switched off (Models & servers, Use this model). Off models leave `models`;
  // `modelOff` marks a chosen Live model that is off (it is not used). Realtime only: `transcribe` (a server model or LIVE_WHISPER) and the lists of `transcription`. `modelMissing` marks a saved Live model that is not added (it is not used either). Gemini has no model rows, so it is always on.
  const view=(c,off=()=>false)=>{
    const {model,format,missing}=resolve(c),d=LIVE_FORMATS[format],o=c.options?.live??{},isOff=c.preset==='gemini'?()=>false:name=>off(c.id+'/'+name);
    let host=null;try{host=offline?null:new URL(viewFor(c,format).baseURL).host;}catch{/* no host to show */}
    const models=liveModels(c).filter(m=>!isOff(m.name));
    return {id:c.id,label:c.label,preset:c.preset,kind:format,format,model,voice:o.voice??d.voice,...(format==='realtime'?transcription(c,isOff):{}),route:d.route,short:d.short,host,models,voices:d.voices,
      ...(missing?{modelMissing:true}:model&&isOff(model)?{modelOff:true}:{})};
  };
  return {
    list:off=>settings.list().filter(usable).map(c=>view(c,off)),
    adapter(id,off){const c=settings.get(id);return c&&usable(c)?{info:view(c,off),connect:o=>{if(resolve(c).missing)throw Error('This Live voice model is not added. Add it under Models & servers, or choose another one.');return make(c,resolve(c).format).connect(o);}}:null;},
    // Voice settings: the Live model, voice and (realtime) transcription model of one server. Other keys are ignored. A model that is not an added Live model of this server is refused. A new format drops the old voice and transcription model unless the same change sets them.
    setOptions(id,patch){
      const c=settings.get(id);
      if(!c||!usable(c))throw Error('Choose a provider that offers Live voice and has a saved key.');
      if(typeof patch.model==='string'&&patch.model&&!liveModels(c).some(m=>m.name===patch.model))throw Error('This model is not an added Live model on this server, so it has no Live format here. Add it under Models & servers with a Live API format first.');
      const live={...(c.options?.live??{})},before=resolve(c).format;
      for(const k of ['model','voice','transcribe']){
        if(patch[k]===undefined)continue;
        if(patch[k]===null||patch[k]==='')delete live[k];
        else if(typeof patch[k]==='string')live[k]=patch[k];
        else throw Error('The Live '+k+' is not valid.');
      }
      const next={...c,options:{...c.options,live}};
      const after=resolve(next).format;
      if(!after)throw Error('This model has no Live format on this server. Add it under Models and choose a Live API format first.');
      if(patch.transcribe&&after!=='realtime')throw Error('Only OpenAI Realtime uses a transcription model.');
      if(patch.transcribe&&STT_UNSUPPORTED.test(patch.transcribe))throw Error('This transcription model is not supported yet. Choose another one, or Whisper on this PC.');
      if(patch.transcribe&&patch.transcribe!==LIVE_WHISPER&&!sttOf(c).includes(patch.transcribe))throw Error('This transcription model is not a speech-to-text model of this server. Add it under Models & servers first, or choose Whisper on this PC.');
      if(after!==before){if(patch.voice===undefined)delete live.voice;if(patch.transcribe===undefined)delete live.transcribe;}
      settings.save(next);
      return view(settings.get(id));
    },
    // Check (E6): one session per model, opened without audio and closed at once. A format with no adapter here answers `error`.
    async check(id,model,format,{signal}={}){
      const c=settings.get(id);
      if(!c||!offered(c,format))return {code:'error'};
      return make(c,format).check({model,signal});
    },
    async test(id,{signal}={}){
      const c=settings.get(id),format=c&&resolve(c).format;
      if(!format)throw Error('That provider does not offer Live voice.');
      return make(c,format).test({signal});
    }
  };
}
