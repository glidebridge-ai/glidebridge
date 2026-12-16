import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {atomic} from './history.mjs';

const HOUR=3600000, LIMIT=4096, MESSAGE_LIMIT=256;
const fields=['input','output','cacheRead','cacheWrite'];
function key(id){
  if(typeof id!=='string'||!id.trim()) throw Error('Missing usage identifier');
  return createHash('sha256').update(id).digest('hex');
}
const count=n=>Number.isSafeInteger(n)&&n>=0?n:null;
function normalize(u){
  // OpenAI ResponseUsage.InputTokensDetails. Both cache metrics are breakdowns,
  // not extra input. Never derive writes from the number of uncached tokens.
  const input=count(u?.input_tokens), d=u?.input_tokens_details;
  const subset=n=>input!==null&&n>input?null:count(n);
  return {input,output:count(u?.output_tokens),cacheRead:subset(d?.cached_tokens),
    cacheWrite:subset(d?.cache_write_tokens)};
}
// Classify exactly the wire fields consumed by the ledger without retaining values.
export function usageFieldStatus(usage){
  const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v);
  const own=(v,k)=>object(v)&&Object.hasOwn(v,k)?v[k]:undefined;
  const classify=(value,total=null)=>{
    if(value===undefined)return 'missing';
    if(value===null)return 'null';
    if(count(value)===null||(total!==null&&value>total))return 'invalid';
    return value===0?'zero':'positive';
  };
  const input=own(usage,'input_tokens'), details=own(usage,'input_tokens_details');
  return {input:classify(input),output:classify(own(usage,'output_tokens')),
    cacheRead:classify(own(details,'cached_tokens'),count(input)),
    cacheWrite:classify(own(details,'cache_write_tokens'),count(input))};
}
function empty(){
  return {requests:0,input:null,output:null,cacheRead:null,cacheWrite:null,
    reported:{input:0,output:0,cacheRead:0,cacheWrite:0}};
}
function add(total,row){
  total.requests++;
  for(const k of fields) if(row[k]!==null){
    const sum=(total[k]??0)+row[k];
    if(!Number.isSafeInteger(sum)) throw Error('Usage total overflow');
    total[k]=sum;
    total.reported[k]++;
  }
  return total;
}
function view(total,incomplete){
  return {...total,reported:{...total.reported},incomplete,
    partial:incomplete||fields.some(k=>total.reported[k]<total.requests)};
}
function fresh(){
  return {total:empty(),legacy:null,dropped:null,recent:[],ids:[],messages:[],messageEvicted:false};
}

// One writer per file. Only numeric counters, timestamps and ID digests persist.
// Retain bounded replay protection even after events age out of the rolling hour.
export class UsageLedger {
  constructor({file,now=Date.now}={}){
    this.file=file;
    this.now=now;
    this.sessions={};
    if(file&&existsSync(file)){
      const data=JSON.parse(readFileSync(file,'utf8'));
      if(data?.version!==1||!data.sessions) throw Error('Invalid usage ledger');
      this.sessions=data.sessions;
    }
  }
  commit(id,next){
    const sessions={...this.sessions,[id]:next};
    if(this.file){
      mkdirSync(dirname(this.file),{recursive:true});
      atomic(this.file,{version:1,sessions});
    }
    this.sessions=sessions;
  }
  markPreexisting(sessionId){
    const id=key(sessionId), s=this.sessions[id]??fresh();
    if(s.legacy===null) this.commit(id,{...s,legacy:this.now()});
  }
  record({sessionId,requestId,usage,messageId}){
    const id=key(sessionId), s=this.sessions[id]??fresh(), digest=key(requestId);
    if(s.ids.includes(digest)) return false;
    const at=this.now(), row={at,...normalize(usage)};
    const recent=s.recent.filter(r=>r.at>at-HOUR);
    recent.push(row);
    let dropped=s.dropped;
    if(recent.length>LIMIT) dropped=Math.max(dropped??-Infinity,recent.shift().at);
    let messages=s.messages??[], messageEvicted=s.messageEvicted??false;
    if(messageId!=null){
      const messageKey=key(messageId);
      const prior=messages.find(m=>m.id===messageKey);
      const total=add(prior?structuredClone(prior.total):empty(),row);
      messages=[...messages.filter(m=>m.id!==messageKey),
        {id:messageKey,total,incomplete:prior?.incomplete??messageEvicted}];
      if(messages.length>MESSAGE_LIMIT){
        messages.shift();
        messageEvicted=true;
      }
    }
    this.commit(id,{...s,total:add(structuredClone(s.total),row),recent,dropped,messages,messageEvicted,
      ids:[...s.ids,digest].slice(-LIMIT)});
    return true;
  }
  snapshot(sessionId,{preexisting=false,messageId,messagePreexisting=preexisting}={}){
    const s=this.sessions[key(sessionId)]??fresh(), now=this.now();
    const inside=t=>t!==null&&t>now-HOUR&&t<=now;
    const hour=s.recent.filter(row=>inside(row.at)).reduce(add,empty());
    const message=messageId==null?null:s.messages?.find(m=>m.id===key(messageId));
    // A missing historical scope is unknown, not zero; explicit new scopes do not
    // inherit the session-wide legacy flag. Evicted scopes are conservatively partial.
    const messageIncomplete=messagePreexisting||(message?.incomplete??
      (messageId!=null&&(s.messageEvicted||s.legacy!==null||!s.messages)));
    return {message:view(message?.total??empty(),Boolean(messageIncomplete)),legacy:preexisting||s.legacy!==null,session:view(s.total,preexisting||s.legacy!==null),
      hour:view(hour,preexisting||inside(s.legacy)||inside(s.dropped))};
  }
}
