import {createHmac,randomBytes} from 'node:crypto';
import {appendFileSync,closeSync,fstatSync,lstatSync,mkdirSync,openSync,unlinkSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {safeText} from './history.mjs';

const LIMIT=512*1024, RECORDS=200, TERMINAL_BYTES=1024, MINUTES=10*60_000, TEXT=8192, ITEMS=160;
const endings=new Set(['user-stop','timeout','size-cap','event-cap','app-error','session-switch','app-quit','cleared']);
const kinds=new Set(['chat','worker','summary','follow-up']);
const roles=new Set(['assistant','user','developer','system']);
const sensitive=/authorization|cookie|password|secret|token|credential|api.?key|(^|_)url$|(^|_)path$|base64|image|audio|video|file.?data|bytes/i;
const text=v=>typeof v==='string'?safeText(v.slice(0,64*1024)
  .replace(/-----BEGIN [^-]+-----[\s\S]*?(?:-----END [^-]+-----|$)/g,'[redacted key]')
  .replace(/(?:data:[^\s"',]+,)[^\s"']+/gi,'[media omitted]')
  .replace(/[A-Za-z0-9+/_-]{64,}={0,2}/g,'[long encoded value omitted]')
  .replace(/(?:[A-Za-z]:\\(?:[^\s"'<>|]+)|\\\\[^\s"'<>]+|\/(?:home|Users|tmp|var|workspace)\/[^\s"']+)/g,'[path omitted]'))
  .slice(0,TEXT)+(v.length>TEXT?' [truncated]':''):undefined;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const slug=x=>typeof x==='string'&&/^[a-z][a-z0-9_.-]{0,59}$/i.test(x)?x:undefined;
const metric=x=>Number.isSafeInteger(x)&&x>=0?x:x===null?null:undefined;
function safeDir(dir){
  return lstatSync(dir,{throwIfNoEntry:false})?.isDirectory()&&
    (dir===dirname(dir)||safeDir(dirname(dir)));
}
function safeFile(path){
  const st=lstatSync(path,{throwIfNoEntry:false});
  if(st&&(!st.isFile()||st.nlink!==1))throw Error('Unsafe trace target');
  return st;
}
function redactArgs(v, depth=0){
  if(depth>6)return '[nested values omitted]';
  if(Array.isArray(v))return v.slice(0,40).map(x=>redactArgs(x,depth+1));
  if(object(v))return Object.fromEntries(Object.entries(v).slice(0,40)
    .map(([k,x])=>[text(k),sensitive.test(k)?'[redacted]':redactArgs(x,depth+1)]));
  if(typeof v==='string')return text(v);
  return typeof v==='boolean'||typeof v==='number'||v===null?v:undefined;
}
function args(v){
  if(typeof v!=='string'||v.length>TEXT)return '[arguments omitted: oversized or unavailable]';
  try{return redactArgs(JSON.parse(v));}catch{return '[arguments omitted: invalid JSON]';}
}
function usage(v){
  if(v===null)return null;
  if(!object(v))return undefined;
  const d=v.input_tokens_details;
  return {input_tokens:metric(v.input_tokens),output_tokens:metric(v.output_tokens),total_tokens:metric(v.total_tokens),
    input_tokens_details:object(d)?{
      cached_tokens:metric(d.cached_tokens),cache_write_tokens:metric(d.cache_write_tokens),
      cache_write_tokens_details:object(d.cache_write_tokens_details)?{
        ttl_30m_tokens:metric(d.cache_write_tokens_details.ttl_30m_tokens),
        ttl_12h_tokens:metric(d.cache_write_tokens_details.ttl_12h_tokens)}:undefined,
    }:d===null?null:undefined,
    output_tokens_details:object(v.output_tokens_details)?{reasoning_tokens:metric(v.output_tokens_details.reasoning_tokens)}:undefined};
}

// Compare serialized items, not tokens. Mark gaps in large traces explicitly;
// no inference about a provider's private cache or billing can follow from this.
function compare(previous,current){
  if(!previous)return;
  const count=Math.min(previous.length,current.length);
  let sharedItems=0;
  while(sharedItems<count&&previous.items.has(sharedItems)&&
    previous.items.get(sharedItems)===current.items.get(sharedItems))sharedItems++;
  const change=sharedItems<count ?
    previous.items.has(sharedItems)&&current.items.has(sharedItems)?'changed':'incomplete'
    :previous.length===current.length?'same':previous.length<current.length?'appended':'shorter';
  return {previousCall:previous.call,sharedItems,change,
    ...(change==='changed'?{firstDifferentIndex:sharedItems}:{}),
    modelMatches:previous.model===current.model,routeMatches:previous.route===current.route,
    toolsMatch:previous.tools===current.tools,instructionsMatch:previous.instructions===current.instructions};
}

export class RequestTrace{
  constructor({dir,now=Date.now}={}){
    this.dir=dir?resolve(dir):null;
    this.now=now;
    this.active=null;
    this.clear(); // Never retain previous-process capture.
  }
  get path(){return this.dir?join(this.dir,'request-trace.jsonl'):null;}
  status(){
    if(this.deadline&&this.now()>=this.deadline)this.clear('timeout');
    let hasFile=false;
    try{hasFile=Boolean(this.dir&&safeDir(this.dir)&&safeFile(this.path));}catch{}
    return {active:!!this.active,accepting:!!this.active&&!this.capped,mode:this.mode??null,endReason:this.endReason??null,endedAt:this.endedAt??null,expiresAt:this.deadline??null,capped:!!this.capped,hasFile,maxBytes:LIMIT,maxEvents:RECORDS};
  }
  start({mode='metadata',sessionId}={}){
    if(!this.dir||!sessionId||!['metadata','detailed'].includes(mode))throw Error('Trace is unavailable');
    const root=dirname(this.dir);
    if(!safeDir(root))throw Error('Trace folder is unavailable');
    if(!lstatSync(this.dir,{throwIfNoEntry:false}))mkdirSync(this.dir,{mode:0o700});
    if(!safeDir(this.dir))throw Error('Trace folder is unsafe');
    this.clear();
    const state={mode,sessionId,key:randomBytes(32),expiresAt:this.now()+MINUTES,records:0,pending:0,id:0};
    state.fd=openSync(this.path,'ax',0o600);
    this.active=state;
    this.mode=mode;
    this.capped=false;
    this.deadline=state.expiresAt;
    this.timer=setTimeout(()=>this.clear('timeout'),MINUTES);
    this.timer.unref?.();
    return this.status();
  }
  deactive(){
    const active=this.active;
    this.active=null;
    active?.key.fill(0);
    if(active)try{closeSync(active.fd);}catch{}
  }
  ending(reason){
    this.endReason=endings.has(reason)?reason:'app-error';
    this.endedAt=this.now();
  }
  stop(reason='user-stop'){
    const state=this.active;
    if(state){
      this.ending(reason);
      try{this.append(state,{event:'trace-end',reason:this.endReason},{ending:true});}catch{
        this.ending('app-error');
      }
      this.deactive();
    }
    return this.status();
  }
  clear(reason){
    clearTimeout(this.timer);
    this.deadline=null;
    if(reason)this.ending(reason);
    else {this.endReason=null;this.endedAt=null;}
    this.mode=null;
    this.capped=false;
    this.deactive();
    try{if(this.dir&&safeDir(this.dir)&&safeFile(this.path))unlinkSync(this.path);}catch{}
    return this.status();
  }
  cap(state,reason){
    this.capped=true;
    this.ending(reason);
    if(!state.pending)this.stop(reason);
  }
  append(state,row,{terminal=false,ending=false}={}){
    if(this.active!==state||!this.status().active)return false;
    if(!safeDir(this.dir))throw Error('Trace path is unavailable');
    const f=safeFile(this.path), actual=fstatSync(state.fd);
    if(!f||!actual.isFile()||actual.nlink!==1||actual.dev!==f.dev||actual.ino!==f.ino)
      throw Error('Trace file changed');
    if(!ending&&state.records+state.pending+(terminal?2:3)>RECORDS){
      this.cap(state,'event-cap');return false;
    }
    const encode=body=>JSON.stringify({at:new Date(this.now()).toISOString(),...body})+'\n';
    let line=encode(row);
    if(Buffer.byteLength(line)>96*1024){
      const {input,tools,instructions,...small}=row;
      line=encode({...small,inputOmitted:row.inputCount,toolDetailsOmitted:row.toolCount,
        omitted:'oversized detail',instructions:instructions&&{chars:instructions.chars,digest:instructions.digest}});
    }
    if(actual.size+Buffer.byteLength(line)+(ending?0:state.pending+(terminal?1:2))*TERMINAL_BYTES>LIMIT){
      if(!ending)this.cap(state,'size-cap');return false;
    }
    appendFileSync(state.fd,line);
    state.records++;
    return true;
  }
  begin(payload,{sessionId,requestKind,route}={}){
    try{
      if(!this.status().active||this.active.sessionId!==sessionId)return;
      const state=this.active;
      if(this.capped)return;
      if(state.records+state.pending+3>RECORDS){this.cap(state,'event-cap');return;}
      const call=++state.id, detailed=state.mode==='detailed';
      const digest=(v)=>createHmac('sha256',state.key).update(v).digest('hex').slice(0,32);
      const hashItem=(x)=>digest(JSON.stringify(x)??'null');
      const t=(v)=>typeof v==='string'?{chars:v.length,digest:digest(v),
        ...(detailed?(v.trimStart().startsWith('UNTRUSTED_DATA')?{textOmitted:true}:{text:text(v)}):{})}:undefined;
      const link=v=>typeof v==='string'?digest(v):undefined;
      const part=p=>p?.type==='input_text'?{type:'input_text',text:t(p.text)}:
        p?.type==='input_image'?{type:'input_image',media:p.image_url?.startsWith?.('data:image/jpeg;')?'jpeg':'png',encodedChars:p.image_url?.length,digest:link(p.image_url)}:{type:'omitted'};
      const item=x=>x?.type==='function_call'?{
        type:'function_call',name:slug(x.name),namespace:x.namespace==='glidebridge'?x.namespace:undefined,
        callIdDigest:link(x.call_id),argumentsDigest:link(x.arguments),
        ...(detailed?{arguments:args(x.arguments)}:{})}:
        x?.type==='function_call_output'?{type:'function_call_output',callIdDigest:link(x.call_id),
          output:{chars:typeof x.output==='string'?x.output.length:undefined,digest:link(x.output),textOmitted:true}}:
        {role:roles.has(x?.role)?x.role:undefined,content:typeof x?.content==='string'?t(x.content):
          Array.isArray(x?.content)?x.content.slice(0,8).map(part):undefined};
      const fn=x=>({name:slug(x?.name),digest:hashItem(x),strict:typeof x?.strict==='boolean'?x.strict:undefined,
        ...(detailed?{description:text(x?.description),parameters:redactArgs(x?.parameters)}:{})});
      const input=Array.isArray(payload.input)?payload.input:[];
      const tools=Array.isArray(payload.tools)?payload.tools:[];
      const indices=(n,max)=>n<=max?Array.from({length:n},(_,i)=>i):
        [...Array.from({length:max/2},(_,i)=>i),...Array.from({length:max/2},(_,i)=>n-max/2+i)];
      const fingerprints=indices(input.length,512).map(index=>({index,digest:hashItem(input[index])}));
      const lookup=new Map(fingerprints.map(x=>[x.index,x.digest]));
      const baseline=['chat','follow-up'].includes(requestKind)?
        {call,length:input.length,items:lookup,route,model:payload.model,tools:hashItem(tools),
          instructions:hashItem(payload.instructions)}:null;
      const detail=indices(input.length,ITEMS);
      const written=this.append(state,{event:'request',call,route:['siwc-http-v1','offline'].includes(route)?route:undefined,requestKind:kinds.has(requestKind)?requestKind:undefined,
        prefix:baseline?compare(state.previous,baseline):undefined,
        model:slug(payload.model),options:{stream:typeof payload.stream==='boolean'?payload.stream:undefined,
          store:typeof payload.store==='boolean'?payload.store:undefined,
          cacheKeySent:Object.hasOwn(payload,'prompt_cache_key'),
          cacheRetentionSent:Object.hasOwn(payload,'prompt_cache_retention'),
          cacheOptionsSent:Object.hasOwn(payload,'prompt_cache_options'),
          toolChoiceDigest:Object.hasOwn(payload,'tool_choice')?hashItem(payload.tool_choice):undefined,
          parallelToolCalls:typeof payload.parallel_tool_calls==='boolean'?payload.parallel_tool_calls:undefined},
        instructions:t(payload.instructions),inputCount:input.length,
        input:detail.map(index=>({index,...item(input[index]),digest:lookup.get(index)})),
        inputOmitted:input.length-detail.length,inputFingerprints:fingerprints,
        fingerprintOmitted:input.length-fingerprints.length,
        toolCount:tools.length,tools:tools.slice(0,16).map(x=>({type:['web_search','web_search_preview','namespace'].includes(x?.type)?x.type:undefined,namespace:x?.name==='glidebridge'?x.name:undefined,
          digest:hashItem(x),tools:Array.isArray(x?.tools)?x.tools.slice(0,64).map(fn):undefined}))});
      if(!written)return;
      if(baseline)state.previous=baseline;
      state.pending++;
      let done=false;
      return (value,ok=true)=>{
        if(done)return;
        done=true;
        state.pending--;
        try{this.append(state,{event:ok?'completed':'failed',call,usage:usage(value)},{terminal:true});
          if(this.active===state&&this.capped&&!state.pending)this.stop(this.endReason);
        }catch{if(this.active===state)this.stop('app-error');}
      };
    }catch{if(this.active)this.stop('app-error');}
  }
}
