import {randomUUID} from 'node:crypto';
import {dirname, join, resolve} from 'node:path';
import {lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync} from 'node:fs';
import {atomic,safeText} from './history.mjs';

const managed=['history','workers','attachments','media','usage.json'];
const stat=p=>lstatSync(p,{throwIfNoEntry:false});
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
// A deleted chat's folder while it is being removed (remove): sessions/.removed-<id>.
const trash=/^\.removed-([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;
function check(ok){if(!ok)throw Error('Invalid chat index or unsafe chat path. Check local chat storage.');}
function directory(p,create=false){
  const parent=dirname(p);
  if(parent!==p)directory(parent,create);
  if(create&&!stat(p))mkdirSync(p,{mode:0o700});
  check(stat(p)?.isDirectory()); // lstat excludes symlinks and Windows junctions
}
function inspect(p,file=false,depth=0){
  const s=stat(p);
  if(!s)return;
  check(depth<32 && (file?s.isFile()&&s.nlink===1:s.isDirectory()));
  if(!file)for(const name of readdirSync(p)){
    const child=join(p,name);
    inspect(child,stat(child)?.isFile(),depth+1);
  }
}
function verify(dir){
  directory(dir);
  for(const name of managed)inspect(join(dir,name),name==='usage.json');
}
function clean(label){
  check(typeof label==='string');
  return Array.from(label.replace(/[\u0000-\u001f\u007f]/g,' ').trim()).slice(0,100).join('')||'New chat';
}
const fresh=(label,titleOrigin)=>({id:randomUUID(),label:clean(label),created:new Date().toISOString(),...(titleOrigin?{titleOrigin}:{})});
// 'mcp': an MCP session with a title from the client; 'mcp-auto': an MCP session named once from its first message (nameMcp).
const origins=new Set(['automatic','manual','mcp','mcp-auto']);
function validate({entries,activeId,pending,removing}){
  check(Array.isArray(entries)&&entries.length>0&&entries.length<=1000);
  const ids=new Set();
  for(const e of entries){
    check(typeof e?.id==='string'&&uuid.test(e.id)&&!ids.has(e.id)&&clean(e.label)===e.label&&
      typeof e.created==='string'&&Number.isFinite(Date.parse(e.created))&&e.created.length<=32&&
      (e.titleOrigin===undefined||origins.has(e.titleOrigin)));
    ids.add(e.id);
  }
  check(ids.has(activeId)&&(!pending||pending==='reset'||pending==='migrate'&&entries.length===1||
    pending==='remove'&&typeof removing==='string'&&ids.has(removing)&&removing!==activeId)&&(removing===undefined||pending==='remove'));
}

// Only rewrite structured attachment references; never follow a path read from a message.
function rebase(dir,from,to){
  if(!stat(dir))return;
  for(const name of readdirSync(dir).filter(n=>/^\d{8}\.json$/.test(n))){
    const path=join(dir,name),segment=JSON.parse(readFileSync(path,'utf8'));
    let changed=false;
    for(const event of segment.events)if(Array.isArray(event.attachments)){
      for(const a of event.attachments){
        if(typeof a?.id!=='string'||!uuid.test(a.id)||typeof a.name!=='string'||
          !a.name||/[\\/:]/.test(a.name)||/^\.{1,2}$/.test(a.name))continue;
        if(a.path===join(from,'attachments',a.id,a.name)){
          a.path=join(to,'attachments',a.id,a.name);
          changed=true;
        }
      }
    }
    if(changed)atomic(path,segment);
  }
}

// Single writer (desktop main process). Journal intent in the atomic index before
// a multi-directory operation. Replaying a move or a confirmed reset is idempotent.
export class SessionStore {
  #state;
  constructor({root}){
    this.root=resolve(root);
    this.dir=join(this.root,'sessions');
    this.index=join(this.dir,'index.json');
    directory(this.dir,true);
    const s=stat(this.index);
    if(s){
      inspect(this.index,true);
      check(s.size<=1024*1024);
      this.#state=JSON.parse(readFileSync(this.index,'utf8'));
      validate(this.#state);
    }else{
      check(!readdirSync(this.dir).some(name=>uuid.test(name)));
      verify(this.root);
      const entry=fresh('New chat');
      this.#save({entries:[entry],activeId:entry.id,pending:'migrate'});
    }
    this.#finish();
    this.#sweep();
  }
  // Left over from a delete that stopped half way: a chat still in the index gets its folder back, any other is deleted.
  #sweep(){
    for(const name of readdirSync(this.dir)){
      const id=trash.exec(name)?.[1],path=join(this.dir,name);
      if(!id||!stat(path)?.isDirectory())continue;
      try{
        if(this.#state.entries.some(e=>e.id===id)){if(!stat(join(this.dir,id)))renameSync(path,join(this.dir,id));}
        else rmSync(path,{recursive:true,force:true});
      }catch{/* tried again at the next start */}
    }
  }
  get activeId(){return this.#state.activeId;}
  get entries(){return this.#state.entries.map(e=>({...e}));}
  get activeRoot(){return join(this.dir,this.activeId);}
  #save(next){
    validate(next);
    directory(this.dir);
    inspect(this.index,true);
    atomic(this.index,next);
    this.#state=next;
  }
  #finish(){
    const target=this.activeRoot,{pending}=this.#state;
    if(pending==='migrate')directory(target,true);
    verify(target);
    if(!pending)return;
    if(pending==='migrate'){
      verify(this.root);
      for(const name of managed){
        const src=join(this.root,name),dest=join(target,name);
        if(stat(src)){check(!stat(dest));renameSync(src,dest);}
      }
      rebase(join(target,'history'),this.root,target);
      const workers=join(target,'workers');
      if(stat(workers))for(const w of readdirSync(workers))
        if(/^w-[a-f0-9]{12}$/.test(w))rebase(join(workers,w,'history'),this.root,target);
    }else if(pending==='remove'){
      // An index from an earlier version: its whole folder goes, then its index entry (replayed after a crash).
      const removing=this.#state.removing,gone=join(this.dir,removing);
      if(stat(gone)){verify(gone);rmSync(gone,{recursive:true,force:true});}
      this.#save({entries:this.entries.filter(e=>e.id!==removing),activeId:this.activeId});
      return;
    }else{
      for(const name of managed)rmSync(join(target,name),{recursive:true,force:true});
    }
    this.#save({entries:this.entries,activeId:this.activeId});
  }
  #lookup(id){
    check(!this.#state.pending&&this.entries.some(e=>e.id===id));
    const target=join(this.dir,id);
    verify(target);
    return target;
  }
  // activate:false (MCP sessions) keeps the open chat; the new folder is returned either way.
  create(label='New chat',{activate=true,titleOrigin}={}){
    check(!this.#state.pending&&(titleOrigin===undefined||titleOrigin==='mcp'||titleOrigin==='mcp-auto'));
    if(this.entries.length>=1000)throw Error('Chat limit reached (1,000).');
    const entry=fresh(label,titleOrigin);
    directory(this.dir);
    mkdirSync(join(this.dir,entry.id),{mode:0o700});
    this.#save({entries:[entry,...this.entries],activeId:activate?entry.id:this.activeId});
    return join(this.dir,entry.id);
  }
  // Deletes a chat that is not open (MCP delete_session). First one rename of its folder to sessions/.removed-<id>
  // (nothing is deleted when that fails), then the index without the entry, then the folder, best effort.
  // A crash in between is repaired at the next start (#sweep): the folder comes back, or it goes.
  remove(id){
    const folder=this.#lookup(id);
    if(id===this.activeId)throw Error('The chat open in Glidebridge cannot be deleted.');
    const gone=join(this.dir,'.removed-'+id);
    try{if(stat(gone))rmSync(gone,{recursive:true,force:true});renameSync(folder,gone);}
    catch{throw Error('The session could not be deleted. Close programs that use its files and try again.');}
    try{this.#save({entries:this.entries.filter(e=>e.id!==id),activeId:this.activeId});}
    catch{
      try{renameSync(gone,folder);}catch{/* #sweep puts it back at the next start */}
      throw Error('The session could not be deleted. The chat list could not be saved.');
    }
    try{rmSync(gone,{recursive:true,force:true});}catch{/* #sweep deletes it at the next start */}
  }
  rootOf(id){return this.#lookup(id);}
  switch(id){
    this.#lookup(id);
    this.#save({...this.#state,activeId:id});
    return this.activeRoot;
  }
  rename(id,label){
    this.#lookup(id);
    this.#save({entries:this.entries.map(e=>e.id===id?{...e,label:clean(label),titleOrigin:'manual'}:e),activeId:this.activeId});
    return this.activeRoot;
  }
  #needsTitle(id){
    return this.#state.entries.some(e=>e.id===id&&e.label==='New chat'&&!e.titleOrigin);
  }
  nameFromFirstMessage(id,text){
    if(!this.#needsTitle(id)||typeof text!=='string'||!text.trim())return false;
    this.#lookup(id);
    let label=briefTitle(text);
    if(label.toLowerCase()==='new chat')label='Untitled conversation';
    this.#save({entries:this.entries.map(e=>e.id===id?{...e,label:clean(label),titleOrigin:'automatic'}:e),activeId:this.activeId});
    return true;
  }
  // An MCP session without a client title is named once from its first message: 'mcp: ' + briefTitle.
  nameMcp(id,text){
    if(!this.#state.entries.some(e=>e.id===id&&e.titleOrigin==='mcp-auto')||typeof text!=='string'||!text.trim())return false;
    this.#lookup(id);
    const title=briefTitle(text);
    this.#save({entries:this.entries.map(e=>e.id===id?{...e,label:clean('mcp: '+(title==='New chat'?'Untitled session':title)),titleOrigin:'mcp'}:e),activeId:this.activeId});
    return true;
  }
  recoverTitle(id=this.activeId){
    if(!this.#needsTitle(id))return false;
    const history=join(this.#lookup(id),'history');
    if(!stat(history))return false;
    for(const name of readdirSync(history).filter(n=>/^\d{8}\.json$/.test(n)).sort()){
      const segment=JSON.parse(readFileSync(join(history,name),'utf8'));
      const initial=segment.events.find(e=>e.role==='user'&&!e.hidden&&typeof e.text==='string'&&e.text.trim());
      if(initial)return this.nameFromFirstMessage(id,initial.text);
    }
    return false;
  }
  reset(){
    this.#lookup(this.activeId);
    this.#save({entries:this.entries.map(e=>e.id===this.activeId?{id:e.id,created:e.created,label:'New chat'}:e),
      activeId:this.activeId,pending:'reset'});
    this.#finish();
    return this.activeRoot;
  }
}

// Never send a prompt to a model just to generate a sidebar label. Conservative
// fallback for pasted credentials, links, paths, code and other sensitive text.
export function briefTitle(firstText){
  if(typeof firstText!=='string')return 'New chat';
  const line=firstText.slice(0,512).trimStart().split(/\r?\n/,1)[0];
  if(!line||safeText(line)!==line||/\[(?:redacted|media omitted)\]/i.test(line)||
     /\b(?:password|passwd|passphrase|secret|token|credentials?|private[ _-]?key|api[ _-]?key|otp|pin|seed[ _-]?phrase|ssh)\b|[\\/@=<>\x60]|\d{5,}|[A-Za-z0-9_-]{24,}|[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\u0000-\u001f\u007f]/iu.test(line))
    return 'New chat';
  let phrase=line.trim().replace(/\s+/g,' ')
    .replace(/^(?:(?:hi|hey|hello|please)\b[,!: ]*)+/i,'')
    .replace(/^(?:can|could|would) you (?:please )?/i,'')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})]+$/gu,'');
  if(!phrase)return 'New chat';
  const points=Array.from(phrase);
  if(points.length>50){
    const clipped=points.slice(0,49).join('');
    const word=clipped.lastIndexOf(' ');
    phrase=(word>=32?clipped.slice(0,word):clipped)+'…';
  }
  return Array.from(phrase.replace(/^\p{L}/u,c=>c.toLocaleUpperCase('en'))).slice(0,50).join('');
}
