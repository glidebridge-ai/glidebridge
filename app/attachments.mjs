import {randomUUID} from 'node:crypto';
import {lstat,realpath,mkdir,open,writeFile,unlink,rmdir} from 'node:fs/promises';
import {basename,dirname,extname,join,relative,isAbsolute} from 'node:path';

const maxSize=16*1024*1024,maxImages=3,maxFiles=6,maxPixels=30_000_000;
const imageExtensions=new Set(['.png','.jpg','.jpeg','.webp']);
export function safeName(original) {
  const base=basename(original).normalize('NFKC').replace(/[^A-Za-z0-9 _().+-]/g,'_').replace(/^[. ]+|[. ]+$/g,'');
  if(!base)return 'attachment';
  const suffix=extname(base).slice(0,16),stem=base.slice(0,base.length-suffix.length).slice(0,80);
  return (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:[. ]|$)/i.test(stem)?'file-':'')+stem+suffix;
}
export function imageDimensions(b) {
  if(b.length>=24&&b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'))&&b.toString('ascii',12,16)==='IHDR')
    return [b.readUInt32BE(16),b.readUInt32BE(20)];
  if(b.length>=30&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP'){
    const t=b.toString('ascii',12,16);
    if(t==='VP8X')return [b.readUIntLE(24,3)+1,b.readUIntLE(27,3)+1];
    if(t==='VP8 '&&b[23]===0x9d&&b[24]===1&&b[25]===0x2a)return [b.readUInt16LE(26)&0x3fff,b.readUInt16LE(28)&0x3fff];
    if(t==='VP8L'&&b[20]===0x2f){
      const bits=b.readUInt32LE(21);
      return [(bits&0x3fff)+1,((bits>>>14)&0x3fff)+1];
    }
  }
  if(b[0]===0xff&&b[1]===0xd8){
    let i=2;
    const sof=new Set([0xc0,0xc1,0xc2,0xc3,0xc5,0xc6,0xc7,0xc9,0xca,0xcb,0xcd,0xce,0xcf]);
    while(i+8<b.length&&b[i++]===0xff){
      while(b[i]===0xff)i++;
      const marker=b[i++];
      if(marker===0xda||marker===0xd9)return null;
      if(marker===0x01 || (marker>=0xd0&&marker<=0xd7))continue;
      if(i+2>b.length)return null;
      const len=b.readUInt16BE(i);
      if(len<2||i+len>b.length)return null;
      if(sof.has(marker)&&len>=8)return [b.readUInt16BE(i+5),b.readUInt16BE(i+3)];
      i+=len;
    }
  }
  return null;
}
async function readBounded(path,limit=maxSize) {
  const initial=await lstat(path);
  if(!initial.isFile()||initial.size<1||initial.size>limit)throw Error('Choose regular files of 1 byte to 16 MiB.');
  const file=await open(path,'r');
  try{
    const current=await file.stat();
    if(!current.isFile()||current.size!==initial.size||current.ino!==initial.ino||current.dev!==initial.dev)
      throw Error('The selected file changed; pick it again.');
    const buffer=Buffer.alloc(initial.size);
    let count=0;
    while(count<buffer.length){
      const {bytesRead}=await file.read(buffer,count,buffer.length-count,count);
      if(!bytesRead)throw Error('The selected file changed; pick it again.');
      count+=bytesRead;
    }
    if((await file.stat()).mtimeMs!==initial.mtimeMs)throw Error('The selected file changed; pick it again.');
    return buffer;
  }finally{await file.close();}
}
export class Attachments {
  constructor({root,normalizer,protectedDir=null,memoryImages=false}) {this.root=root;this.protectedDir=protectedDir;this.normalizer=normalizer;this.memoryImages=memoryImages;this.pending=[];this.adding=false;}
  get chips(){return this.pending.map(({id,name,bytes,kind})=>({id,name,bytes,kind}));}
  async add(paths) {
    if(this.adding)throw Error('Finish selecting the current files first.');
    if(paths.length+this.pending.length>maxFiles)throw Error('Up to six attachments are allowed per message.');
    this.adding=true;
    const added=[];
    const start=this.pending.length;
    try{
      let numImages=this.pending.filter(a=>a.kind==='image').length;
      for(const input of paths){
        const name=safeName(input),id=randomUUID(),kind=imageExtensions.has(extname(name).toLowerCase())?'image':'file';
        if(this.protectedDir){
          const rel=relative(this.protectedDir,await realpath(input));
          if(!rel||(!rel.startsWith('..')&&!isAbsolute(rel)))throw Error('App account files cannot be attached.');
        }
        const contents=await readBounded(input);
        let png=null;
        if(kind==='image'){
          if(++numImages>maxImages)throw Error('Up to three images are allowed per message.');
          const dims=imageDimensions(contents);
          if(!dims||dims.some(n=>n<1||n>8192)||dims[0]*dims[1]>maxPixels)
            throw Error('This image is damaged or too large to decode safely.');
          png=await this.normalizer(contents);
          if(!Buffer.isBuffer(png)||png.length<1||png.length>9_000_000)
            throw Error('Could not make a bounded image preview.');
        }
        if(kind==='image'&&this.memoryImages){added.push({id,name,bytes:contents.length,path:null,kind,png});continue;}
        const dir=join(this.root,id);
        const path=join(dir,name);
        await mkdir(this.root,{recursive:true});
        await mkdir(dir);
        // Track the destination before writing so failures can clean up a partial write.
        added.push({id,name,bytes:contents.length,path,kind,png});
        await writeFile(path,contents,{flag:'wx',mode:0o600,flush:true});
      }
      if(this.pending.length!==start)throw Error('Attachments changed while importing. Choose the files again.');
      this.pending.push(...added);
    }catch(e){
      for(const item of added)await discard(item).catch(()=>{});
      throw e;
    }finally{this.adding=false;}
  }
  async remove(id) {
    if(this.adding)throw Error('Wait for the current file picker to finish.');
    const item=this.pending.find(i=>i.id===id);
    if(!item)return;
    await discard(item);
    this.pending=this.pending.filter(i=>i!==item);
  }
  async preview(id,known) {
    if(typeof id!=='string'||!/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(id))
      throw Error('Invalid attachment.');
    const item=this.pending.find(f=>f.id===id)??known;
    if(!item||safeName(item.name)!==item.name)throw Error('Attachment is not in this chat.');
    const {name}=item;
    if(item.kind==='image'&&Buffer.isBuffer(item.png))return {kind:'image',name,dataUrl:'data:image/png;base64,'+item.png.toString('base64')};
    const path=join(this.root,id,name);
    // Metadata is not a capability to open arbitrary host files.
    const rp=await realpath(path).catch(err=>{if(item.kind==='image'&&err.code==='ENOENT')throw Error('This retained image is no longer available after the chat was condensed.');throw err;});
    if(relative(path,rp)!==''||(await lstat(dirname(path))).isSymbolicLink())
      throw Error('The attachment is no longer a local session file.');
    const info=await lstat(path);
    if(info.nlink!==1||!info.isFile())throw Error('The attachment is not a regular local session file.');
    if(item.kind==='image'&&imageExtensions.has(extname(name).toLowerCase())){
      const buffer=await readBounded(path);
      const dims=imageDimensions(buffer);
      if(!dims||dims.some(n=>n<1||n>8192)||dims[0]*dims[1]>maxPixels)throw Error('Cannot safely preview this image.');
      const png=await this.normalizer(buffer);
      return {kind:'image',name,dataUrl:'data:image/png;base64,'+png.toString('base64')};
    }
    if(!['.md','.markdown'].includes(extname(name).toLowerCase()))throw Error('Only images and Markdown files have a preview.');
    if(info.size>65536)throw Error('Markdown preview limit: 64 KiB.');
    const contents=await readBounded(path,65536);
    let text;
    try{text=new TextDecoder('utf-8',{fatal:true}).decode(contents);}catch{throw Error('Markdown preview requires UTF-8 text.');}
    if(text.includes('\0'))throw Error('Markdown preview requires text.');
    return {kind:'markdown',name,text};
  }
  prepare(model) {
    if(this.adding)throw Error('Wait for the current attachments to finish importing.');
    if(!model.images&&this.pending.some(i=>i.kind==='image'))throw Error('Choose an image-capable model, or remove the images first.');
    const draft=this.pending;
    return {files:draft,asContext:draft.map(({id,name,kind,path,bytes})=>({id,name,kind,path,bytes})),
      commit:()=>{this.pending=this.pending.filter(i=>!draft.includes(i));}};
  }
}
async function discard(item){
  if(!item.path)return;
  try{await unlink(item.path);}catch(err){if(err.code!=='ENOENT')throw err;}
  await rmdir(dirname(item.path)).catch(e=>{if(e.code!=='ENOENT')throw e;});
}
