import {createHmac,randomBytes} from 'node:crypto';
import {appendFileSync,closeSync,fstatSync,lstatSync,mkdirSync,openSync,renameSync,unlinkSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {safeText} from './history.mjs';
import {effort} from './reasoning.mjs';

const LIMIT=512*1024, TEXT=8192, ITEMS=160;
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
const chatId=x=>typeof x==='string'&&/^[A-Za-z0-9-]{1,64}$/.test(x)?x:undefined;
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

// The request trace is one On/Off switch (preference `requestTrace`, main applies it). On records every
// chat with redacted text until it is turned off, also after a restart; there is no timer and no event cap.
// At LIMIT the file rolls to request-trace.previous.jsonl, like diagnostics. Only Clear trace deletes files.
export class RequestTrace{
  constructor({dir,now=Date.now}={}){
    this.dir=dir?resolve(dir):null;
    this.now=now;
    this.on=false;
    this.failed=false;
    // One HMAC key per app run, in memory only. Rows carry `period` (never the key): digests compare only within one period.
    this.key=randomBytes(32);
    this.period=randomBytes(4).toString('hex');
    this.call=0;
    this.previous=new Map(); // chat ID → its last main request, so `prefix` never compares two chats
  }
  get path(){return this.dir?join(this.dir,'request-trace.jsonl'):null;}
  get previousPath(){return this.dir?join(this.dir,'request-trace.previous.jsonl'):null;}
  files(){
    const found=[];
    try{if(this.dir&&safeDir(this.dir))for(const path of [this.previousPath,this.path]){
      try{const st=safeFile(path);if(st)found.push({path,size:st.size});}catch{}
    }}catch{}
    return found;
  }
  // The newest file, for Show trace file.
  file(){return this.files().at(-1)?.path??null;}
  status(){
    const files=this.files();
    return {on:this.on,hasFile:files.length>0,bytes:files.reduce((n,f)=>n+f.size,0),maxBytes:LIMIT,period:this.period,writeFailed:this.failed};
  }
  set(on){
    if(typeof on!=='boolean')throw Error('Invalid toggle.');
    if(on===this.on)return this.status();
    if(on){
      if(!this.dir)throw Error('Trace is unavailable');
      if(!safeDir(dirname(this.dir)))throw Error('Trace folder is unavailable');
      if(!lstatSync(this.dir,{throwIfNoEntry:false}))mkdirSync(this.dir,{mode:0o700});
      if(!safeDir(this.dir))throw Error('Trace folder is unsafe');
      this.on=true;
      this.write({event:'trace-start'});
    }else{
      this.write({event:'trace-end'});
      this.on=false;
    }
    return this.status();
  }
  // Deletes both files. While On, recording goes on in a new file.
  clear(){
    this.previous.clear();
    try{if(this.dir&&safeDir(this.dir))for(const path of [this.path,this.previousPath])
      try{if(safeFile(path))unlinkSync(path);}catch{}}catch{}
    if(this.on)this.write({event:'trace-start'});
    return this.status();
  }
  // Never throws: a failed write is shown in the status and chat goes on.
  write(row){
    if(!this.on)return false;
    try{
      const encode=body=>JSON.stringify({at:new Date(this.now()).toISOString(),period:this.period,...body})+'\n';
      let line=encode(row);
      if(Buffer.byteLength(line)>96*1024){
        const {input,tools,instructions,...small}=row;
        line=encode({...small,inputOmitted:row.inputCount,toolDetailsOmitted:row.toolCount,
          omitted:'oversized detail',instructions:instructions&&{chars:instructions.chars,digest:instructions.digest}});
      }
      if(!safeDir(this.dir))throw Error('Trace path is unavailable');
      let before=safeFile(this.path);
      if(before&&before.size+Buffer.byteLength(line)>LIMIT){
        if(safeFile(this.previousPath))unlinkSync(this.previousPath);
        renameSync(this.path,this.previousPath);
        before=undefined;
      }
      // A new file is created with `ax` (never through a link); an existing one must stay the same regular file.
      const fd=openSync(this.path,before?'a':'ax',0o600);
      try{
        const actual=fstatSync(fd),named=safeFile(this.path);
        if(!named||!actual.isFile()||actual.nlink!==1||actual.dev!==named.dev||actual.ino!==named.ino||
          before&&(before.dev!==actual.dev||before.ino!==actual.ino))throw Error('Trace file changed');
        appendFileSync(fd,line);
      }finally{closeSync(fd);}
      this.failed=false;
      return true;
    }catch{this.failed=true;return false;}
  }
  begin(payload,{sessionId,requestKind,route}={}){
    try{
      if(!this.on)return;
      const call=++this.call, chat=chatId(sessionId), key=this.key;
      const digest=(v)=>createHmac('sha256',key).update(v).digest('hex').slice(0,32);
      const hashItem=(x)=>digest(JSON.stringify(x)??'null');
      const t=(v)=>typeof v==='string'?{chars:v.length,digest:digest(v),
        ...(v.trimStart().startsWith('UNTRUSTED_DATA')?{textOmitted:true}:{text:text(v)})}:undefined;
      const link=v=>typeof v==='string'?digest(v):undefined;
      const part=p=>p?.type==='input_text'?{type:'input_text',text:t(p.text)}:
        p?.type==='input_image'?{type:'input_image',media:p.image_url?.startsWith?.('data:image/jpeg;')?'jpeg':'png',encodedChars:p.image_url?.length,digest:link(p.image_url)}:{type:'omitted'};
      const item=x=>x?.type==='function_call'?{
        type:'function_call',name:slug(x.name),namespace:x.namespace==='glidebridge'?x.namespace:undefined,
        callIdDigest:link(x.call_id),argumentsDigest:link(x.arguments),arguments:args(x.arguments)}:
        x?.type==='function_call_output'?{type:'function_call_output',callIdDigest:link(x.call_id),
          output:{chars:typeof x.output==='string'?x.output.length:undefined,digest:link(x.output),textOmitted:true}}:
        {role:roles.has(x?.role)?x.role:undefined,content:typeof x?.content==='string'?t(x.content):
          Array.isArray(x?.content)?x.content.slice(0,8).map(part):undefined};
      const fn=x=>({name:slug(x?.name),digest:hashItem(x),strict:typeof x?.strict==='boolean'?x.strict:undefined,
        description:text(x?.description),parameters:redactArgs(x?.parameters)});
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
      const written=this.write({event:'request',call,chat,route:['siwc-http-v1','openai-chat-v1','openai-responses-v1','anthropic-messages-v1','offline'].includes(route)?route:undefined,requestKind:kinds.has(requestKind)?requestKind:undefined,
        prefix:baseline?compare(this.previous.get(chat??''),baseline):undefined,
        model:slug(payload.model),options:{reasoning:effort(payload.reasoning?.effort),stream:typeof payload.stream==='boolean'?payload.stream:undefined,
          store:typeof payload.store==='boolean'?payload.store:undefined,
          toolChoiceDigest:Object.hasOwn(payload,'tool_choice')?hashItem(payload.tool_choice):undefined,
          parallelToolCalls:typeof payload.parallel_tool_calls==='boolean'?payload.parallel_tool_calls:undefined},
        instructions:t(payload.instructions),inputCount:input.length,
        input:detail.map(index=>({index,...item(input[index]),digest:lookup.get(index)})),
        inputOmitted:input.length-detail.length,inputFingerprints:fingerprints,
        fingerprintOmitted:input.length-fingerprints.length,
        toolCount:tools.length,tools:tools.slice(0,16).map(x=>({type:['web_search','web_search_preview','namespace'].includes(x?.type)?x.type:undefined,namespace:x?.name==='glidebridge'?x.name:undefined,
          digest:hashItem(x),tools:Array.isArray(x?.tools)?x.tools.slice(0,64).map(fn):undefined}))});
      if(!written)return;
      if(baseline)this.previous.set(chat??'',baseline);
      let done=false;
      // The completion may land in the next file after a roll; `call` pairs it. Nothing is written while Off.
      return (value,ok=true)=>{
        if(done)return;
        done=true;
        this.write({event:ok?'completed':'failed',call,usage:usage(value)});
      };
    }catch{this.failed=true;}
  }
}
