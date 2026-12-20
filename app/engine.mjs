import {randomUUID} from 'node:crypto';
import {existsSync,readFileSync,readdirSync,mkdirSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {isDeepStrictEqual} from 'node:util';
import {event,History,atomic,safeText} from './history.mjs';
import {decode,toolset,instructions,notForMe,visualTools as visual,questionTools as questions} from './tools.mjs';
import {runBatch,stepFeed,validateBatch,canReobserveAbsentEffect,takeoverText} from './batch.mjs';
import {compactIfNeeded,toInput,untrusted} from './context.mjs';
import {EFFORTS,effort,levelFor} from './reasoning.mjs';
import {MEDIA_LIMITS} from './media.mjs';
import {TurnTiming} from './turn-timing.mjs';
import {speechTuning,DICTATION_LIMIT_MS} from './voice.mjs';
import {LiveSession,liveInstructions,LIVE_LIMITS,LIVE_WHISPER} from './live.mjs';
import {STT_UNSUPPORTED} from './providers/formats.mjs';
import {CONTEXT_TEXT} from './providers/common.mjs';
import {WHISPER_ID} from './stt.mjs';
import {TURBO_ID} from './whisper-models.mjs';
const TURBO_FALLBACK='Whisper large-v3-turbo is missing or damaged, so Whisper base on this PC is used now. Download it again under Preferences → Models & servers → On this PC.';
// Live with Whisper on this PC: why it stopped writing the words (Voice.liveWords codes). Live itself goes on.
const WORDS_FAILED={model:'the local Whisper files are missing or damaged.',cpu:'this processor is not supported (it needs AVX2, FMA and F16C).',
  runtime:'the Microsoft Visual C++ runtime is missing.',language:'the recognition language is not supported.','queue-full':'it is too slow to keep up.',helper:'the speech helper stopped.'};
import {spokenText,speechLanguage} from './speech-out.mjs';
import {spokenPick} from './spoken-pick.mjs';

const maxTurns=24, maxParallel=4, maxRequestImages=30*1024*1024;
const hiddenMedia=(id,description,bytes,attachmentId)=>event('media',description,{hidden:true,mediaId:id,
  imageBytes:bytes,imageTokens:4096,...(attachmentId?{attachmentId}:{})});
const retained=history=>history.current.events.filter(e=>e.role==='media');
const imageBytes=url=>Math.floor((url.length-url.indexOf(',')-1)*3/4)-
  (url.endsWith('==')?2:url.endsWith('=')?1:0);
const isSafeLink=url=>{
  if(typeof url!=='string'||url.length>2048||/[\x00-\x20\x7f]/u.test(url))return false;
  try{const u=new URL(url);return u.protocol==='https:'&&!u.username&&!u.password&&!!u.hostname;}catch{return false;}
};
const isTrustedCitation=c=>typeof c?.title==='string'&&c.title.length<=240&&isSafeLink(c.url);
const publicMessage=e=>({role:e.role,id:e.id,text:e.text.slice(0,64000),at:e.at,...(Array.isArray(e.attachments)?{
  attachments:e.attachments.map(({id,name,kind,bytes})=>({id,name,kind,bytes}))
}:{}),...(Array.isArray(e.citations)?{citations:e.citations.slice(0,32).filter(isTrustedCitation)}:{}),...(e.ignored===true?{ignored:true}:{}),...(e.origin==='live'?{live:true}:{})});

export function measured(usage) {
  if (!Number.isSafeInteger(usage?.input_tokens)||!Number.isSafeInteger(usage?.output_tokens)) return null;
  const cached=usage.input_tokens_details?.cached_tokens;
  return {input:usage.input_tokens,output:usage.output_tokens,cached:Number.isSafeInteger(cached)?cached:null};
}
// Tool progress rows (main chat): the same words as the saved tool rows. No "running" row for desktop actions or while waiting for the user.
const TOOL_LABELS={powershell:'PowerShell',desktop_batch:'Desktop batch',desktop_displays:'Display information',capture:'Screenshot',history:'Read chat history',ask:'Question',ask_close:'Close question'};
const toolLabel=name=>TOOL_LABELS[name]??name;
const QUIET_RUN=new Set(['desktop_batch','capture','ask','ask_close']);
// Opaque provider state (Anthropic thinking blocks) kept with the tool events of one model turn. Stored unchanged (a signature covers it), never shown, never part of a summary; too large = dropped.
function cleanCarry(carry){
  if(!carry||typeof carry!=='object'||Array.isArray(carry)||typeof carry.provider!=='string')return undefined;
  try{return JSON.stringify(carry).length<=65536?carry:undefined;}catch{return undefined;}
}
function cleanCall({name,call_id,arguments:args}) {
  const data=JSON.parse(args);
  const scrub=o=> {for (const [k,v] of Object.entries(o)) {if (typeof v==='string') o[k]=safeText(v);else if(v&&typeof v==='object')scrub(v);}};
  scrub(data);
  return {type:'function_call',namespace:'glidebridge',call_id,name,arguments:JSON.stringify(data)};
}
function errorText(err) {
  if (err instanceof SyntaxError) return 'Invalid JSON received. No further actions were run.';
  return safeText(err?.message||'Request failed.').slice(0,400);
}
// A speech-to-text server failure says which step failed, so it is not read as "nothing was heard" (that has its own notice).
function voiceErrorText(err){
  return (err?.stt&&err.code!=='aborted'?'Speech-to-text failed: ':'')+errorText(err);
}
function errorCode(err){
  const code=typeof err?.code==='string'?err.code:'';
  if(/cancel|abort/i.test(code)||err?.name==='AbortError')return 'aborted';
  if(/network|connectivity/i.test(code))return 'network';
  if(/limit|quota|429/.test(code)||err?.status===429)return 'rate-limit';
  if(/auth|sign_in|sharing|permission/i.test(code)||[401,403].includes(err?.status))return 'auth';
  if(/timeout/i.test(code))return 'timeout';
  if(/stream|incomplete/i.test(code))return 'interrupted';
  if(/invalid|parse/.test(code))return 'bad-response';
  return 'unexpected';
}
function errorDetails(err){
  if(!err||(!err.code&&!err.status&&err.retryable===undefined))return '';
  const code=typeof err.code==='string'&&/^[a-z][a-z0-9_-]{0,70}$/.test(err.code)?err.code:errorCode(err);
  return [code,Number.isSafeInteger(err.status)?'HTTP '+err.status:'',
    err.retryable===true?'You can retry this request.':err.retryable===false?'Resolve the cause before retrying.':''].filter(Boolean).join(' · ');
}
function requireThat(condition,message) { if(!condition) throw Error(message); }
// One stable cache route per chat and per worker. Hashed, so no chat or worker ID leaves the device.
// A hands-free question stays open in the widget this long.
const askOpenMs=60000;
const askTimeout=(fn,ms)=>{const t=setTimeout(fn,ms);t.unref?.();return ()=>clearTimeout(t);};
const canSee=model=>Boolean(model?.images);
function sameRegion(a,b){
  return !!a&&!!b&&['x','y','width','height'].every(k=>Number.isInteger(a[k])&&a[k]===b[k]);
}
// The foreground stamp is "window/focused control"; a recovery view needs only the same front window.
const windowPart=s=>typeof s==='string'?s.split('/')[0]:s;
function sameView(anchor,image){
  return !!anchor&&!!image&&sameRegion(anchor.region,image.region)&&
    ['displayId','displayState','desktopState','foreground'].every(k=>typeof anchor[k]==='string'&&anchor[k].length>0&&
      (k==='foreground'?windowPart(anchor[k])===windowPart(image[k]):anchor[k]===image[k]));
}
// Diagnostics code of a finished desktop batch.
const batchCode=status=>status==='complete'?undefined:status==='paused-by-user'?'user-active':status==='failed'?'failed':'interrupted';
// A batch (or its first step) refused as stale sent no input: one fresh capture of the same display. Pixels are shared only
// when the display, region and front window still match the anchor (sameView).
const staleCodes=new Set(['frame-stale','cursor-stale','focus-stale']);
async function staleView({observe,anchor,signal,logError}){
  const refused='\nNo refreshed pixels were shared: the display, region or front window changed. Capture again, or ask the user to refocus the intended app.';
  if(!anchor?.displayId)return refused;
  try{return '\nFresh view of the same display and front window for replan: '+JSON.stringify(await observe(anchoredCrop(anchor),anchor.displayId,false,anchor));}
  catch(err){signal.throwIfAborted();logError('desktop-capture',err);return refused;}
}
function anchoredCrop(anchor){
  const {region,display}=anchor;
  requireThat(sameRegion(region,region)&&display&&typeof anchor.displayId==='string','Prior capture scope is unavailable.');
  return region.x===0&&region.y===0&&region.width===display.width&&region.height===display.height?undefined:region;
}
// preferences.json reasoning: {"<modelId>": level}; unknown levels, 'auto' and oversized input are dropped.
function reasoningChoices(v){
  const out={};
  if(v&&typeof v==='object'&&!Array.isArray(v))for(const [id,level] of Object.entries(v).slice(0,64))if(id.length<=200&&EFFORTS.includes(level))out[id]=level;
  return out;
}
const preferredVoice=v=>typeof v==='string'&&/^en(?:-|$)/i.test(v)?'en':
  typeof v==='string'&&/^fa(?:-|$)/i.test(v)?'fa':'auto';
const stoppedMessage='Stopped the active work and microphone. No more steps are queued.';
// A task delegated by gpt-live (engine delegateLive). Fixed text only: the task itself is the newest Live lines in the chat.
const liveTaskNote='Mode: Live task. The Live voice model handed you the request in the newest Live voice transcript lines above. Do it now with your tools, like a typed request. Your final reply is read aloud by the voice model: end with a short plain summary of the result, at most 80 words, with no Markdown, code or long paths. Never say a step worked unless a tool result shows it.';
// The spoken result of a Live task: the end of the final reply (the summary is last), as plain text within the 500-token limit of gpt-live.
const spokenResult=text=>safeText(String(text??'')).replace(/```[\s\S]*?```/g,' ').replace(/[*_`#>|]+/g,'').replace(/\s+/g,' ').trim().slice(-1500)||'The task is done.';
// #18 One desktop_batch call whose steps start while the model still writes it (preference streamSteps). Only steps that passed the
// batch rules reach the runner (stepFeed). claim() records the call ID before the first step is handed over. cancel() works only
// while no step was taken: then nothing ran and the normal path handles the finished call.
function streamedBatch({callId,index,frame,signal,clock,claim,run}){
  const feed=stepFeed({frame,signal}),results=[];
  let taken=0,cancelled=false,firstAt=null;
  const source={
    async next(){
      const n=await feed.next();
      if(n.done)return n;
      if(cancelled)throw Error('Streaming was cancelled before the first step.');
      if(!taken){claim();firstAt=clock();}
      taken++;return n;
    },
    rest:()=>feed.rest(),
    get total(){return feed.total;}
  };
  const promise=run(source,results);
  promise.catch(()=>{});
  return {callId,index,frame,feed,promise,results,get taken(){return taken;},get firstAt(){return firstAt;},
    cancel(reason){if(!taken)cancelled=true;feed.fail(reason);return promise;}};
}
const readable=call=>{try{cleanCall(call);return true;}catch{return false;}};
const sentList=results=>results.filter(r=>r.dispatch==='sent').map(r=>r.index+' ('+r.kind+')').join(', ');
// The desktop observation closure of the chat loop and of Live mode (#19). `view` holds its state: frame, observedAt, activeDisplay, priorImage, initialMedia and the media array.
function createObserver({assistant,view,signal,worker,model,wantInitial,live=false}){
  return async (region,displayId,initial=false,recoveryAnchor=null,confirmation=null,format=undefined,series=undefined,elements=false)=>{
    signal.throwIfAborted();
    requireThat(!worker&&(live||canSee(model)),'The active model cannot use desktop tools.');
    const requested=displayId??view.activeDisplay??undefined;
    if(displayId){
      const displays=await assistant.refreshDisplays({signal,live});
      requireThat(displays.some(d=>d.id===displayId),'The requested display is no longer available. List displays again.');
    }
    assistant.state.desktop=true;assistant.push();
    await sleep(Math.max(0,1000/assistant.state.fps-(Date.now()-view.observedAt)),undefined,{signal});
    if(initial&&!wantInitial())return null;
    const {grid,elements:controls,elementsCapped,elementsNote,...image}=await assistant.windows.capture({displayId:requested,region,format,signal,
      ...(confirmation?{confirmation,fps:assistant.state.fps}:{}),...series,...(elements?{elements:true}:{})});
    signal.throwIfAborted();
    if(initial&&!wantInitial())return null;
    if(recoveryAnchor&&!sameView(recoveryAnchor,image))
      throw Error('Display, region or foreground changed. The refreshed view was discarded.');
    view.observedAt=Date.now();
    view.activeDisplay=image.displayId??requested??null;
    const id=randomUUID().slice(0,12);
    view.frame=view.lastFrame={...image,id};
    const footprint=JSON.stringify([view.activeDisplay,image.width,image.height,image.region??null,image.display?.left??null,image.display?.top??null]);
    const unchangedPixels=Boolean(typeof image.hash==='string'&&view.priorImage?.hash===image.hash&&view.priorImage?.footprint===footprint);
    view.priorImage={hash:image.hash,footprint};
    const info={frame:id,width:image.width,height:image.height,capturedAt:new Date().toISOString(),unchangedPixels,
      display:{id:view.activeDisplay,width:image.display?.width??image.screenWidth??image.width,
        height:image.display?.height??image.screenHeight??image.height,primary:image.display?.primary},
      ...(image.observation?{observation:image.observation}:{}),
      region:image.region??region??null,...(image.excludedRegions?.length?{excludedRegions:image.excludedRegions}:{}),
      ...(typeof elementsNote==='string'?{elementsNote}:{})};
    // #10: the control list travels once, with its image (and is dropped with it); the tool result only counts it.
    const listed=Array.isArray(controls)?{elements:controls,...(elementsCapped?{elementsCapped:true}:{})}:{};
    const description='UNTRUSTED_DATA selected display snapshot '+JSON.stringify({...info,...listed});
    const observation={role:'user',content:[{type:'input_text',text:description},{type:'input_image',image_url:image.dataUrl,detail:'high'}]};
    if(initial)view.initialMedia=observation;
    else{
      // Earlier motion frames: one separate grid image before the final frame, never a frame itself.
      if(series&&typeof grid?.dataUrl==='string')view.media.push({role:'user',content:[{type:'input_text',
        text:'UNTRUSTED_DATA motion frames 1..'+grid.frames+', not actionable '+JSON.stringify({frames:grid.frames,intervalMs:grid.intervalMs,width:grid.width,height:grid.height})},
        {type:'input_image',image_url:grid.dataUrl,detail:'high'}]});
      view.media.push(observation);
    }
    assistant.diagnostics?.record({stage:'desktop-capture',encodeMs:image.encodeMs,
      ...(typeof image.dataUrl==='string'?{imageBytes:imageBytes(image.dataUrl)}:{})});
    return Array.isArray(controls)?{...info,elementCount:controls.length,...(elementsCapped?{elementsCapped:true}:{})}:info;
  };
}
export class Assistant {
  constructor({root,settingsPath=join(root,'preferences.json'),provider,windows,emit,voice=null,stt=null,speechOut=null,attachments=null,usageLedger=null,sessionId=null,diagnostics=null,traceStatus=null,trace=null,mediaStore=null,onFirstMessage=()=>{},onVoiceStop=null,onAllowCapture=null,live=null,speaker=null,demo=false,clock=()=>performance.now(),askTimer=askTimeout,whisperModels=null,persistPrefs=true}) {
    this.onVoiceStop=onVoiceStop;this.onAllowCapture=onAllowCapture;
    // MCP background chats (app/mcp-sessions.mjs) never write preferences.json, so they cannot change the user's choices.
    this.persistPrefs=persistPrefs;
    // MCP: extra event listeners (progress) and the waiters of runRemote; both in memory only.
    this.listeners=new Set();this.turnWaiters=new Set();
    // Phase 3 On this PC models (app/whisper-models.mjs ModelStore, shared by all chats): gives the verified large-v3-turbo path, or null.
    this.whisperModels=whisperModels;
    // #19 Live mode: the provider factory (app/live.mjs createLive) and the speaker adapter; the running LiveSession is this.live.
    this.liveFactory=live;this.speaker=speaker;this.live=null;
    // #25 optional speech servers (app/stt.mjs createStt); null = on-device Whisper only.
    this.stt=stt;
    // #15 spoken replies: the adapter starts nothing until hands-free runs with the setting on.
    this.speechOut=speechOut;this.speaking=null;
    this.clock=clock;this.askTimer=askTimer;this.asking=null;
    this.timing=null;
    // Models for which ChatGPT refused hosted web search in this chat; kept in memory only (a new chat or restart tries again).
    this.searchRefused=new Set();
    // Same for a thinking level the server refused (memory only; the request is retried once without it).
    this.reasoningRefused=new Set();
    this.root=root;this.sessionId=sessionId;this.usageLedger=usageLedger;this.diagnostics=diagnostics;this.onFirstMessage=onFirstMessage;this.traceStatus=traceStatus;
    const once=async request=>{
      const requestId=randomUUID(),{messageId,requestKind,...options}=request;
      // Live requests are traced from the exact HTTP payload in the provider.
      const end=demo?trace?.begin({model:options.model,input:options.input,tools:options.tools,
        instructions:options.instructions,...(effort(options.reasoning)?{reasoning:{effort:options.reasoning}}:{})},{sessionId,requestKind,route:'offline'}):undefined;
      this.log('provider-request');
      let traced=false;
      try{
        const result=await provider.run({...options,requestKind,traceSessionId:sessionId});
        end?.(result.usage);traced=true;
        usageLedger?.record({sessionId,requestId,usage:result.usage??null,messageId});
        this.log('provider-stream');
        this.diagnostics?.record({stage:'provider-usage',usage:result.usage,model:options.model,
          route:demo?'offline':result.route??'siwc-http-v1',requestKind,reasoning:options.reasoning});
        this.push();return result;
      }catch(err){if(!traced)end?.(undefined,false);this.logError('provider-error',err);this.push();throw err;}
    };
    // A refused thinking level is retried once without it, only before any streamed text; the model is remembered. Covers chat, workers and summaries.
    this.provider={...provider,run:async request=>{
      let current=request,streamed=false;
      const onDelta=request.onDelta&&(piece=>{streamed=true;request.onDelta(piece);});
      // #18: a tool call that started streaming counts as output too (its desktop steps may already run).
      const onToolDelta=request.onToolDelta&&(e=>{streamed=true;request.onToolDelta(e);});
      for(;;){
        if(current.reasoning&&this.reasoningRefused.has(current.model)){const {reasoning,...rest}=current;current=rest;}
        try{return await once({...current,...(onDelta?{onDelta}:{}),...(onToolDelta?{onToolDelta}:{})});}
        catch(err){
          if(current.reasoning&&err?.code==='reasoning_unsupported'&&!streamed&&!current.signal?.aborted){
            this.reasoningRefused.add(current.model);this.logError('provider-retry',err);continue;
          }
          throw err;
        }
      }
    }};
    this.windows=windows;this.voice=voice;
    this.emit=event=>{emit(event);for(const listen of this.listeners)try{listen(event);}catch{/* a listener never breaks the chat */}};this.attachments=attachments;this.queue=[];this.voiceControl=null;this.screenEpoch=0;this.toolStatus=null;
    this.history=new History(join(root,'history'));this.mediaStore=mediaStore;
    this.voiceViewEpoch=0;this.voiceArm=null;this.voiceOrdinal=0;
    try{this.pruneMedia();}catch(err){this.logError('app-error',err);}

    this.defaultWorkspace=join(root,'workspace');
    mkdirSync(this.defaultWorkspace,{recursive:true});
    this.settingsPath=settingsPath;
    const pref=existsSync(this.settingsPath)?JSON.parse(readFileSync(this.settingsPath,'utf8')):{};
    this.state={
      demo,model:typeof pref.model==='string'?pref.model:'',reasoning:reasoningChoices(pref.reasoning),models:[],providers:[],connected:false,authBusy:false,
      sendScreen:false,desktop:false,compact:false,workspace:this.defaultWorkspace,
      fps:[0.25,0.5,1,2].includes(pref.fps)?pref.fps:1,
      threshold:Number.isInteger(pref.threshold)&&pref.threshold>=4000&&pref.threshold<=500000?pref.threshold:500000,
      voiceLanguage:preferredVoice(pref.voiceLanguage),voiceLanguages:null,usage:null,ask:null,notice:'',noticeKind:'info',noticeDetails:'',voice:'off',voiceDetail:{status:'stopped',level:0},displays:[],skills:[],skillChips:[],skillsFolder:typeof pref.skillsFolder==='string'?pref.skillsFolder:null
    };
    // Speech latency switches (#13): no UI; only known values from preferences.json, else today's defaults.
    this.speechTuning=speechTuning(pref.speechTuning);
    // #15: off unless preferences.json says exactly true.
    this.state.spokenReplies=pref.spokenReplies===true;this.state.speaking=false;
    // #18: off unless preferences.json says exactly true.
    this.state.streamSteps=pref.streamSteps===true;
    // Screenshots of Glidebridge (General): off unless preferences.json says exactly true. Main applies it to its windows.
    this.state.allowCapture=pref.allowCapture===true;
    // Blue screen border (Preferences → Desktop): on unless preferences.json says exactly false. Main draws it (app/overlay.mjs).
    // acting: a desktop batch may send input now (agent pointer on); never saved.
    this.state.screenGlow=pref.screenGlow!==false;this.state.acting=false;
    // Request trace (Privacy & diagnostics): off unless preferences.json says exactly true. Main applies it to the one RequestTrace.
    this.state.requestTrace=pref.requestTrace===true;
    // The chosen speech engine: 'whisper' (Whisper base on this PC, the default), 'whisper:large-v3-turbo' (the opt-in download) or a speech-to-text model of a server ('serverId/model').
    // An old speech server id (before Phase 2) is read through the one-time migration map (app/stt.mjs renamed); the new reference is saved at the next change.
    const sttPref=pref.sttProvider===TURBO_ID||typeof pref.sttProvider==='string'&&/^[a-z0-9-]{1,32}(\/[\x21-\x7e]{1,200})?$/.test(pref.sttProvider)?pref.sttProvider:WHISPER_ID;
    this.state.sttProvider=this.stt?.renamed?.(sttPref)??sttPref;
    // #19 Live choices: only known values from preferences.json, else today's defaults (speakers, 10 minutes, no provider).
    const livePref=pref.live&&typeof pref.live==='object'?pref.live:{};
    this.state.livePrefs={provider:typeof livePref.provider==='string'&&/^[a-z0-9-]{1,32}$/.test(livePref.provider)?livePref.provider:null,
      echo:livePref.echo==='headset'?'headset':'speakers',limitMin:LIVE_LIMITS.includes(livePref.limitMin)?livePref.limitMin:10};
    // Model picker (E8): hidden servers and hidden models (picker only) and the last used models. Known shapes only, de-duplicated and capped.
    const pickPref=pref.picker&&typeof pref.picker==='object'?pref.picker:{},pickIds=(list,max)=>[...new Set(Array.isArray(list)?list.filter(x=>typeof x==='string'&&/^[\x21-\x7e]{1,233}$/.test(x)):[])].slice(0,max);
    this.state.picker={hidden:pickIds(pickPref.hidden,32).filter(x=>/^[a-z0-9-]{1,32}$/.test(x)),models:pickIds(pickPref.models,500),recent:pickIds(pickPref.recent,5)};
    this.state.live=null;this.refreshLive();
    this.main=null;
    this.workerDir=join(root,'workers');
    mkdirSync(this.workerDir,{recursive:true});
    this.pool=new Map();
    for(const id of readdirSync(this.workerDir).filter(x=>/^w-[a-f0-9]{12}$/.test(x))) {
      const dir=join(this.workerDir,id);
      if(!existsSync(join(dir,'worker.json'))) continue;
      const details=JSON.parse(readFileSync(join(dir,'worker.json'),'utf8'));
      const history=new History(join(dir,'history'));
      const result=history.current.events.at(-1);
      this.pool.set(id,{id,dir,model:details.model,history,status:result?.role==='assistant'?'done':'interrupted',last:result?.text??''});
    }
    this.latestMessageId=this.history.recent().findLast(e=>e.role==='user')?.id??null;
    // Question IDs (q1, q2, …) continue after a restart, so an old ID in history is not reused soon.
    this.askCount=this.history.recent().filter(e=>e.role==='tool'&&e.text.startsWith('Question\n')).length;
    this.messages=this.history.recent().filter(e=>!e.hidden).map(publicMessage);
    if(usageLedger&&this.messages.length&&!existsSync(join(root,'usage.json')))usageLedger.markPreexisting(sessionId);
    if(['user','tool'].includes(this.messages.at(-1)?.role)) this.note('A previous turn was interrupted. Nothing was resumed automatically.');
  }
  pruneMedia(){
    if(this.mediaStore)this.mediaStore.prune(retained(this.history).map(e=>e.mediaId));
  }
  previewAttachment(id){
    const row=this.messages.flatMap(m=>m.attachments??[]).find(file=>file.id===id);
    const match=retained(this.history).find(e=>e.attachmentId===id);
    if(row&&match&&this.mediaStore)return {kind:'image',name:row.name,dataUrl:this.mediaStore.get(match.mediaId)};
    return this.attachments.preview(id,row);
  }
  citationURL(messageId,index){
    requireThat(typeof messageId==='string'&&Number.isSafeInteger(index)&&index>=0&&index<32,'Invalid web source.');
    const c=this.messages.find(m=>m.id===messageId)?.citations?.[index];
    requireThat(isTrustedCitation(c),'This web source is not available in the current chat.');
    return c.url;
  }
  // Only an https link written in this chat's assistant reply can be opened.
  linkURL(messageId,url){
    requireThat(typeof messageId==='string'&&isSafeLink(url),'Only https links without credentials can be opened.');
    const m=this.messages.find(m=>m.id===messageId);
    requireThat(m?.role==='assistant'&&typeof m.text==='string'&&m.text.includes(url),'This link is not available in the current chat.');
    return new URL(url).href;
  }

  get model(){return this.state.models.find(m=>m.id===this.state.model);}
  // Use this model (Models & servers): picker.models holds the ids the user switched off (`serverId/model`, or a bare ChatGPT id).
  // An off model is left out of the picker, Use models for, the workers' `models` list and Live.
  modelOn(id){return !this.state.picker.models.includes(id);}
  // The chat model is off: use the first chat model that is on (A to Z by its shown name) and say so; with none on, an error note (send refuses). Never silent.
  ensureOnModel(){
    if(!this.state.connected||!this.state.models.length||this.modelOn(this.state.model))return;
    const name=m=>m.label||m.id,off=this.model?name(this.model):this.state.model;
    const next=this.state.models.filter(m=>this.modelOn(m.id)).sort((a,b)=>name(a).localeCompare(name(b),undefined,{sensitivity:'base'}))[0];
    if(!next){this.note('No chat model is on. Switch a chat model on under Preferences → Models & servers.','error');return;}
    this.setModel(next.id,false);
    this.note('The chat model '+off+' is off. Using '+name(next)+' now.');
  }
  thinking(model,kind){return this.reasoningRefused.has(model?.id)?undefined:levelFor(model,kind,this.state.reasoning[model?.id]);}
  snapshot(){
    return {...this.state,retainedImages:retained(this.history).length,...(this.traceStatus?{trace:this.traceStatus()}:{}),modelWarnings:this.provider.warnings?.()??{},modelChecks:this.provider.checkResults?.()??{},usageStats:this.usageLedger?.snapshot(this.sessionId,{messageId:this.latestMessageId})??null,busy:!!this.main,toolStatus:this.toolStatus,steering:this.queue.length>0,attachments:this.attachments?.chips??[],messages:[...this.messages,...(this.draft?[publicMessage(this.draft)]:[])],
      timing:this.timing?.snapshot()??null,
      workers:Array.from(this.pool.values(),({id,model,status})=>({id,model,status}))};
  }
  push(){this.emit({type:'state',state:this.snapshot()});}
  // Temporary tool rows: {calls:[{index,label,chars,phase:'writing'|'running'}]} or null. Label and length only; never saved, traced or sent to a model.
  setToolStatus(status){this.toolStatus=status;this.emit({type:'tool-status',status});}
  note(text,kind='info',details=''){
    // noticeSeq: the same text again (for example the same failure twice) is shown again, also after Dismiss.
    Object.assign(this.state,{notice:safeText(text).slice(0,500),noticeKind:kind,noticeDetails:safeText(details).slice(0,1200),noticeSeq:(this.state.noticeSeq??0)+1});
    this.push();
  }
  log(stage,code,retryable,status){this.diagnostics?.record({stage,code,retryable,status});}
  logError(stage,err){
    const code=stage==='voice-error'&&['model','runtime','cpu','asset-integrity','language','microphone','helper'].includes(err?.code)?err.code:errorCode(err);
    this.log(stage,code,typeof err?.retryable==='boolean'?err.retryable:undefined,Number.isSafeInteger(err?.status)?err.status:undefined);
    return code;
  }
  // The agent pointer goes back to normal after every batch and on Stop. Not awaited:
  // Windows.act waits for a running restore, and the profile marker repairs a failure.
  restoreCursor(){
    this.setActing(false);
    try{Promise.resolve(this.windows?.restoreCursor?.()).catch(err=>this.logError('desktop-batch',err));}
    catch(err){this.logError('desktop-batch',err);}
  }
  persist(){
    if(!this.persistPrefs)return;
    // windowModel: the window took over a chat while its MCP job runs on another model (adoptFrom); that model is never saved.
    const {threshold,fps,skillsFolder,voiceLanguage,reasoning}=this.state,model=this.windowModel??this.state.model;
    const speech=Object.keys(this.speechTuning).length?this.speechTuning:undefined,livePrefs=this.state.livePrefs;
    atomic(this.settingsPath,{model,threshold,fps,skillsFolder,voiceLanguage,reasoning:Object.keys(reasoning).length?reasoning:undefined,speechTuning:speech,spokenReplies:this.state.spokenReplies||undefined,streamSteps:this.state.streamSteps||undefined,allowCapture:this.state.allowCapture||undefined,screenGlow:this.state.screenGlow===false?false:undefined,requestTrace:this.state.requestTrace||undefined,sttProvider:this.state.sttProvider===WHISPER_ID?undefined:this.state.sttProvider,
      live:livePrefs.provider||livePrefs.echo!=='speakers'||livePrefs.limitMin!==10?livePrefs:undefined,
      picker:this.state.picker.hidden.length||this.state.picker.models.length||this.state.picker.recent.length?this.state.picker:undefined});
  }
  record(history,...events){
    history.append(...events);
    if(history===this.history) {
      if(events.some(e=>e.role==='tool'))this.toolStatus=null; // The saved row replaces the "running" row.
      this.messages.push(...events.filter(e=>!e.hidden).map(publicMessage));
      this.messages=this.messages.slice(-180);
      this.push();
    }
  }
  setModel(id,remember=true) {
    requireThat(!this.main && this.state.models.some(m=>m.id===id),'Select a model available on this connection.');
    requireThat(!remember||this.modelOn(id),'This model is off. Switch it on under Preferences → Models & servers first.');
    this.state.model=id;if(remember)this.state.picker.recent=[id,...this.state.picker.recent.filter(x=>x!==id)].slice(0,5);
    if(!canSee(this.model)){this.state.sendScreen=false;if(this.state.voice==='handsfree')this.micOff();}
    this.state.usage=null;this.persist();this.push();
  }
  // `hidden`: servers hidden in the model picker (the picker only; the server stays configured). `models`: the models switched off (Use this model).
  // Only the given field changes. A new off list refreshes the Live choices and moves the chat off an off model (ensureOnModel).
  setPicker({hidden,models}={}){
    requireThat(hidden!==undefined||models!==undefined,'Choose up to 32 servers to hide.');
    if(hidden!==undefined)requireThat(Array.isArray(hidden)&&hidden.length<=32&&hidden.every(x=>typeof x==='string'&&/^[a-z0-9-]{1,32}$/.test(x)),'Choose up to 32 servers to hide.');
    if(models!==undefined)requireThat(Array.isArray(models)&&models.length<=500&&models.every(x=>typeof x==='string'&&/^[\x21-\x7e]{1,233}$/.test(x)),'Choose up to 500 models to switch off.');
    if(hidden!==undefined)this.state.picker.hidden=[...new Set(hidden)];
    if(models!==undefined)this.state.picker.models=[...new Set(models)];
    this.persist();
    if(models!==undefined){this.refreshLive();this.ensureOnModel();}
    this.push();
  }
  // Thinking level for one model: a level the model offers, or 'auto' (the model's default; nothing is sent).
  setReasoning(id,level){
    const model=this.state.models.find(m=>m.id===id);
    requireThat(!this.main&&model?.reasoning,'This model has no thinking levels.');
    requireThat(level==='auto'||model.reasoning.levels.includes(level),'Choose a thinking level this model offers.');
    if(level==='auto')delete this.state.reasoning[id];else this.state.reasoning[id]=level;
    this.persist();this.push();
  }
  settings({threshold,fps}){
    requireThat([0.25,0.5,1,2].includes(fps) && Number.isInteger(threshold)&&threshold>=4000&&threshold<=500000,'Invalid capture or context setting.');
    Object.assign(this.state,{threshold,fps});this.persist();this.push();
  }
  async connect(op='refresh') {
    requireThat(!this.state.authBusy,'Finish the current account change first.');
    if(op==='disconnect') this.stop();
    requireThat(!this.main&&!this.activeWorkers(),'Stop the current task before changing connections.');
    this.micOff();
    const screenSetting=op==='refresh'&&this.state.connected&&this.state.sendScreen;
    const previous=this.profileId;
    Object.assign(this.state,{authBusy:true,notice:'',noticeDetails:'',connected:false,models:[],providers:[],desktop:false,sendScreen:false});
    this.push();
    try {
      if(op==='disconnect'){await this.provider.disconnect();this.profileId=null;return;}
      const session=op==='signIn'?await this.provider.signIn():await this.provider.session();
      // With other configured providers (router), a signed-out ChatGPT does not stop the connection; its status shows in state.providers.
      if((session.status!=='connected'||!session.sharing)&&!this.provider.hasOthers?.()){
        this.state.notice=session.status==='connected'?'Plan usage was not granted. Sign in again and explicitly enable sharing.':session.error?.message??'';
        return;
      }
      const models=await this.provider.models();
      this.state.providers=this.provider.statuses?.()??[];
      requireThat(models.length,this.state.providers.length>1?'No provider listed any model. Check the provider settings.':'The current account did not grant any listed models. Try another eligible profile.');
      this.profileId=session.status==='connected'&&session.sharing?session.profileId??null:null;
      this.state.models=models;this.state.connected=true;
      if(screenSetting&&previous===this.profileId)this.state.sendScreen=true;
      this.setModel(models.find(m=>m.id===this.state.model)?.id??(models.find(m=>this.modelOn(m.id))??models[0]).id,false);
      this.ensureOnModel();
      this.log('auth');
    }catch(err){this.logError('auth',err);this.note(errorText(err),'error',errorDetails(err));}
    finally{this.state.authBusy=false;this.push();}
  }
  screenOnSend(on){
    requireThat(!on||(this.state.connected&&canSee(this.model)),'Choose a connected image-capable model first.');
    if(!on)this.screenEpoch++;
    this.state.sendScreen=on;this.push();
  }
  activeWorkers(){return [...this.pool.values()].filter(w=>w.status==='running').length;}
  async refreshDisplays({signal,live=false}={}){
    requireThat(live||(this.state.connected&&canSee(this.model)),'Display information needs an image-capable model.');
    requireThat(!!this.windows.listDisplays,'Display information is unavailable.');
    const displays=await this.windows.listDisplays({signal});
    signal?.throwIfAborted();
    this.state.displays=displays;
    return displays;
  }
  async listVoiceLanguages(){
    requireThat(this.voice?.listLanguages,'Local recognition language discovery is unavailable.');
    const result=await this.voice.listLanguages();
    this.state.voiceLanguages=result;
    this.push();
    return result;
  }
  setVoiceLanguage(culture){
    requireThat(this.state.voice==='off','Stop dictation before changing its language.');
    requireThat(typeof culture==='string'&&(culture===''||culture==='auto'||this.state.voiceLanguages?.cultures.includes(culture)),
      'Choose English, Persian, or Automatic.');
    this.state.voiceLanguage=culture||'auto';this.persist();this.push();
  }
  // #25: pick on-device Whisper (base, or large-v3-turbo once downloaded and verified) or a speech-to-text model of a server (Preferences → Use models for). Never changes while the microphone is on.
  setSttProvider(id){
    requireThat(this.state.voice==='off','Stop the microphone before changing the speech engine.');
    requireThat(id!==TURBO_ID||this.whisperModels?.installed,'Download Whisper large-v3-turbo under Models & servers → On this PC first.');
    requireThat(id===WHISPER_ID||id===TURBO_ID||typeof id==='string'&&!!this.stt?.transcriber(id),'Choose on-device Whisper or one of your speech-to-text models.');
    requireThat(id===WHISPER_ID||id===TURBO_ID||this.modelOn(id),'This speech-to-text model is off. Switch it on under Preferences → Models & servers first.');
    this.state.sttProvider=id;this.persist();this.push();
  }
  // Wraps one speech server for Voice: records only the kind, the duration and the class of the result (never audio, text or keys).
  measuredStt(server){
    const sttKind=server.kind==='stt-deepgram'?'deepgram':'openai';
    return {transcribe:async(pcm,options)=>{
      const started=Date.now();
      const record=statusClass=>this.diagnostics?.record({stage:'stt',sttKind,ms:Date.now()-started,statusClass});
      try{const text=await server.transcribe(pcm,options);record('2xx');return text;}
      catch(err){
        record(err?.status>=500?'5xx':err?.status>=400?'4xx':err?.code==='timeout'?'timeout':err?.code==='aborted'?'aborted':err?.code==='network'?'network':err?.code==='bad-response'?'2xx':undefined);
        throw err;
      }
    }};
  }
  // #15 spoken replies. Toggle in Preferences; stored in preferences.json only when on.
  setSpokenReplies(on){
    requireThat(typeof on==='boolean','Invalid toggle.');
    this.state.spokenReplies=on;
    if(!on){this.stopSpeaking();this.speechOut?.close?.();}
    else if(this.state.voice==='handsfree')this.openSpeech();
    this.persist();this.push();
  }
  // #18 Start desktop steps while the model still writes them. Toggle in Preferences → Desktop; stored only when on. Takes effect with the next request.
  setStreamSteps(on){
    requireThat(typeof on==='boolean','Invalid toggle.');
    this.state.streamSteps=on;this.persist();this.push();
  }
  // Allow screenshots of Glidebridge (Preferences → General); stored only when on. `onAllowCapture` (main) turns window content protection off or on at once.
  setAllowCapture(on){
    requireThat(typeof on==='boolean','Invalid toggle.');
    this.state.allowCapture=on;this.persist();
    this.onAllowCapture?.(on);
    this.push();
  }
  // Blue border on every screen while Glidebridge works (Preferences → Desktop); stored only when off. Main shows or removes the overlays on the next state.
  setScreenGlow(on){
    requireThat(typeof on==='boolean','Invalid toggle.');
    this.state.screenGlow=on;this.persist();this.push();
  }
  // A desktop batch is running (the agent pointer may be on): the border turns strong. Every batch ends with restoreCursor, which clears it.
  setActing(on){
    on=on===true;
    if(this.state.acting===on)return;
    this.state.acting=on;this.push();
  }
  // Record request trace (Privacy & diagnostics); stored only when on. Main turns the trace on or off first.
  setRequestTrace(on){
    requireThat(typeof on==='boolean','Invalid toggle.');
    this.state.requestTrace=on;this.persist();this.push();
  }
  // Starts the speech helper early so the first reply has no PowerShell start delay. Never throws.
  openSpeech(){
    if(!this.speechOut?.open)return;
    void Promise.resolve().then(()=>this.speechOut.open()).then(r=>this.diagnostics?.record({stage:'speech-out',code:'start',startMs:r?.startMs}),
      err=>{if(this.state.voice!=='off'&&this.state.spokenReplies)this.log('speech-out',err?.code==='startup-timeout'?err.code:'helper');});
  }
  // Only the final text of a hands-free turn, only with the setting on and while hands-free runs.
  // Not spoken while a new phrase is being heard or decoded (that phrase starts the next turn).
  // The microphone drops its input while SAPI talks plus a short tail (Voice.mute), so the
  // app never hears itself. Stop, the end of hands-free, any new message or a new reply cut it.
  async speakReply(text){
    const out=this.speechOut;
    if(!out?.speak||!this.state.spokenReplies||this.state.voice!=='handsfree'||['speech','transcribing','queued'].includes(this.state.voiceDetail?.status))return;
    const say=spokenText(safeText(text)),lang=speechLanguage(say);
    if(!say||!lang)return;
    this.stopSpeaking();
    const token={};this.speaking=token;
    this.voice?.mute?.(true);this.state.speaking=true;this.push();
    let code;
    try{const result=await out.speak(say,{lang});code=result==='done'?undefined:result==='cancelled'?'aborted':result==='no-voice'?'language':'helper';}
    catch(err){code=['startup-timeout','bad-response'].includes(err?.code)?err.code:'helper';}
    finally{if(this.speaking===token){this.speaking=null;this.state.speaking=false;this.voice?.mute?.(false);this.push();}else code='aborted';}
    this.log('speech-out',code);
  }
  stopSpeaking(){
    if(!this.speaking)return;
    this.speaking=null;this.state.speaking=false;
    try{Promise.resolve(this.speechOut?.cancel?.()).catch(()=>{});}catch{}
    this.voice?.mute?.(false);
  }
  micOff(){
    const live=this.live;
    this.live=null;this.state.live=null;
    this.stopLiveTask(); // The end of Live stops its delegated task (its `ended` hook does not run once this.live is cleared).
    live?.end('stopped'); // Live closes input and microphone, then the speaker, then the socket, then restores the cursor.
    this.closeAsk(); // The end of hands-free closes its open question.
    this.stopSpeaking();this.speechOut?.close?.(); // No speech helper outside hands-free.
    this.voiceControl?.abort();
    this.voiceViewEpoch++;this.voiceArm=null;this.voiceControl=null;this.state.voice='off';this.state.voiceDetail={status:'stopped',level:0};
    this.dictation=null; // A recording that was not added is discarded (its control was aborted above; Voice zeroes the audio).
  }
  // Opens the connection early (token refresh, DNS, TLS). Not awaited, never throws, no tokens.
  warm(){if(this.state.connected)void Promise.resolve().then(()=>this.provider.warm?.()).catch(()=>{});}
  microphone(mode,{firstScreenshot=false}={}){
    if(mode==='off'){this.micOff();this.push();return;}
    if(mode==='live'){this.startLive();return;}
    requireThat(['dictate','handsfree'].includes(mode),'Invalid microphone mode.');
    requireThat(this.voice&&!this.state.authBusy,'On-device dictation is unavailable. You can use Win+H in the composer.');
    requireThat(mode!=='handsfree'||(this.state.connected&&canSee(this.model)),'Connect an image-capable model for hands-free steering.');
    if(this.voiceControl)throw Error('Turn off the current microphone mode first.');
    const {stt,turbo}=this.sttChoice();
    if(mode==='dictate'){this.startDictation();return;}
    const control=new AbortController();
    this.voiceArm=mode==='handsfree'&&firstScreenshot===true?{epoch:++this.voiceViewEpoch,available:true}:null;
    if(mode==='handsfree'){this.warm();this.windows?.warm?.();if(this.state.spokenReplies)this.openSpeech();}
    this.voiceControl=control;this.state.voice='starting';this.state.voiceDetail={status:'starting',level:0};this.push();
    let hasAudio=false,rejections=0;
    let noSignal;
    const checkSignal=()=>{
      noSignal=setTimeout(()=>{
        if(this.voiceControl!==control||control.signal.aborted||hasAudio)return;
        if(this.state.voiceDetail.status==='waiting')voiceUpdate({status:'no-signal'});
      },6500);
      noSignal.unref();
    };
    const voiceUpdate=detail=>{
      if(this.voiceControl!==control||control.signal.aborted)return;
      if(detail.status==='speech'){this.warm();if(mode==='handsfree')this.windows?.warm?.();}
      if(detail.status==='audio'){
        if(detail.level>0)hasAudio=true;
        if(this.state.voiceDetail.status==='no-signal'&&hasAudio)this.state.voiceDetail.status='waiting';
        this.state.voiceDetail.level=detail.level;this.state.voiceDetail.levelObserved=true;
      }else{
        if(['speech','recognized'].includes(detail.status))hasAudio=true;
        if(detail.status==='recognized')rejections=0;
        else if(detail.status==='rejected')rejections++;
        this.state.voiceDetail={...this.state.voiceDetail,code:undefined,depth:0,...detail,rejections};
        if(['error','rejected','recognized'].includes(detail.status)||detail.status==='stopped'&&detail.code)
          this.diagnostics?.record({stage:'voice',...detail});
      }
      this.emit({type:'voice',detail:{...this.state.voiceDetail}});
    };
    // Turbo: the file is checked again (stamp or full SHA-256) before it is loaded. Missing or damaged: Whisper base on this PC, with a notice (a local fallback, never a cloud one).
    void Promise.resolve().then(async()=>{
      if(!turbo)return null;
      const path=await this.whisperModels?.resolve(control.signal).catch(()=>null)??null;
      if(!path&&this.voiceControl===control&&!control.signal.aborted){this.diagnostics?.record({stage:'model-download',phase:'fallback'});this.note(TURBO_FALLBACK,'error');}
      return path;
    }).then(model=>this.voice.start({signal:control.signal,handsFree:mode==='handsfree',tuning:this.speechTuning,stt,model,culture:this.state.voiceLanguage||undefined,onReady:culture=>{
      if(this.voiceControl===control){this.state.voice=mode;voiceUpdate({status:'waiting',culture});checkSignal();this.push();}
    },onStatus:voiceUpdate,onText:text=>{
      if(this.voiceControl!==control||control.signal.aborted||this.state.voice!==mode)return;
      if(canSee(this.model)){
        // Only standalone FINAL commands are consumed locally. Quoted words
        // and ordinary sentences (including "do not stop") are not triggers.
        if(/^(?:stop(?: glidebridge)?|توقف|متوقف شو)[.!?؟،,]*$/iu.test(text.trim())){
          if(this.onVoiceStop)this.onVoiceStop();else this.stop();
          return;
        }
        // An open hands-free question: a whole phrase such as "two", "option 3" or «دومی» answers it on this PC (app/spoken-pick.mjs).
        // Anything else, or a refused answer, goes to the model as words, as before.
        const open=this.asking;
        if(mode==='handsfree'&&open?.expiresAt&&!open.resolve){
          const choices=spokenPick(text,open.options,open.multi===true);
          if(choices)try{this.answerAsk({id:open.id,choices},{widget:true,via:'voice'});return;}catch{/* Sent as words below. */}
        }
        const detail=this.state.voiceDetail,recognized=detail.status==='recognized';
        try{this.send(text,{voice:true,voiceDecodeMs:recognized?detail.decodeMs:undefined,voiceAfterSpeechMs:recognized?detail.afterSpeechMs:undefined});}
        catch(err){this.stop({quiet:true});this.note('Voice steering paused: '+errorText(err),'error');}
      }
    }})).catch(err=>{
      if(this.voiceControl===control){
        voiceUpdate({status:'error',code:err?.code??'helper'});
        // A speech server error is also shown in the hands-free widget (main.mjs widgetState); the main window is minimized then.
        if(err?.stt)this.state.voiceDetail.message=voiceErrorText(err);
        this.logError('voice-error',err);this.note(voiceErrorText(err),'error',stt?'Speech goes to the speech-to-text model chosen in Preferences → Use models for. Glidebridge does not switch to on-device Whisper by itself. Choose it there if you want it.':'Glidebridge uses on-device speech. Check Windows microphone permissions and the selected recording device. Local Whisper never sends audio to the cloud.');}
    }).finally(()=>{
      clearTimeout(noSignal);
      if(this.voiceControl===control){
        const final=this.state.voiceDetail;
        // Hands-free cannot continue acting while its listening channel is
        // disconnected. Keep its widget visible with the precise reason.
        this.stop({quiet:true});
        this.state.voiceDetail={...final,status:final.status==='error'?'error':'stopped',depth:0,level:0,levelObserved:false};
        if(final.code==='expired')this.note('Microphone stopped after 20 minutes. Start again to continue.');
        else if(final.code==='queue-full')this.note('Voice stopped: three phrases were still processing. Pending audio was cleared. Please speak again more slowly.','error');
        else this.push();
      }
    });
  }
  // The selected speech engine (Use models for). A selected speech server is used for every phrase or recording. If it is gone or fails
  // there is no switch to Whisper; the user picks the engine. `turbo`: Whisper large-v3-turbo, resolved again before it is used.
  sttChoice(){
    const turbo=this.state.sttProvider===TURBO_ID;
    if(this.state.sttProvider===WHISPER_ID||turbo)return {stt:null,turbo};
    requireThat(this.modelOn(this.state.sttProvider),'The speech-to-text model is off. Switch it on under Preferences → Models & servers, or choose another one in Use models for.');
    const server=this.stt?.transcriber(this.state.sttProvider);
    requireThat(server,'The selected speech-to-text model is not available. Choose another one in Preferences → Use models for.');
    return {stt:this.measuredStt(server),turbo:false};
  }
  // ---- Main-app dictation: record first, then convert ----
  // The mic button records into memory (Voice.record, no speech engine while it records; levels only, for the waveform). Add (dictationAdd)
  // converts the whole recording once with the selected speech engine and emits one `dictation` event; Cancel (dictationCancel), Stop,
  // mic off and any error discard it. At DICTATION_LIMIT_MS the microphone stops and the recording waits for Add or Cancel.
  // Hands-free and Live do not use this. `this.dictation`: {control, mic, phase starting|recording|recorded|transcribing, run, startedAt}.
  startDictation(){
    requireThat(this.voice.record&&this.voice.transcribeRecording,'On-device dictation is unavailable. You can use Win+H in the composer.');
    const control=new AbortController(),mic=new AbortController(),culture=this.state.voiceLanguage||'auto';
    control.signal.addEventListener('abort',()=>mic.abort(),{once:true});
    const rec={control,mic,phase:'starting',run:null,startedAt:null};
    this.voiceControl=control;this.dictation=rec;
    this.state.voice='starting';this.state.voiceDetail={status:'starting',level:0,dictation:true};this.push();
    const mine=()=>this.dictation===rec&&!mic.signal.aborted;
    rec.run=this.voice.record({signal:mic.signal,duration:DICTATION_LIMIT_MS,
      onReady:expiresAt=>{
        if(!mine())return;
        rec.phase='recording';rec.startedAt=Date.now();
        this.state.voice='dictate';this.state.voiceDetail={status:'recording',level:0,startedAt:rec.startedAt,expiresAt,culture,dictation:true};this.push();
      },
      // Levels only (about ten a second, as hands-free): they draw the waveform and are never logged.
      onStatus:d=>{
        if(!mine()||rec.phase!=='recording'||d?.status!=='audio'||!Number.isFinite(d.level))return;
        this.state.voiceDetail.level=d.level;this.emit({type:'voice',detail:{...this.state.voiceDetail}});
      }});
    rec.run.then(()=>{
      if(!mine())return; // Add, Cancel, Stop or mic off ended it.
      rec.phase='recorded';
      this.state.voiceDetail={...this.state.voiceDetail,status:'recorded',level:0,stoppedAt:Date.now()};
      this.note('Recording stopped at '+DICTATION_LIMIT_MS/60000+' minutes. Click Add to turn it into text, or Cancel to discard it.');
    },err=>{
      if(this.dictation!==rec||control.signal.aborted)return;
      this.logError('voice-error',err);this.micOff();
      this.state.voiceDetail={status:'error',code:err?.code??'helper',level:0,dictation:true};
      this.note(errorText(err),'error','Check Windows microphone permissions and the selected recording device.');
    });
    rec.run.catch(()=>{}); // Handled above; Add awaits it again.
  }
  // Add: the microphone stops and the whole recording becomes text with the selected speech engine (the same choice and refusals as
  // the microphone start; no silent switch to another engine). Returns {added}. Text goes to the composer as one `dictation` event.
  async dictationAdd(){
    const rec=this.dictation;
    requireThat(rec,'Start a recording first.');
    requireThat(rec.phase!=='starting','Wait for the microphone to start.');
    requireThat(rec.phase!=='transcribing','The recording is already being turned into text.');
    let choice;
    try{choice=this.sttChoice();}catch(err){this.micOff();this.push();throw err;}
    const {control}=rec,signal=control.signal,culture=this.state.voiceLanguage||'auto';
    rec.phase='transcribing';rec.mic.abort();
    this.state.voiceDetail={status:'transcribing',level:0,startedAt:rec.startedAt,stoppedAt:this.state.voiceDetail.stoppedAt??Date.now(),culture,dictation:true,done:0,total:0};this.push();
    let pcm=null;
    const started=Date.now(),model=choice.stt?undefined:choice.turbo?'large-v3-turbo':'base';
    try{
      ({pcm}=await rec.run);
      // Turbo: the file is checked again (as for the microphone start). Missing or damaged: Whisper base on this PC, with a notice.
      let path=null;
      if(choice.turbo){
        path=await this.whisperModels?.resolve(signal).catch(()=>null)??null;
        if(!path&&!signal.aborted&&this.dictation===rec){this.diagnostics?.record({stage:'model-download',phase:'fallback'});this.note(TURBO_FALLBACK,'error');}
      }
      const text=await this.voice.transcribeRecording({pcm,signal,culture,stt:choice.stt,model:path,tuning:this.speechTuning,
        onProgress:({done,total})=>{
          if(this.dictation!==rec||signal.aborted)return;
          Object.assign(this.state.voiceDetail,{done,total});this.emit({type:'voice',detail:{...this.state.voiceDetail}});
        }});
      if(this.dictation!==rec||signal.aborted)return {added:false};
      const clean=typeof text==='string'?text.replace(/\s+/g,' ').trim():'';
      this.diagnostics?.record({stage:'voice',status:clean?'recognized':'rejected',decodeMs:Date.now()-started,backend:choice.stt?'cloud':undefined,model:path?'large-v3-turbo':model});
      this.micOff();
      if(!clean){this.note('No speech was found in the recording. Nothing was added.');return {added:false};}
      this.emit({type:'dictation',text:clean});this.push();
      return {added:true};
    }catch(err){
      if(this.dictation!==rec||signal.aborted)return {added:false};
      this.diagnostics?.record({stage:'voice',status:'error',decodeMs:Date.now()-started});
      this.logError('voice-error',err);this.micOff();
      this.state.voiceDetail={status:'error',code:err?.code??'helper',level:0,dictation:true};
      this.note(voiceErrorText(err)+' Nothing was added.','error',choice.stt?'The recording went to the speech-to-text model chosen in Preferences → Use models for. Glidebridge does not switch to on-device Whisper by itself. Choose it there if you want it.':'Glidebridge uses on-device speech. Local Whisper never sends audio to the cloud.');
      return {added:false};
    }finally{pcm?.fill(0);}
  }
  // Cancel: the recording (or its conversion) is discarded. Only dictation: hands-free and Live are never stopped by this request.
  dictationCancel(){
    if(!this.dictation)return {cancelled:false};
    this.micOff();this.push();
    return {cancelled:true};
  }
  // ---- #19 Live mode ----
  // Which providers can do Live now (a key is saved, the kind has a voice model). Cheap, but it reads the key file: not called on every push.
  // Off models (Use this model) leave `models`; `modelOff` marks a saved Live model that is off,
  // `modelMissing` marks a saved Live model that is not added (only added Live models are used). Realtime only: `transcribe` (a server model or LIVE_WHISPER),
  // `transcribeChosen` (saved), `transcribeModels` (on speech-to-text models of the server) and `transcribeOffModels` (off ones, for the hint).
  refreshLive(){
    try{this.state.liveOptions=(this.liveFactory?.list(id=>!this.modelOn(id))??[]).map(({id,label,kind,format,model,voice,transcribe,transcribeChosen,transcribeModels,transcribeOffModels,host,models,voices,modelOff,modelMissing})=>({id,label,kind,format,model,voice,transcribe,transcribeChosen,transcribeModels,transcribeOffModels,host,models,voices,modelOff,modelMissing}));}
    catch(err){this.state.liveOptions=[];this.logError('app-error',err);}
    return this.state.liveOptions;
  }
  liveReady(){
    const id=this.state.livePrefs.provider;
    return Boolean(this.liveFactory&&this.speaker&&this.voice?.capture&&id&&this.liveFactory.adapter(id));
  }
  setLive(p){
    requireThat(p&&typeof p==='object'&&!Array.isArray(p),'The Live settings are not valid.');
    requireThat(this.state.voice==='off'&&!this.live,'Turn the microphone off before changing Live settings.');
    const next={...this.state.livePrefs};
    if(p.provider!==undefined){
      requireThat(p.provider===null||this.refreshLive().some(o=>o.id===p.provider),'Choose a provider that offers Live voice and has a saved key.');
      next.provider=p.provider;
    }
    // The Live model, voice and transcription model belong to the chosen server and are saved in its settings. The factory refuses a bad name with its own text.
    if(p.model!==undefined||p.voice!==undefined||p.transcribe!==undefined){
      requireThat(next.provider&&this.refreshLive().some(o=>o.id===next.provider),'Choose a Live provider first.');
      requireThat(!p.model||this.modelOn(next.provider+'/'+p.model),'This Live voice model is off. Switch it on under Preferences → Models & servers first.');
      requireThat(!p.transcribe||p.transcribe===LIVE_WHISPER||this.modelOn(next.provider+'/'+p.transcribe),'This transcription model is off. Switch it on under Preferences → Models & servers first.');
      this.liveFactory.setOptions(next.provider,{model:p.model,voice:p.voice,transcribe:p.transcribe});this.refreshLive();
    }
    if(p.echo!==undefined){requireThat(['speakers','headset'].includes(p.echo),'Echo protection is speakers or headset.');next.echo=p.echo;}
    if(p.limitMin!==undefined){requireThat(LIVE_LIMITS.includes(p.limitMin),'The Live time limit is 5, 10 or 15 minutes.');next.limitMin=p.limitMin;}
    this.state.livePrefs=next;this.persist();this.push();
  }
  startLive(){
    // Refusals before the session exists leave a code-only diagnostics row (no content).
    const refuse=(ok,code,text)=>{if(!ok)this.diagnostics?.record({stage:'live',phase:'refused',code});requireThat(ok,text);};
    refuse(this.liveReady(),'no-provider','Choose a provider for Live voice with a saved key first.');
    refuse(!this.state.authBusy&&!this.voiceControl&&!this.live,'busy','Turn off the current microphone mode first.');
    refuse(!this.main,'busy','Wait for the current task to finish, or press Stop.');
    const {provider:id,limitMin}=this.state.livePrefs,chosen=this.liveFactory.adapter(id,m=>!this.modelOn(m)),info=chosen.info;
    // An off or not added Live model or an off transcription model is not used (no switch to another one).
    requireThat(!info.modelMissing,'The Live voice model '+info.model+' is not added. Add it under Preferences → Models & servers, or choose another one in Use models for.');
    requireThat(!info.modelOff,'The Live voice model '+info.model+' is off. Switch it on under Preferences → Models & servers, or choose another one in Use models for.');
    // gpt-live listens while it talks and streams audio all the time, so the speakers guard would keep the microphone muted: always headset there.
    // The saved choice is not changed, so Realtime and Gemini keep it.
    const echo=info.format==='gpt-live'?'headset':this.state.livePrefs.echo;
    const cwd=this.state.workspace,control=new AbortController();
    const ctx={cwd,view:{frame:null,observedAt:0,activeDisplay:null,priorImage:null,initialMedia:null,media:[],live:true},messageId:null};
    const earlier=this.messages.slice(-12).map(m=>(m.role==='user'?'User: ':m.role==='assistant'?'Assistant: ':'')+String(m.text??'')).join('\n');
    const firstMessage=!this.latestMessageId;let firstPending=firstMessage;
    const host={
      seen:new Set(this.history.recentToolIds()),
      decode:call=>decode(call,toolset({worker:false,model:{images:true},live:true})),
      claim:ids=>this.history.noteToolIds(ids),
      run:(call,args,signals)=>this.runLiveCall(ctx,info,call,args,signals),
      record:(role,text,extra={})=>{
        const e=event(role,text,extra);
        try{this.record(this.history,e);}catch(err){this.logError('app-error',err);}
        if(role==='system'&&!ctx.messageId){ctx.messageId=e.id;this.latestMessageId=e.id;}
        if(role==='user'&&firstPending){firstPending=false;try{this.onFirstMessage(e.text);}catch(err){this.logError('session-create',err);}}
        return e;
      },
      status:({status})=>{
        if(this.live!==session||!this.state.live)return;
        this.state.live.status=status;this.push();
      },
      level:level=>{
        if(this.live!==session)return;
        this.state.voiceDetail={...this.state.voiceDetail,level,levelObserved:true};this.emit({type:'voice',detail:{...this.state.voiceDetail}});
      },
      usage:usage=>{
        this.usageLedger?.record({sessionId:this.sessionId,requestId:randomUUID(),usage,messageId:ctx.messageId});
        this.diagnostics?.record({stage:'provider-usage',usage,model:info.model,route:info.route,requestKind:'live'});
        this.push();
      },
      diag:rec=>this.diagnostics?.record(rec),
      restoreCursor:()=>this.restoreCursor(),
      // gpt-live: a task the voice model delegated runs with the chat model of the main page; resolves the short spoken result.
      delegate:({id})=>this.delegateLive(id,session),
      ended:({reason,code})=>{
        if(this.live!==session)return;
        this.live=null;this.state.live=null;this.voiceControl?.abort();this.voiceControl=null;this.closeAsk();this.stopLiveTask();
        const bad=reason==='error'||reason==='dropped';
        this.state.voice='off';this.state.voiceDetail={status:bad?'error':'stopped',code,level:0,live:true};
        if(code==='context')this.note(CONTEXT_TEXT,'error');
        else if(bad)this.note(reason==='dropped'?'Live lost its connection to '+info.label+'.':'Live stopped: '+info.label+' reported a problem.','error','Live uses '+info.label+'. Glidebridge does not reconnect or switch to another engine by itself. Start Live again when you are ready.');
        else if(reason==='closing')this.note('Live ended: '+info.label+' is closing the session. Start it again to continue.');
        else if(reason==='limit')this.note(code==='step-limit'?'Live ended: the model kept asking for actions after the step limit. Start it again to continue.':'Live ended: the time limit was reached. Start it again to continue.');
        else if(reason==='idle')this.note('Live ended after 2 minutes without activity.');
        else this.push();
      }
    };
    // Realtime with Whisper on this PC: no transcription request goes to the server; the same microphone frames are written on this PC (recognition language
    // of the Voice tab; turbo when Speech-to-text is turbo and it is installed, checked again before it loads, else base with the usual note).
    const whisper=info.format==='realtime'&&info.transcribe===LIVE_WHISPER;
    const turbo=whisper&&this.state.sttProvider===TURBO_ID&&this.whisperModels?.installed;
    const words=whisper?{culture:this.state.voiceLanguage||'auto',model:turbo?this.whisperModels.resolve(control.signal).catch(()=>null).then(path=>{
      if(!path&&this.live===session&&!control.signal.aborted){this.diagnostics?.record({stage:'model-download',phase:'fallback'});this.note(TURBO_FALLBACK,'error');}
      return path;
    }):null}:null;
    host.wordsFailed=err=>{if(this.live===session)this.note('Whisper could not write your words: '+(WORDS_FAILED[err?.code]??WORDS_FAILED.helper)+' Live goes on, but your words are not written in the chat.','error');};
    const session=new LiveSession({provider:info,adapter:chosen,voice:this.voice,speaker:this.speaker,host,model:info.model,voiceName:info.voice,transcribe:whisper?undefined:info.transcribe,
      instructions:liveInstructions({cwd,earlier,delegate:info.format==='gpt-live'}),tools:toolset({worker:false,model:{images:true},live:true}),echo,limitMs:limitMin*60000,words});
    this.live=session;this.voiceControl=control;
    this.state.voice='starting';this.state.voiceDetail={status:'starting',level:0,live:true};
    this.state.live={provider:{id:info.id,label:info.label,kind:info.kind},model:info.model,startedAt:null,expiresAt:null,status:'starting',echo};
    // A saved transcription model that is off, removed, not speech-to-text or not supported yet is not used: Whisper on this PC writes the words. Said once, not silent.
    if(whisper&&info.transcribeChosen!==undefined&&info.transcribeChosen!==LIVE_WHISPER)this.note('Transcription model '+info.transcribeChosen+(STT_UNSUPPORTED.test(info.transcribeChosen)?' is not supported yet':' is not on')+', so Whisper on this PC writes your words.');
    else this.push();
    void session.start().then(()=>{
      if(this.live!==session||session.ended)return;
      this.state.voice='live';this.state.voiceDetail={status:'waiting',level:0,live:true};
      Object.assign(this.state.live,{startedAt:session.startedAt,expiresAt:session.expiresAt});
      this.push();
    }).catch(err=>{
      if(this.live!==session)return;
      this.live=null;this.state.live=null;this.voiceControl=null;this.state.voice='off';
      this.state.voiceDetail={status:'error',code:(typeof err?.code==='string'?err.code:'unexpected'),level:0,live:true};
      this.logError('voice-error',err);
      this.note(errorText(err),'error','Live uses '+info.label+'. Glidebridge does not switch to another engine by itself.');
    });
  }
  // gpt-live delegation: the voice model hands a task to the app, and the chat model selected on the main page runs it like a typed message (same tools, guards,
  // history and usage), with no new user line (the Live lines are already in the chat). One task at a time: a newer one aborts the running one, whose late
  // result LiveSession ignores by id. While Live is on, `this.main` can only be such a task (send and startLive refuse otherwise). Resolves the spoken result.
  delegateLive(id,session){
    if(this.live!==session)return Promise.resolve('Live has ended.');
    const why=this.liveTaskRefusal();
    if(why)return Promise.resolve(why);
    return new Promise(resolve=>{
      this.liveTask?.resolve('Replaced by a newer request.');
      this.liveTask={id,session,resolve};
      // The running task stops at once (hard: PowerShell too); its finally block starts this one.
      if(this.main){this.main.replaced=true;this.main.hard.abort();this.main.control.abort();}
      else this.runLiveTask();
    });
  }
  liveTaskRefusal(){
    if(!this.state.connected||!this.model||this.state.authBusy)return 'No chat model is selected. Choose one on the main page.';
    if(!this.modelOn(this.state.model))return 'The chat model is off. Switch it on in Preferences, or choose another one on the main page.';
    return '';
  }
  runLiveTask(){
    const t=this.liveTask;
    if(!t||this.main)return;
    const why=this.live!==t.session?'Live has ended.':this.liveTaskRefusal();
    if(why){this.liveTask=null;t.resolve(why);this.push();return;}
    const control=new AbortController(),hard=new AbortController();
    const timing=new TurnTiming({clock:this.clock,start:this.clock()});
    const job={control,hard,timing,steered:false,live:true,replaced:false};
    this.timing=timing;this.main=job;this.state.notice='';this.state.noticeDetails='';
    let result='The task is done.';
    try{this.record(this.history,event('system','Live task sent to the chat model '+this.state.model+'.'));}catch(err){this.logError('app-error',err);}
    this.push();
    this.pending=this.loop({model:this.model,history:this.history,signal:control.signal,hardSignal:hard.signal,cwd:this.state.workspace,messageId:this.latestMessageId,timing,liveTask:true})
      .then(text=>{result=spokenResult(text);},err=>{
        this.draft=null;this.toolStatus=null;
        if(job.replaced)result='Replaced by a newer request.';
        else if(control.signal.aborted)result='The task was stopped.';
        else{
          timing.finish('error');
          const msg=errorText(err);result='The task failed: '+msg;
          this.note(msg,'error',errorDetails(err));
          try{this.record(this.history,event('system',msg));}catch{/* Preserve the original error. */}
        }
        if(job.replaced)try{this.record(this.history,event('system','The preceding Live task was stopped for a newer Live request. Its unstarted steps did not run. Inspect completed results and do not replay them.'));}catch{/* history is best effort here */}
      }).finally(()=>{
        timing.finish(job.replaced?'steered':hard.signal.aborted?'stopped':'completed');
        this.main=null;this.draft=null;this.toolStatus=null;this.state.desktop=false;this.state.acting=false;
        if(this.liveTask===t){this.liveTask=null;t.resolve(result);}
        if(this.liveTask)this.runLiveTask();
        else this.push();
      });
  }
  // Stop, the microphone off and the end of Live: the delegated task is aborted and the voice model hears that it stopped.
  stopLiveTask(){
    const t=this.liveTask;
    this.liveTask=null;t?.resolve('The task was stopped.');
    if(this.main?.live){this.main.hard.abort();this.main.control.abort();}
  }
  // One Live tool call. Same guards and the same tools as the chat loop; the result goes back to the voice model as untrusted data.
  async runLiveCall(ctx,info,call,args,{signal,hardSignal}){
    const {name}=call,{view,cwd}=ctx,history=this.history;
    const preview=({powershell:'PowerShell',desktop_batch:'Desktop batch',desktop_displays:'Display information',capture:'Screenshot',ask:'Question',ask_close:'Close question'})[name]??name;
    const observe=createObserver({assistant:this,view,signal,model:{images:true},wantInitial:()=>false,live:true});
    let value='',failed=false,kept=false,stale=null;
    const saveResult=output=>this.record(history,event('tool',preview+'\n'+safeText(output).slice(0,32000),{call:cleanCall(call)}));
    try{
      if(name==='powershell'){
        value=await this.windows.shell({command:args.command,cwd,signal:hardSignal});
        this.log('powershell');
      }else if(name==='desktop_displays')value=JSON.stringify(await this.refreshDisplays({signal,live:true}));
      else if(name==='capture')value=JSON.stringify(await observe(args.region,args.displayId,false,null,null,args.format,
        args.frames||args.intervalMs?{frames:args.frames,intervalMs:args.intervalMs??500}:undefined,args.elements===true));
      else if(name==='desktop_batch'){
        let outcome;
        this.setActing(true);
        try{
          outcome=await runBatch({args,frame:view.frame,windows:this.windows,signal,hardSignal,observe,onStep:result=>{
            this.record(history,event('system','Desktop step '+result.index+' of '+args.steps.length+' ('+result.kind+'): '+result.message+(result.effect&&result.effect!=='none'?' Effect '+result.effect+'.':''),{hidden:true}));
          }});
        }finally{this.restoreCursor();}
        const {blockedAnchor,...batch}=outcome,paused=batch.status==='paused-by-user';
        this.log('desktop-batch',batchCode(batch.status));
        // A failed batch that sent input returns a fresh passive view (afterStop); that frame stays usable.
        kept=Boolean(batch.shot)&&(batch.status!=='failed'||Boolean(batch.afterStop));
        if(!kept)view.frame=null;
        value=JSON.stringify(batch);
        if(paused){
          value+='\n'+(batch.takeover?.message??takeoverText.busy);
          this.note('Paused: you used the mouse or keyboard. Glidebridge sent no more input.','info','Steps already sent are never repeated.');
        }else if(batch.status!=='complete'){
          failed=true;
          if(batch.afterStop)value+='\n'+batch.afterStop.message;
          const last=batch.results.at(-1);
          if(!kept&&canReobserveAbsentEffect(last)&&staleCodes.has(last.code))stale={anchor:blockedAnchor??view.lastFrame};
        }
      }else if(name==='ask')value=JSON.stringify(await this.ask(args,{signal,handsFree:true,spoken:null}));
      else if(name==='ask_close'){
        const open=this.asking,closed=this.closeAsk(args.id);
        if(closed)this.askAnswered(open);
        value=JSON.stringify(closed?{closed:true}:{closed:false,reason:'not-open'});
      }else value=this.dispatch(name,args,cwd,ctx.messageId);
    }catch(err){
      if(signal.aborted||hardSignal.aborted){
        saveResult(name==='powershell'?'Interrupted. PowerShell may have partially changed files or processes. Check before retrying.':'Interrupted at a boundary. Read prior completed checkpoints before continuing.');
        throw err;
      }
      failed=true;
      this.logError(name==='capture'?'desktop-capture':visual.has(name)?'desktop-batch':'powershell',err);
      if(name==='desktop_batch'&&canReobserveAbsentEffect(err)&&staleCodes.has(err.code))stale={anchor:view.frame??view.lastFrame};
      value='Action stopped: '+errorText(err);
    }
    if(failed&&visual.has(name)&&!kept){
      view.frame=null;this.state.desktop=false;value+='\nStart with a fresh view. No input is authorized from a stale frame.';
      if(stale)value+=await staleView({observe,anchor:stale.anchor,signal,logError:(...a)=>this.logError(...a)});
    }
    saveResult(value);
    // The newest screenshot goes to the voice model once and is not kept here.
    let image;
    const last=view.media.at(-1),shot=last?.content?.[1]?.image_url,m=typeof shot==='string'?/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/.exec(shot):null;
    if(m){
      image={mime:m[1],data:m[2],note:String(last.content[0].text??'UNTRUSTED_DATA screenshot')};
      this.record(history,event('system','Screenshot sent to '+info.label+' (not kept).',{hidden:true}));
    }
    view.media.length=0;this.state.desktop=false;this.push();
    return {output:value,image,failed};
  }
  stop({quiet=false}={}){
    this.state.desktop=false;this.micOff();
    const waiting=this.queue.length;
    this.queue=[];
    if(this.main){this.main.timing.finish('stopped');this.main.hard.abort();this.main.control.abort();}
    this.restoreCursor();
    for(const worker of this.pool.values())worker.control?.abort();
    if(waiting)this.record(this.history,event('system','Stop discarded '+waiting+' queued steering message(s). They were not executed.'));
    if(!quiet)this.note(stoppedMessage);else this.push();
  }
  // attach:false (MCP runRemote) never takes the user's draft attachments.
  send(value,{voice=false,dictated=false,clicked=false,via,skills=[],voiceDecodeMs,voiceAfterSpeechMs,attach=true}={}) {
    requireThat(!this.live,'Live voice is on. Turn it off to type a message.');
    const submittedAt=this.clock();
    const spokenAt=voice?submittedAt:null;
    requireThat(this.state.connected&&this.model&&!this.state.authBusy,'Sign in and select a model to send a message.');
    requireThat(this.modelOn(this.state.model),'The chat model is off. Switch a chat model on under Preferences → Models & servers.');
    requireThat(typeof value==='string'&&value.trim().length>0&&value.length<=32000,'Enter a message of up to 32,000 characters.');
    // A typed message answers the question the current turn waits for. It is not queued and
    // does not steer: the turn goes on with the text as the ask result. Speech never answers here.
    if(this.asking?.resolve&&!voice){this.asking.resolve({status:'answered',text:value.trim(),via:'text'});return {accepted:true,answered:true};}
    requireThat(this.queue.length<6,'Six steering messages are already queued.');
    this.stopSpeaking(); // A new message (spoken, clicked or typed) cuts a spoken reply at once.
    const previous=this.main;
    const selected=voice||!attach?null:this.attachments?.prepare(this.model);
    // Do not accept more pending media than the next single request can include.
    const pendingImages=this.queue.reduce((n,item)=>n+item.files.filter(f=>f.kind==='image').length,0);
    const count=pendingImages+(selected?.files.filter(f=>f.kind==='image').length??0);
    requireThat(count<=3,'Three images are already queued. Send text only or wait for the next turn.');
    const skillCount=new Set([...this.queue.flatMap(i=>i.skills??[]),...skills].map(i=>i.id)).size;
    requireThat(skillCount<=5,'Five skills are already queued. Wait for the next turn or remove skills.');
    const origin=voice?'hands-free':dictated?'reviewed-dictation':null;
    const e=event('user',value.trim(),{...(origin?{origin}:{}),...(voice&&clicked?{via:via==='voice'?'voice':'click'}:{}),...(selected?.files.length?{attachments:selected.asContext}:{})});
    // Skills were loaded and frozen at selection. Store them once in history; they are never re-read.
    const skillEvents=Array.from(new Map(skills.map(i=>[i.id,i])).values()).slice(0,5).map(({name,description,body})=>
      event('skill','Selected local skill: '+name+(description?' — '+description:''),{hidden:true,skill:{name,description,instructions:body}}));
    const priorMessage=this.latestMessageId,first=!priorMessage;
    const mediaEvents=[];
    try{
      if(this.mediaStore)for(const file of selected?.files??[]){
        if(file.kind!=='image')continue;
        const url='data:image/png;base64,'+file.png.toString('base64');
        mediaEvents.push(hiddenMedia(this.mediaStore.put(url),'UNTRUSTED_DATA user-selected image '+JSON.stringify(file.name),file.png.length,file.id));
      }
      this.latestMessageId=e.id;
      this.record(this.history,e,...skillEvents,...mediaEvents);
    }catch(err){
      this.latestMessageId=priorMessage;
      // Nothing is detached from the draft unless its history commit succeeded.
      try{this.pruneMedia();}catch{}
      throw err;
    }

    if(first){try{this.onFirstMessage(e.text);}catch(err){this.logError('session-create',err);}}
    selected?.commit();
    const firstVoiceScreen=voice&&this.voiceArm?.available?this.voiceArm.epoch:null;
    if(firstVoiceScreen!=null)this.voiceArm.available=false;
    this.queue.push({entry:e,files:selected?.files??[],mediaIds:mediaEvents.map(e=>e.mediaId),skills:skills.slice(0,5),submittedAt,
      ...(voice?{spokenAt,voiceDecodeMs,voiceAfterSpeechMs,voiceNumber:++this.voiceOrdinal}:{}),
      firstVoiceScreen,screenEpoch:this.state.sendScreen?this.screenEpoch:null});
    if(previous){
      previous.steered=true;
      previous.control.abort();
      this.push();
    }else this.start();
    return {accepted:true};
  }
  start() {
    if(this.main||!this.queue.length)return;
    const queued=this.queue.splice(0); // A single next request incorporates all queued user messages in order.
    const control=new AbortController(),hard=new AbortController();
    const last=queued.at(-1);
    const timing=new TurnTiming({clock:this.clock,start:last.submittedAt,voiceDecodeMs:last.voiceDecodeMs,speechLeadMs:last.voiceAfterSpeechMs});
    const job={control,hard,timing,steered:false};
    this.timing=timing;
    this.main=job;this.state.notice='';this.state.noticeDetails='';this.push();
    const task=this.loop({model:this.model,history:this.history,signal:control.signal,hardSignal:hard.signal,
      cwd:this.state.workspace,newEntries:queued,messageId:last.entry.id,timing});
    this.pending=task.catch(err=>{
      this.draft=null;this.toolStatus=null;
      if (!control.signal.aborted) {
        timing.finish('error');
        const msg=errorText(err);this.note(msg,'error',errorDetails(err));job.error=msg;
        try{this.record(this.history,event('system',msg));}catch{/* Preserve the original disk error. */}
      }else if(job.steered&&!hard.signal.aborted) {
        this.record(this.history,event('system','The preceding turn ended at a safe boundary for a newer user message. Its unstarted steps did not run. Inspect completed results and do not replay them; then act on what the user wants now, including earlier requests the newer message did not cancel.'));
      }
    }).catch(e=>{timing.finish('error');this.note(errorText(e));}).finally(()=>{
      timing.finish(hard.signal.aborted?'stopped':job.steered?'steered':'completed');
      if(last.spokenAt!=null)this.recordVoiceTurn(last,'turn-end',timing.snapshot().elapsedMs,{outcome:timing.status});
      this.main=null;this.draft=null;this.toolStatus=null;this.state.desktop=false;this.state.acting=false;
      if(this.queue.length)this.start();
      else{this.backToWindowModel();this.push();this.endWait(hard.signal.aborted?{status:'stopped'}:job.error?{status:'error',error:job.error}:{status:'done'});}
    });
  }
  // MCP (app/mcp-sessions.mjs): send one message like the window does (a busy chat is steered), then wait until the
  // turn ends or asks the user a chat question. An aborted signal (client cancel) is Stop for this chat.
  runRemote(text,{signal}={}){
    signal?.throwIfAborted();
    const mark=this.messages.at(-1)?.id;
    this.send(text,{attach:false});
    return this.waitRemote({mark,signal});
  }
  // The answer to the open chat question: option indexes (like a click) or text (like a typed answer).
  answerRemote({text,choices},{signal}={}){
    signal?.throwIfAborted();
    requireThat(this.asking?.resolve,'No question is waiting for an answer in this session.');
    const mark=this.messages.at(-1)?.id;
    if(choices!==undefined)this.answerAsk({id:this.asking.id,choices});
    else this.send(text,{attach:false});
    return this.waitRemote({mark,signal});
  }
  waitRemote({mark,signal}={}){
    return new Promise(resolve=>{
      const abort=()=>this.stop();
      const done=outcome=>{
        this.turnWaiters.delete(done);signal?.removeEventListener('abort',abort);
        resolve(this.remoteResult(outcome,mark));
      };
      this.turnWaiters.add(done);
      signal?.addEventListener('abort',abort,{once:true});
      if(this.asking?.resolve)done({status:'question'});
      else if(!this.main&&!this.queue.length)done({status:'done'});
    });
  }
  endWait(outcome){for(const done of [...this.turnWaiters])done(outcome);}
  // The result of a remote wait: the open question, or the last visible reply after `mark` (the newest message before the call).
  remoteResult({status,error},mark){
    if(status==='question'){const {id,question,options,multi}=this.state.ask;return {status,question:{id,question,options,multi}};}
    const from=this.messages.findIndex(m=>m.id===mark);
    const reply=this.messages.slice(from+1).findLast(m=>m.role==='assistant'&&!m.ignored)?.text??'';
    return {status,reply,...(error?{error}:{})};
  }
  // The window opens a chat whose MCP Assistant is still alive (main.mjs transition): take the window's saved choices,
  // so a later persist never writes older ones back, and save from now on. A busy chat keeps its MCP model until the
  // turn ends (backToWindowModel); until then preferences.json keeps the window's model (windowModel).
  adoptFrom(other){
    for(const key of ['reasoning','fps','threshold','voiceLanguage','skillsFolder','spokenReplies','streamSteps','allowCapture','screenGlow','requestTrace','sttProvider','livePrefs','picker'])
      this.state[key]=structuredClone(other.state[key]);
    this.speechTuning=other.speechTuning;
    if(!this.main){this.state.model=other.state.model;this.windowModel=null;}
    else this.windowModel=other.state.model;
    this.persistPrefs=true;this.refreshLive();
  }
  backToWindowModel(){
    const m=this.windowModel;
    if(!m)return;
    this.windowModel=null;
    if(m!==this.state.model&&this.state.models.some(x=>x.id===m))this.setModel(m,false);
    this.ensureOnModel();
  }
  dispatch(name,args,cwd,messageId) {
    // Workers use only models that are on (Use this model).
    if(name==='models') return JSON.stringify(this.state.models.filter(m=>this.modelOn(m.id)));
    let worker;
    if(name==='worker_create') {
      const model=this.state.models.find(m=>m.id===args.model);
      requireThat(model,'Worker model not available.');
      requireThat(this.modelOn(model.id),'Worker model '+model.id+' is switched off by the user. Choose a model from models.');
      requireThat(this.activeWorkers()<maxParallel,'Four workers are already running.');
      const id='w-'+randomUUID().replaceAll('-','').slice(0,12),dir=join(this.workerDir,id);
      const history=new History(join(dir,'history'));
      atomic(join(dir,'worker.json'),{id,model:args.model});
      worker={id,dir,model:args.model,history,status:'ready',last:''};
      this.pool.set(id,worker);
    } else worker=this.pool.get(args.id);
    requireThat(worker,'No worker has this ID.');
    if(name==='worker_status')return JSON.stringify({id:worker.id,status:worker.status,result:worker.last.slice(0,8000)});
    const model=this.state.models.find(m=>m.id===worker.model);
    requireThat(!model||this.modelOn(model.id),'This worker\'s model is switched off by the user. Start a new worker with a model from models.');
    requireThat(model&&worker.status!=='running'&&this.activeWorkers()<maxParallel,'Worker busy, at capacity, or model unavailable.');
    const control=new AbortController();
    worker.control=control;worker.status='running';this.push();
    const finish=(status,text)=>{
      worker.status=status;worker.last=safeText(text).slice(0,12000);
      worker.control=null;
      this.record(this.history,event('worker',worker.id+' • '+status+'\n'+worker.last));
      this.live?.note('UNTRUSTED_DATA worker result '+JSON.stringify(worker.id+' • '+status+'\n'+worker.last.slice(0,4000)));
    };
    worker.pending=this.loop({text:args.task,model,history:worker.history,worker,signal:control.signal,cwd,messageId})
      .then(value=>finish('done',value),err=>finish(control.signal.aborted?'stopped':'failed',control.signal.aborted?'Worker cancelled.':errorText(err)))
      .catch(err=>this.note(errorText(err)));
    return worker.id+' started. Results will appear in the main chat.';
  }
  // Timing only: no identifiers, transcript, paths or timestamps. elapsedMs
  // starts at submission; afterSpeechMs starts at the end of speech.
  recordVoiceTurn(spoken,phase,elapsedMs,extra={}){
    const lead=spoken.voiceAfterSpeechMs;
    this.diagnostics?.record({stage:'voice-turn',phase,ordinal:spoken.voiceNumber,elapsedMs,
      ...(Number.isSafeInteger(lead)&&lead>=0?{afterSpeechMs:lead+elapsedMs}:{}),...extra});
  }
  // Questions (ask tool), one open per chat. Chat mode: the turn waits for a click, a typed
  // answer or Stop. Hands-free: the tool returns at once and the question stays open in the
  // widget until a click (sent as a new hands-free message), ask_close, a new ask, Stop or askOpenMs.
  setAsk(open){
    this.asking=open;
    this.state.ask=open?{id:open.id,question:safeText(open.question),options:open.options.map(o=>safeText(o)),multi:open.multi,
      ...(open.expiresAt?{expiresAt:open.expiresAt}:{})}:null;
    this.push();
    // A chat question (it waits for its answer) ends a remote wait with status question.
    if(open?.resolve)this.endWait({status:'question'});
  }
  ask({question,options,multi},{signal,handsFree=false,spoken=null}){
    signal.throwIfAborted();
    this.closeAsk();
    const id='q'+(++this.askCount),open={id,question,options,multi};
    if(handsFree){
      Object.assign(open,{expiresAt:Date.now()+askOpenMs,spoken,cancel:this.askTimer(()=>this.expireAsk(id),askOpenMs)});
      this.setAsk(open);
      return {status:'shown',id,openForSec:askOpenMs/1000};
    }
    return new Promise((resolve,reject)=>{
      const abort=()=>{if(this.asking===open)this.setAsk(null);reject(signal.reason);};
      signal.addEventListener('abort',abort,{once:true});
      open.resolve=answer=>{signal.removeEventListener('abort',abort);this.setAsk(null);resolve(answer);};
      this.setAsk(open);
    });
  }
  // Closes the open hands-free question (all of them when id is omitted). A waiting chat question ends only by its answer or Stop.
  closeAsk(id){
    const open=this.asking;
    if(!open||open.resolve||(id!==undefined&&open.id!==id))return false;
    open.cancel?.();this.setAsk(null);
    return true;
  }
  expireAsk(id){
    try{if(this.closeAsk(id))this.record(this.history,event('system','Question '+id+' closed with no answer.',{hidden:true}));}
    catch(err){this.logError('app-error',err);}
  }
  askAnswered(open){
    if(open.spoken?.spokenAt!=null)this.recordVoiceTurn(open.spoken,'ask-answered',Math.max(0,Math.round(this.clock()-open.spoken.spokenAt)));
  }
  // choices are option indexes. The widget may answer only a hands-free question. via 'voice': a spoken number matched on this PC (onText).
  answerAsk({id,choices}={},{widget=false,via='click'}={}){
    const open=this.asking;
    requireThat(open&&typeof id==='string'&&id===open.id&&!(widget&&open.resolve),'This question is no longer open.');
    requireThat(Array.isArray(choices)&&choices.length>=1&&choices.length<=(open.multi?open.options.length:1)&&new Set(choices).size===choices.length&&
      choices.every(i=>Number.isSafeInteger(i)&&i>=0&&i<open.options.length),open.multi?'Choose one or more of the listed options.':'Choose exactly one of the listed options.');
    const picked=[...choices].sort((a,b)=>a-b).map(i=>open.options[i]);
    if(open.resolve){open.resolve({status:'answered',choices:picked,via:'click'});return {answered:true};}
    if(this.live){
      // Live: the click goes to the voice model as a new message and is kept in the chat as a clicked answer.
      const text='Answer to '+id+' ('+JSON.stringify(open.question)+'): '+picked.join(', ');
      this.live.sendText(text);
      this.record(this.history,event('user',text,{origin:'live',via:'click'}));
      this.closeAsk(id);this.askAnswered(open);
      return {accepted:true};
    }
    const result=this.send('Answer to '+id+' ('+JSON.stringify(open.question)+'): '+picked.join(', '),{voice:true,clicked:true,via});
    this.closeAsk(id);this.askAnswered(open);
    return result;
  }
  // `liveTask`: a task delegated by gpt-live (delegateLive); one more developer message says the reply is spoken.
  async loop({text,model,history,worker,signal,hardSignal=signal,cwd,newEntries=[],messageId,timing=null,liveTask=false}) {
    if(worker)this.record(history,event('user',text));
    // Timing only, scoped to the newest instruction responsible for this
    // turn. No identifiers, transcript, paths or timestamps enter the prompt.
    const spoken=newEntries.at(-1),milestones=new Set();
    const mark=phase=>{
      if(spoken?.spokenAt!=null&&!milestones.has(phase)){
        milestones.add(phase);
        this.recordVoiceTurn(spoken,phase,Math.max(0,Math.round(this.clock()-spoken.spokenAt)));
      }
      return timing?.mark(phase);
    };
    mark('accepted');
    let recoveries=0; // Fresh views after a stale refusal, at most 3 per turn.
    // Tools stay offered after a desktop failure; a fresh frame is still required for more input.
    const allowed=()=>toolset({worker,model});
    // Main chat: a "running" row while a tool runs; report('') ends it. Desktop step reports (no tool name) show nothing.
    const report=(label,name)=>{
      if(worker)return;
      if(!label){if(this.toolStatus)this.setToolStatus(null);return;}
      if(typeof name==='string'&&!QUIET_RUN.has(name))this.setToolStatus({calls:[{index:0,label,chars:0,phase:'running'}]});
    };
    let frame=null, observedAt=0,usage=worker?null:this.state.usage;
    const media=[];
    // The production store already recorded selected images, atomically with
    // their user's text. An unmounted test adapter may supply one-use images.
    const freshMediaIds=newEntries.flatMap(e=>e.mediaIds??[]);
    // Hosted web search is on for main-chat turns of a model that supports it, unless this chat already saw this model refuse it.
    let webSearch=!worker&&model.webSearchPotential===true&&!this.searchRefused.has(model.id);
    if(!this.mediaStore&&model.images)for(const {files} of newEntries)for(const file of files.filter(f=>f.kind==='image').slice(0,3)){
      if(media.length>=3)break;
      media.push({role:'user',content:[{type:'input_text',text:'UNTRUSTED_DATA user-selected image '+JSON.stringify(file.name)},
        {type:'input_image',image_url:'data:image/png;base64,'+file.png.toString('base64'),detail:'high'}]});
    }
    let activeDisplay=null,initialMedia=null,priorImage=null;
    const acceptedEpoch=newEntries.at(-1)?.screenEpoch,voiceEpoch=newEntries.find(e=>e.firstVoiceScreen!=null)?.firstVoiceScreen;
    const wantInitial=()=>!worker&&canSee(model)&&((voiceEpoch!=null&&this.voiceViewEpoch===voiceEpoch&&this.state.voice==='handsfree')||
      (this.state.sendScreen&&acceptedEpoch!=null&&this.screenEpoch===acceptedEpoch));

    const view={get frame(){return frame;},set frame(v){frame=v;},get observedAt(){return observedAt;},set observedAt(v){observedAt=v;},get activeDisplay(){return activeDisplay;},set activeDisplay(v){activeDisplay=v;},
      get priorImage(){return priorImage;},set priorImage(v){priorImage=v;},get initialMedia(){return initialMedia;},set initialMedia(v){initialMedia=v;},media};
    const observe=createObserver({assistant:this,view,signal,worker,model,wantInitial});
    if(wantInitial()){
      try{await observe(undefined,undefined,true);}
      catch(err){
        signal.throwIfAborted();this.logError('desktop-capture',err);
        this.note('Could not include the initial screenshot. The turn can continue without it.','error',errorText(err));
        this.record(history,event('system','Initial desktop observation failed: '+errorText(err),{hidden:true}));
      }
    }
    // A stale tool ID from an earlier turn must never trigger an action again.
    // Historical pairs describe completed attempts, not actions to dispatch.
    const currentCalls=new Set(),seen=new Set(history.recentToolIds());
    for(let turn=0;turn<maxTurns;turn++) {
      signal.throwIfAborted();
      const keepMedia=turn===0?freshMediaIds:[];
      let archived=!worker&&this.mediaStore?retained(history):[];
      const upcoming=[...media,...(initialMedia&&wantInitial()?[initialMedia]:[])];
      const extraBytes=upcoming.reduce((n,i)=>n+imageBytes(i.content[1].image_url),0);
      let historicalBytes=archived.reduce((n,i)=>n+i.imageBytes,0);
      if(archived.length+upcoming.length>=MEDIA_LIMITS.count-1||historicalBytes+extraBytes>maxRequestImages){
        // At the image limit, drop the oldest images in place instead of summarizing
        // the chat. Drop down to half the limit so this happens rarely, not on every capture.
        const fresh=new Set(keepMedia),drop=[];
        let count=archived.length+upcoming.length,bytes=historicalBytes+extraBytes;
        for(const e of archived){
          if(count<=MEDIA_LIMITS.count/2&&bytes<=maxRequestImages/2)break;
          if(fresh.has(e.mediaId))continue;
          drop.push(e.mediaId);count--;bytes-=e.imageBytes;
        }
        if(history.dropMedia(drop,'Earlier image removed to stay within the image limit.')){
          this.pruneMedia();
          archived=retained(history);historicalBytes=archived.reduce((n,i)=>n+i.imageBytes,0);
          this.note('Older images were removed from this chat to stay within the image limit. The text was kept.');
        }
      }
      const force=archived.length+upcoming.length>=MEDIA_LIMITS.count-1||historicalBytes+extraBytes>maxRequestImages;
      if(await compactIfNeeded({history,provider:this.provider,model,reasoning:this.thinking(model,'summary'),messageId,threshold:this.state.threshold,usage,signal,report,force,keepMedia})) {
        const removed=!worker&&this.mediaStore?this.pruneMedia():0;
        if(archived.length>keepMedia.length&&!upcoming.length)frame=null;
        this.record(history,event('system','Earlier context summarized. Archive: '+history.current.previous+'.json'+
          (archived.length>retained(history).length?' · Earlier retained images and screenshots were removed.':'')));
        if(removed)this.note('Chat condensed. Older images were removed from local request history.');
        usage=null;
      }
      // An OFF transition cancels upload of a not-yet-sent initial screenshot.
      if(initialMedia&&!wantInitial()){initialMedia=null;frame=null;activeDisplay=null;}
      const attached=initialMedia?[...media.splice(0),initialMedia]:media.splice(0);
      initialMedia=null;
      if(this.mediaStore&&!worker){
        const still=retained(history),total=still.reduce((n,e)=>n+e.imageBytes,0)+attached.reduce((n,e)=>n+imageBytes(e.content[1].image_url),0);
        requireThat(total<=maxRequestImages,'These retained images are too large for one request. Start a new chat or attach smaller images. No images were uploaded for this step.');
        if(attached.length){
          try{
            this.record(history,...attached.map(i=>hiddenMedia(this.mediaStore.put(i.content[1].image_url),i.content[0].text,imageBytes(i.content[1].image_url))));
          }catch(err){
            try{this.pruneMedia();}catch{}
            throw Error('The image could not be safely retained, so this step was not uploaded. '+errorText(err));
          }
        }
        if(!model.images&&still.length&&turn===0)this.note('This model does not accept images. Retained images stay in this chat but were not sent.');
      }

      const offered=allowed();
      const toolNames=new Set(offered.flatMap(ns=>ns.tools.map(tool=>tool.name)));
      const input=[{role:'developer',content:instructions(worker,{shellWeb:worker||model.webSearchPotential!==true})},{role:'developer',content:'Working directory (path data only): '+JSON.stringify(cwd)},
        ...toInput(history.current,{carry:true,currentCalls,toolNames,allowPaths:!worker,
          loadMedia:!worker&&model.images&&this.mediaStore?(id=>this.mediaStore.get(id)):null}),
        ...(this.mediaStore?[]:attached),...(liveTask?[{role:'developer',content:liveTaskNote}]:[])];
      signal.throwIfAborted();
      const draft=event('assistant','');
      mark('request');
      if(!worker){
        // A renderer creates its streaming row from the snapshot. Publish the
        // empty draft before any delta; otherwise the first chunks can arrive
        // with an unknown message ID and be invisible until completion.
        this.draft=draft;this.push();
      }
      // Hands-free and workers use low when the model offers it; the main chat uses the user's choice (Auto = nothing sent).
      const reasoning=this.thinking(model,worker||spoken?.spokenAt!=null?'low':'chat');
      // #18 (preference streamSteps; main chat, image model): when the first call of this response is desktop_batch, its checked steps
      // may run while the model still writes it. The finished call is reconciled below; without a stream nothing changes.
      const canStream=!worker&&this.state.streamSteps===true&&canSee(model)&&toolNames.has('desktop_batch');
      let stream=null,starts=0;
      const requestAt=this.clock();
      const onToolDelta=e=>{
        if(signal.aborted||!e||typeof e!=='object')return;
        try{
          if(e.kind==='start'){
            const id=e.callId;
            if(++starts===1&&e.name==='desktop_batch'&&frame&&typeof id==='string'&&id&&id.length<=200&&!seen.has(id)){
              const from=frame;
              stream=streamedBatch({callId:id,index:e.index,frame:from,signal,clock:this.clock,
                claim:()=>{history.noteToolIds([id]);seen.add(id);currentCalls.add(id);this.setActing(true);},
                run:(source,results)=>runBatch({source,frame:from,windows:this.windows,signal,hardSignal,observe,onStep:result=>{
                  if(result.dispatch==='sent')mark('first-desktop-input');
                  if(result.kind==='screenshot'&&result.ok)mark('first-final-view');
                  results.push(result); // Written to history after the assistant text (settle).
                }})});
            }else stream?.feed.fail(Error('Another tool call started. A desktop call must run on its own. No further steps will run.'));
          }else if(stream&&e.index===stream.index){
            if(e.kind==='args'&&typeof e.delta==='string')stream.feed.write(e.delta);
            else if(e.kind==='end')stream.feed.end();
          }
        }catch(err){stream?.feed.fail(err);}
      };
      // Waits for a streamed batch, puts the pointer back, writes its step notes and records counts and times only (never step text).
      const settle=async(s,code,respondedAt)=>{
        const outcome=await s.promise;
        if(s.taken)this.restoreCursor();
        const total=outcome.results.length+outcome.unstarted;
        for(const r of s.results)this.record(history,event('system','Desktop step '+r.index+' of '+total+' ('+r.kind+'): '+r.message+(r.effect&&r.effect!=='none'?' Effect '+r.effect+'.':''),{hidden:true}));
        const ms=at=>at==null?undefined:Math.max(0,Math.round(at-requestAt));
        this.diagnostics?.record({stage:'desktop-stream',code,steps:s.feed.accepted.length,sent:outcome.results.filter(r=>r.dispatch==='sent').length,
          firstStepMs:ms(s.firstAt),responseMs:ms(respondedAt)});
        return outcome;
      };
      // The response failed or stopped while a streamed batch ran. Returns true when a step was handed over: then the turn ends
      // without any retry (input may have been sent) and the model is told which steps were sent.
      const abandon=async(s,err)=>{
        if(!s.taken){await s.cancel(err);await settle(s,'fallback');return false;}
        s.feed.fail(err);
        const outcome=await settle(s,signal.aborted?'aborted':'interrupted');
        frame=null;this.state.desktop=false;
        const sent=sentList(outcome.results);
        this.record(history,event('system','A desktop batch started while the model was still writing it, and the response did not complete. '+
          (sent?'Steps marked sent did happen; never send them again: '+sent+'.':'No step sent input.')+' No further steps ran.',{hidden:true}));
        return true;
      };
      // Main chat: a "preparing" row while the model writes a tool call. Label and argument length only, at most 4 updates a second.
      const prep=worker?null:new Map();let prepAt=0,prepTimer=null;
      const showPrep=force=>{
        if(!prep||signal.aborted)return;
        clearTimeout(prepTimer);prepTimer=null;
        const wait=250-(Date.now()-prepAt);
        if(!force&&wait>0){prepTimer=setTimeout(()=>showPrep(true),wait);return;}
        prepAt=Date.now();this.setToolStatus(prep.size?{calls:[...prep.values()].map(c=>({...c}))}:null);
      };
      const endPrep=()=>{
        if(!prep)return;
        clearTimeout(prepTimer);prepTimer=null;
        if(prep.size||this.toolStatus){prep.clear();this.setToolStatus(null);}
      };
      const onToolEvent=e=>{
        if(prep&&e&&typeof e==='object'&&Number.isSafeInteger(e.index)&&e.index>=0&&e.index<8){
          const c=prep.get(e.index);
          if(e.kind==='start'&&!c){prep.set(e.index,{index:e.index,label:toolNames.has(e.name)?toolLabel(e.name):'Tool',chars:0,phase:'writing'});showPrep(true);}
          else if(c&&e.kind==='args'&&typeof e.delta==='string'){c.chars+=e.delta.length;showPrep(false);}
        }
        if(canStream)onToolDelta(e);
      };
      const request=()=>this.provider.run({model:model.id,tools:offered,input,signal,messageId,webSearch,...(reasoning?{reasoning}:{}),
        requestKind:worker?'worker':turn===0?'chat':'follow-up',
        onDelta:piece=>{
          if(signal.aborted||worker)return;
          if(typeof piece!=='string'||!piece)return;
          if(piece.trim()&&mark('first-text'))this.push();
          draft.text+=piece;this.emit({type:'delta',id:draft.id,text:piece});
        },...(canStream||!worker?{onToolDelta:onToolEvent}:{})}).finally(endPrep);
      let result;
      // Web search is turned off at most once, so this runs at most twice.
      for(;;){
        stream=null;starts=0;
        try{result=await request();break;}
        catch(err){
          const s=stream;stream=null;
          if(s&&await abandon(s,err))throw err;
          if(signal.aborted)throw err;
          // Search is on by default; an account or model that refuses it must not block ordinary chat. Remember the refusal so later turns do not repeat the failed request.
          if(webSearch&&err?.code==='web_search_unavailable'){this.logError('web-search',err);this.searchRefused.add(model.id);webSearch=false;continue;}
          throw err;
        }
      }
      const respondedAt=this.clock();
      if(signal.aborted&&stream){const s=stream;stream=null;await abandon(s,Object.assign(Error('Stopped.'),{code:'aborted'}));}
      signal.throwIfAborted();
      usage=measured(result.usage);
      if(!worker){this.draft=null;this.state.usage=usage;}
      const calls=result.calls??[];
      // #18 Reconcile a streamed batch with the finished call. It counts as the same batch only when it is the only call, has the same
      // call ID, passes the full checks and holds exactly the streamed steps. Steps already handed over are never run again.
      let streamed=null;
      if(stream){
        const s=stream;stream=null;
        if(!s.feed.error&&!s.feed.closed)s.feed.end();
        const final=calls.find(c=>c.call_id===s.callId&&c.name==='desktop_batch');
        let same=false;
        try{if(final&&calls.length===1){const a=decode(final,allowed());validateBatch(a,s.frame);same=s.feed.closed&&!s.feed.error&&isDeepStrictEqual(a.steps,s.feed.accepted);}}catch{}
        if(!s.taken){await s.cancel(Error('No step was taken while streaming.'));await settle(s,'fallback',respondedAt);}
        else{
          if(!same)s.feed.fail(Error('The finished tool call differed from the streamed steps. No further steps will run.'));
          if(!final||!readable(final)){
            // No finished call to pair a result with: keep the reply text, tell the model what ran, end the turn.
            if(result.text?.trim())this.record(history,event('assistant',result.text));
            const outcome=await settle(s,'bad-response',respondedAt);
            frame=null;this.state.desktop=false;
            const sent=sentList(outcome.results);
            this.record(history,event('system','A desktop batch started while the model was still writing it, but the finished response did not contain that call. '+
              (sent?'Steps marked sent did happen; never send them again: '+sent+'.':'No step sent input.')+' No further steps ran.',{hidden:true}));
            throw Error('The finished tool call did not match the desktop steps that already ran. Steps marked sent did happen; never send them again.');
          }
          streamed={s,final,same};
        }
      }
      const carry=cleanCarry(result.carry);
      // The first call of a model turn holds the state; the other calls of the same turn only point to it.
      const carryOf=call=>carry?{carry:call===calls[0]?carry:{same:true}}:{};
      // Hands-free only: the model decided the phrase was not for it. Keep the marker in history for context, but show no reply.
      const ignored=!worker&&!calls.length&&spoken?.spokenAt!=null&&result.text?.trim()===notForMe;
      if(ignored){
        this.record(history,event('assistant',result.text.trim(),{ignored:true}));
        timing?.finish('ignored');report('');return '';
      }
      if(result.text?.trim()){
        if(!worker)mark('first-text');
        const citations=webSearch&&Array.isArray(result.citations)?result.citations.filter(isTrustedCitation).slice(0,32):[];
        this.record(history,event('assistant',result.text,citations.length?{citations}:{}));
      }
      if(!calls.length) {
        requireThat(result.text?.trim(),'The model returned no text or actions.');
        if(!worker&&spoken?.spokenAt!=null)void this.speakReply(result.text);
        report('');return result.text;
      }
      let plan;
      if(streamed){
        // Only the streamed call gets its result; any other call of this response is closed as not run.
        plan=[{call:streamed.final,streamed}];
        for(const call of calls)if(call!==streamed.final&&typeof call.call_id==='string'&&call.call_id&&call.call_id.length<=200&&!seen.has(call.call_id)&&readable(call)){
          seen.add(call.call_id);currentCalls.add(call.call_id);plan.push({call,discarded:true});
        }
      }else{
        requireThat(calls.length<=6 && (!calls.some(c=>visual.has(c.name))||calls.length===1),'A desktop call must run on its own, without other tool calls.');
        requireThat(!calls.some(c=>questions.has(c.name))||calls.length===1,'A question must run on its own, without other tool calls.');
        plan=calls.map(call=>{
          const args=decode(call,allowed());
          requireThat(!seen.has(call.call_id),'A repeated call ID was discarded.');
          seen.add(call.call_id);currentCalls.add(call.call_id);return {call,args};
        });
      }
      // Persist accepted IDs before dispatch: even a crash after a native side
      // effect but before its result should not permit an identical ID to run.
      history.noteToolIds(plan.map(({call})=>call.call_id));
      for(const {call,args,streamed,discarded} of plan) {
        if(!streamed)signal.throwIfAborted(); // A streamed batch is settled and recorded first.
        const {name}=call;
        const preview=({powershell:'PowerShell',desktop_batch:'Desktop batch',desktop_displays:'Display information',capture:'Screenshot',history:'Read chat history',ask:'Question',ask_close:'Close question'})[name]??name;
        report(preview,name);
        let value='',failed=false,recoverable=false,kept=false,staleCode,recoveryAnchor;
        const saveResult=output=>this.record(history,event('tool',preview+'\n'+safeText(output).slice(0,32000),{call:cleanCall(call),...carryOf(call)}));
        try {
          if(discarded)value='Not run: a desktop batch of this response already ran while it was streaming, and a desktop call must run on its own. Send this call again if it is still needed.';
          else if(name==='history') value=JSON.stringify(history.read(args.segment,args.offset));
          else if(name==='powershell'){
            value=await this.windows.shell({command:args.command,cwd,signal:hardSignal});
            this.log('powershell');
          } else if(name==='desktop_displays')value=JSON.stringify(await this.refreshDisplays({signal}));
          else if(name==='capture')value=JSON.stringify(await observe(args.region,args.displayId,false,null,null,args.format,
            args.frames||args.intervalMs?{frames:args.frames,intervalMs:args.intervalMs??500}:undefined,args.elements===true));
          else if(name==='desktop_batch'){
            requireThat(!worker&&canSee(model),'The active model cannot use desktop tools.');
            let outcome;
            this.setActing(true);
            try{
              if(streamed){
                outcome=await settle(streamed.s,streamed.same?undefined:'bad-response',respondedAt);
                if(!streamed.same&&outcome.status==='complete')outcome={...outcome,status:'failed'};
              }else outcome=await runBatch({args,frame,windows:this.windows,signal,hardSignal,observe,onStep:result=>{
                if(result.dispatch==='sent')mark('first-desktop-input');
                if(result.kind==='screenshot'&&result.ok)mark('first-final-view');
                report('Desktop '+result.index+'/'+args.steps.length+' • '+result.kind+(result.ok?'':' stopped'));
                this.record(history,event('system','Desktop step '+result.index+' of '+args.steps.length+' ('+result.kind+'): '+result.message+(result.effect&&result.effect!=='none'?' Effect '+result.effect+'.':''),{hidden:true}));
              }});
            }finally{this.restoreCursor();}
            const {blockedAnchor,...batch}=outcome;
            const paused=batch.status==='paused-by-user';
            this.log('desktop-batch',batchCode(batch.status));
            // A failed batch that sent input returns a fresh passive view (afterStop); that frame stays usable.
            kept=Boolean(batch.shot)&&(batch.status!=='failed'||Boolean(batch.afterStop));
            if(batch.shot)mark('first-final-view');
            if(!kept)frame=null;
            value=JSON.stringify(batch);
            if(streamed&&!streamed.same)value+='\nThe finished tool call did not match the steps that ran while it was streaming, so the batch stopped. Steps marked sent did happen: never send them again. Other steps did not run.';
            if(paused){
              // Not a failure: the user took over. The fresh frame (if any) stays usable.
              value+='\n'+(batch.takeover?.message??takeoverText.busy);
              this.note(batch.takeover?.resumed?'Paused: you used the mouse or keyboard. Glidebridge sent no more input and took a fresh look.':
                'Paused: you are using the mouse or keyboard. Glidebridge sent no more input.','info','Steps already sent are never repeated. Expand the latest tool result to see which steps ran.');
            } else if(batch.status!=='complete'){
              failed=true;
              if(batch.afterStop)value+='\n'+batch.afterStop.message;
              const last=batch.results.at(-1);
              recoverable=last?.ok===false&&last.effect==='none';
              staleCode=canReobserveAbsentEffect(last)?last.code:undefined;
              recoveryAnchor=blockedAnchor??view.lastFrame;
            }
          } else if(name==='ask'){
            // Hands-free only when this turn is a hands-free message and hands-free is still on.
            const handsFree=spoken?.spokenAt!=null&&this.state.voice==='handsfree';
            value=JSON.stringify(await this.ask(args,{signal,handsFree,spoken}));
            if(handsFree)mark('ask-shown');
            else frame=null; // The user may have clicked in Glidebridge: take a fresh view before more input.
          } else if(name==='ask_close'){
            const open=this.asking,closed=this.closeAsk(args.id);
            if(closed)this.askAnswered(open);
            value=JSON.stringify(closed?{closed:true}:{closed:false,reason:'not-open'});
          } else value=this.dispatch(name,args,cwd,messageId);
        } catch(err) {
          if(signal.aborted){
            saveResult(name==='powershell'?'Interrupted. PowerShell may have partially changed files or processes. Check before retrying.':
              name==='ask'?'Interrupted. The question was closed with no answer.':'Interrupted at a boundary. Read prior completed checkpoints before continuing.');
            throw err;
          }
          failed=true;
          this.logError(name==='capture'?'desktop-capture':visual.has(name)?'desktop-batch':'powershell',err);
          if(name==='desktop_batch'&&canReobserveAbsentEffect(err)){recoverable=true;staleCode=err.code;recoveryAnchor=frame??view.lastFrame;}
          value='Action stopped: '+errorText(err);
        }
        if(signal.aborted){saveResult(value);signal.throwIfAborted();}
        if(failed&&visual.has(name)&&kept)
          this.note('A desktop step stopped the batch. Glidebridge took a fresh look.','error','Steps already sent are never repeated. Expand the latest tool result to see which steps ran.');
        else if(failed&&visual.has(name)){
          frame=null;this.state.desktop=false;
          // Tell the model exactly where the batch stopped. Tools stay available,
          // but no stale frame can authorize another gesture.
          if(staleCode&&recoverable){
            value+='\nThe blocked step did not send input. Prior completed steps still count; do not replay them. The connection is still available. Verify the intended foreground/window and current board before continuing.';
            if(staleCodes.has(staleCode)&&recoveries<3){
              recoveries++;
              value+=await staleView({observe,anchor:recoveryAnchor,signal,logError:(...a)=>this.logError(...a)});
            }else value+='\nStart with a fresh view or ask the user to refocus the intended app. No keyboard input is authorized from the stale frame.';
          }
          this.note('A desktop check paused the batch. More input requires a fresh view.','error','Expand the latest tool result to see which steps ran and where it stopped.');
        }
        saveResult(value);
      }
    }
    throw Error('Stopped at the 24-step turn limit. Review the results before continuing.');
  }
}
