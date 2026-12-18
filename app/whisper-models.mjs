// "On this PC" speech models (Phase 3). Whisper base is bundled (native/whisper, pinned in app/voice.mjs).
// Whisper large-v3-turbo is the ONE optional download: opt-in from Preferences, https only, pinned hosts, and it is used only
// after its size and SHA-256 match the pin below. The file goes to <profile>\models\whisper, never into the app or the repo.
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {mkdir,open,readFile,rename,rm,stat,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

export const BASE_ID='whisper';
export const TURBO_ID='whisper:large-v3-turbo';
export const WHISPER_BASE=Object.freeze({id:BASE_ID,label:'Whisper base',file:'ggml-base.bin',size:147951465});
// Size and SHA-256 from the Hugging Face API (lfs.size, lfs.oid), checked again on a full download (docs/MODELS.md).
export const TURBO=Object.freeze({id:TURBO_ID,label:'Whisper large-v3-turbo',file:'ggml-large-v3-turbo-q5_0.bin',size:574041195,
  sha256:'394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2',
  url:'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin'});
// huggingface.co answers with a redirect to its file CDN. Only these hosts are followed (https, port 443, no user name).
export const MODEL_HOSTS=Object.freeze(['huggingface.co','us.aws.cdn.hf.co','eu.aws.cdn.hf.co','cas-bridge.xethub.hf.co',
  'cdn-lfs.hf.co','cdn-lfs-us-1.hf.co','cdn-lfs-eu-1.hf.co','cdn-lfs.huggingface.co','cdn-lfs-us-1.huggingface.co','cdn-lfs-eu-1.huggingface.co']);
const MAX_REDIRECTS=5;
const messages={
  host:'The download was sent to an address that is not allowed. Nothing was kept.',
  http:'The model server did not send the file. Try again later.',
  'too-big':'The file was bigger than expected. It was deleted.',
  size:'The file did not have the expected size. It was deleted.',
  hash:'The file did not match the pinned SHA-256. It was deleted.',
  network:'The download stopped. Check the connection and try again.',
  ENOSPC:'There is not enough free disk space.',
  disk:'The file could not be saved in the profile folder.',
  damaged:'The downloaded model was damaged and was deleted. Download it again.'
};
const fail=code=>Object.assign(new Error(messages[code]),{downloadCode:code});
const diskCodes=new Set(['ENOSPC','EACCES','EPERM','EIO']);
export async function sha256File(path,signal){
  const hash=createHash('sha256');
  for await (const chunk of createReadStream(path,{signal}))hash.update(chunk);
  return hash.digest('hex');
}

// One store per profile, shared by every chat. `record` gets content-free diagnostics rows {phase, code}; `emit` gets the public status.
export class ModelStore{
  #job=null;#state={state:'checking'};#checking=null;
  constructor({dir,pin=TURBO,fetch=globalThis.fetch,emit=()=>{},record=()=>{},hosts=MODEL_HOSTS,progressMs=250,now=Date.now}){
    Object.assign(this,{dir,pin,fetch,emit,record,hosts,progressMs,now});
    this.path=join(dir,pin.file);this.part=this.path+'.part';this.stamp=this.path+'.verified.json';
  }
  status(){
    const {size,label,id}=this.pin;
    return {models:[{...WHISPER_BASE,state:'installed',builtIn:true},{id,label,file:this.pin.file,size,...this.#state}]};
  }
  get installed(){return this.#state.state==='installed';}
  #set(state){this.#state=state;this.emit(this.status());}
  // At start: a leftover .part is deleted; a file with a matching stamp (size + mtime from the last full check) is installed, any other file is checked in full once.
  refresh(){
    this.#checking??=(async()=>{
      await rm(this.part,{force:true}).catch(()=>{});
      const path=await this.resolve().catch(()=>null);
      if(!this.#job)this.#set(path?{state:'installed'}:this.#state.state==='error'?this.#state:{state:'missing'});
    })().finally(()=>{this.#checking=null;});
    return this.#checking;
  }
  async #stamped(info){
    try{const s=JSON.parse(await readFile(this.stamp,'utf8'));return s.size===info.size&&s.mtimeMs===info.mtimeMs&&s.sha256===this.pin.sha256;}catch{return false;}
  }
  // The path of the verified model, or null. Never returns an unverified file: a wrong size or hash deletes it (the user downloads it again).
  async resolve(signal){
    if(this.#job)return null;
    let info;
    try{info=await stat(this.path);}catch{if(this.#state.state==='installed')this.#set({state:'missing'});return null;}
    if(info.isFile()&&info.size===this.pin.size&&await this.#stamped(info))return this.path;
    if(info.isFile()&&info.size===this.pin.size&&await sha256File(this.path,signal)===this.pin.sha256){
      await writeFile(this.stamp,JSON.stringify({size:info.size,mtimeMs:info.mtimeMs,sha256:this.pin.sha256}));
      return this.path;
    }
    signal?.throwIfAborted();
    await rm(this.path,{force:true});await rm(this.stamp,{force:true});
    this.record({phase:'failed',code:'damaged'});
    this.#set({state:'error',code:'damaged',message:messages.damaged});
    return null;
  }
  // Starts the download and returns at once; progress and the result come through `emit`.
  download(){
    if(this.#job)throw Error('The model is already downloading.');
    if(this.installed)return this.status();
    const control=new AbortController();this.#job=control;
    this.#set({state:'downloading',received:0});
    this.record({phase:'start'});
    this.done=this.#run(control);
    return this.status();
  }
  cancel(){this.#job?.abort();return this.status();}
  async remove(){
    if(this.#job)throw Error('Cancel the download first.');
    for(const file of [this.path,this.stamp,this.part])await rm(file,{force:true});
    this.record({phase:'deleted'});
    this.#set({state:'missing'});
    return this.status();
  }
  async #get(control){
    let url=this.pin.url;
    for(let hop=0;;hop++){
      const u=new URL(url);
      if(u.protocol!=='https:'||!this.hosts.includes(u.hostname)||u.port&&u.port!=='443'||u.username||u.password)throw fail('host');
      const res=await this.fetch(url,{redirect:'manual',signal:control.signal,headers:{'user-agent':'Glidebridge'}});
      if(res.status<300||res.status>=400)return res;
      const to=res.headers.get('location');
      await res.body?.cancel?.().catch(()=>{});
      if(!to||hop>=MAX_REDIRECTS)throw fail('http');
      url=new URL(to,url).href;
    }
  }
  async #run(control){
    let file=null;
    try{
      await mkdir(this.dir,{recursive:true});
      const res=await this.#get(control);
      if(res.status!==200||!res.body)throw fail('http');
      const length=res.headers.get('content-length');
      if(length!==null&&Number(length)>this.pin.size)throw fail('too-big');
      if(length!==null&&Number(length)!==this.pin.size)throw fail('size');
      const hash=createHash('sha256');let received=0,last=this.now();
      file=await open(this.part,'w');
      for await (const piece of res.body){
        control.signal.throwIfAborted();
        const chunk=Buffer.from(piece);
        received+=chunk.length;
        if(received>this.pin.size)throw fail('too-big');
        hash.update(chunk);await file.write(chunk);
        if(this.now()-last>=this.progressMs){last=this.now();this.#set({state:'downloading',received});}
      }
      control.signal.throwIfAborted();
      await file.close();file=null;
      if(received!==this.pin.size)throw fail('size');
      if(hash.digest('hex')!==this.pin.sha256)throw fail('hash');
      await rename(this.part,this.path);
      const info=await stat(this.path);
      await writeFile(this.stamp,JSON.stringify({size:info.size,mtimeMs:info.mtimeMs,sha256:this.pin.sha256}));
      this.#job=null;
      this.record({phase:'done'});
      this.#set({state:'installed'});
    }catch(err){
      await file?.close().catch(()=>{});
      await rm(this.part,{force:true}).catch(()=>{});
      this.#job=null;
      if(control.signal.aborted){this.record({phase:'cancelled'});this.#set({state:'missing'});return;}
      const code=err?.downloadCode??(diskCodes.has(err?.code)?(err.code==='ENOSPC'?'ENOSPC':'disk'):'network');
      this.record({phase:'failed',code});
      this.#set({state:'error',code,message:messages[code]});
    }
  }
}
