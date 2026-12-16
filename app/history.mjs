import {randomUUID} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, existsSync} from 'node:fs';
import {join} from 'node:path';

export function safeText(value) {
  return String(value ?? '')
    .replace(/data:(image|audio|video)\/[^,\s]+,[A-Za-z0-9+/=]+/gi,'[media omitted]')
    .replace(/\b(?:sk-[\w-]{12,}|eyJ[\w-]{8,}\.[\w-]*\.[\w-]+|gh[pousr]_[\w-]{16,})/g,'[redacted]')
    .replace(/(\bbearer\s+)[^\s"']+/gi,'$1[redacted]')
    .replace(/((?:["']?)(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|password|client[_-]?secret)(?:["']?)\s*[:=]\s*["']?)[^"\s',}\]]+/gi,'$1[redacted]');
}
export function atomic(path,data) {
  const tmp = path+'.'+randomUUID()+'.tmp';
  writeFileSync(tmp,JSON.stringify(data),{encoding:'utf8',mode:0o600,flush:true});
  renameSync(tmp,path);
}
const number = id => String(id).padStart(8,'0');
const valid = /^\d{8}$/;
const replayLimit=4096;
const validMediaId=id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id);
const validCallId=id=>typeof id==='string'&&id.length>0&&id.length<=200;
function fresh(n,prior=null){
  return {version:1,id:number(n),previous:prior?.id??null,summary:prior?.seal?.summary??'',events:[],seal:null};
}
export function event(role,text,extra={}) {
  return {...extra,role,id:randomUUID(),at:new Date().toISOString(),text:safeText(text)};
}
export class History {
  constructor(dir) {
    this.dir = dir;
    mkdirSync(dir,{recursive:true});
    const files = readdirSync(dir).filter(x=>/^\d{8}\.json$/.test(x)).sort();
    if (!files.length) this.save(fresh(1));
    else {
      if (files.some((x,i)=>x!==number(i+1)+'.json')) throw Error('A history segment is missing. Restore it before continuing.');
      this.current = this.load(files.at(-1).slice(0,8));
      if (this.current.seal) this.roll(); // A crash between the two atomic commits.
      if (this.current.previous) {
        const last = this.load(this.current.previous);
        if (last.seal?.next !== this.current.id) throw Error('History chain is incomplete. Original files were preserved.');
      }
    }
  }
  load(id) {
    if (typeof id!=='string'||!valid.test(id)) throw Error('An eight-digit segment ID is required.');
    const record=JSON.parse(readFileSync(join(this.dir,id+'.json'),'utf8'));
    if (record.version!==1 || record.id!==id || !Array.isArray(record.events) ||
        record.previous!==(Number(id)===1 ? null : number(Number(id)-1)) ||
        typeof record.summary!=='string' || (record.toolReplay!==undefined&&(!Array.isArray(record.toolReplay)||record.toolReplay.length>replayLimit||record.toolReplay.some(id=>!validCallId(id)))) || (record.seal && (record.seal.next!==number(Number(id)+1) || typeof record.seal.summary!=='string'||(record.seal.keepMedia!==undefined&&(!Array.isArray(record.seal.keepMedia)||record.seal.keepMedia.length>3||!record.seal.keepMedia.every(validMediaId))))) ||
        record.events.some(e=>typeof e?.text!=='string'||typeof e.id!=='string'||typeof e.role!=='string'||(e.role==='media'&&(!validMediaId(e.mediaId)||!Number.isSafeInteger(e.imageBytes)||e.imageBytes<1||e.imageBytes>9*1024*1024||!Number.isSafeInteger(e.imageTokens)||e.imageTokens<1||e.imageTokens>30000))))
      throw Error('Invalid history segment. No files were overwritten.');
    return record;
  }
  save(record) {
    atomic(join(this.dir,record.id+'.json'),record);
    this.current=record;
  }
  append(...events) {
    if(this.current.seal) this.roll();
    this.save({...this.current,events:[...this.current.events,...events]});
  }
  recentToolIds() {
    if(this.current.toolReplay)return [...this.current.toolReplay];
    // Migration only: recover a bounded window from existing segments without
    // automatically reading the entire old chat.
    let record=this.current, remaining=8;
    const seen=new Set();
    while(record&&remaining--&&seen.size<replayLimit){
      for(let i=record.events.length-1;i>=0&&seen.size<replayLimit;i--){
        const e=record.events[i];
        if(e.role==='tool'&&validCallId(e.call?.call_id))seen.add(e.call.call_id);
      }
      record=remaining&&record.previous&&seen.size<replayLimit?this.load(record.previous):null;
    }
    return [...seen].reverse();
  }
  noteToolIds(ids) {
    if(!ids.length)return;
    if(ids.some(id=>!validCallId(id)))throw Error('Invalid action call ID.');
    if(this.current.seal)this.roll();
    this.save({...this.current,toolReplay:[...new Set([...this.recentToolIds(),...ids])].slice(-replayLimit)});
  }
  // Replace retained images in place with a hidden text note. No summary: every
  // other event keeps its position and form, so the request prefix before the
  // first dropped image stays cacheable.
  dropMedia(ids,note) {
    const drop=new Set(ids);
    if(!drop.size)return 0;
    if(this.current.seal)this.roll();
    let count=0;
    const events=this.current.events.map(e=>e.role==='media'&&drop.has(e.mediaId)?(count++,
      {role:'system',id:e.id,at:e.at,hidden:true,text:safeText(note+' '+e.text)}):e);
    if(count)this.save({...this.current,events});
    return count;
  }
  seal(summary,keepCount,{keepMedia=[]}={}) {
    if (this.current.seal) throw Error('History is already sealed.');
    const next=number(Number(this.current.id)+1);
    this.save({...this.current,seal:{next,summary:safeText(summary),keepCount,keepMedia}});
    this.roll();
  }
  roll() {
    const prior=this.current;
    if (existsSync(join(this.dir,prior.seal.next+'.json'))) throw Error('Refusing to overwrite an existing segment.');
    const record=fresh(Number(prior.id)+1,prior);
    if(prior.toolReplay)record.toolReplay=prior.toolReplay;
    const keepMedia=new Set(prior.seal.keepMedia??[]);
    const cutoff=prior.events.length-(prior.seal.keepCount??0);
    record.events=prior.events.filter((e,index)=>e.role==='media'?keepMedia.has(e.mediaId):index>=cutoff);
    this.save(record);
  }
  read(id,offset=0) {
    if(!Number.isSafeInteger(offset)||offset<0) throw Error('Invalid offset.');
    const data=this.load(id);
    const text=data.events.map(e=>e.at+' '+e.role+': '+e.text).join('\n');
    return {id,offset,text:text.slice(offset,offset+8000),next:offset+8000<text.length?offset+8000:null};
  }
  // Never erase prior turns on compaction. Rehydrate a bounded, de-duplicated UI window.
  recent(max=180) {
    let data=this.current;
    const all=new Map();
    while (data && all.size < max) {
      for(const e of data.events.slice().reverse()) if(!all.has(e.id)) all.set(e.id,e);
      data=(data.previous && all.size<max)?this.load(data.previous):null;
    }
    return Array.from(all.values()).slice(0,max).reverse();
  }
}
