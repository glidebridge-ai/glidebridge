import * as fs from 'node:fs';
import path from 'node:path';
import {createHash,randomBytes,randomUUID,createCipheriv,createDecipheriv} from 'node:crypto';
import {crc32,inflateSync} from 'node:zlib';

const MiB=1024*1024;
export const MEDIA_LIMITS=Object.freeze({count:24,totalBytes:48*MiB,imageBytes:9*MiB});
const isId=id=>typeof id==='string'&&/^[a-f0-9]{32}$/.test(id);
const keyFile='key.sealed', overhead=28;
const sig=Buffer.from('89504e470d0a1a0a','hex');
const bad=()=>Error('Retained image is missing, invalid, or could not be decrypted.');
function canonicalDir(p) {
  if(!fs.lstatSync(p).isDirectory()||path.relative(p,fs.realpathSync.native(p))!=='')
    throw Error('The image store is not a local app directory.');
}
function regular(p) {
  const s=fs.lstatSync(p,{bigint:true});
  if(!s.isFile()||s.nlink!==1n||path.relative(p,fs.realpathSync.native(p))!=='')throw bad();
  return s;
}
function read(p,limit) {
  const s=regular(p);
  if(s.size<1n||s.size>BigInt(limit))throw bad();
  const fd=fs.openSync(p,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW??0) | (fs.constants.O_NONBLOCK??0));
  try {
    const now=fs.fstatSync(fd,{bigint:true});
    if(!now.isFile()||now.nlink!==1n||now.dev!==s.dev||now.ino!==s.ino||now.size!==s.size)throw bad();
    const buf=Buffer.alloc(Number(now.size));
    let pos=0;
    while(pos<buf.length) {
      const n=fs.readSync(fd,buf,pos,buf.length-pos,pos);
      if(!n)throw bad();
      pos+=n;
    }
    return buf;
  } finally {fs.closeSync(fd);}
}
function syncDir(dir) {
  if(process.platform==='win32')return; // Windows does not support opening a directory this way.
  const fd=fs.openSync(dir,'r');
  try{fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
}
function atomic(dir,name,buf) {
  const tmp=path.join(dir,'.tmp-'+randomUUID());
  const dest=path.join(dir,name);
  const fd=fs.openSync(tmp,'wx',0o600);
  try {
    try{fs.writeFileSync(fd,buf);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
    try{fs.lstatSync(dest);throw Error('Image store collision.');}catch(e){if(e.code!=='ENOENT')throw e;}
    canonicalDir(dir);
    fs.renameSync(tmp,dest);
    syncDir(dir);
  }finally{
    try{canonicalDir(dir);regular(tmp);fs.unlinkSync(tmp);}catch{}
  }
}
function png(bytes) {
  if(bytes.length<57||bytes.length>MEDIA_LIMITS.imageBytes||!bytes.subarray(0,8).equals(sig))throw bad();
  const compressed=[], runs=[];
  let idat=false,idatDone=false,palette=false,color=-1;
  for(let off=8,count=0;off+12<=bytes.length&&count<10_000;count++) {
    const size=bytes.readUInt32BE(off), next=off+size+12;
    if(next>bytes.length)throw bad();
    const type=bytes.toString('latin1',off+4,off+8);
    if(!/^[a-zA-Z]{4}$/.test(type)||crc32(bytes.subarray(off+4,next-4))!==bytes.readUInt32BE(next-4))throw bad();
    if(count===0) {
      if(type!=='IHDR'||size!==13)throw bad();
      const width=bytes.readUInt32BE(off+8),height=bytes.readUInt32BE(off+12);
      color=bytes[off+17];
      if(width<1||height<1||width>8192||height>8192||width*height>30_000_000||
          !({0:[1,2,4,8,16],2:[8,16],3:[1,2,4,8],4:[8,16],6:[8,16]}[color]??[]).includes(bytes[off+16])||
          bytes[off+18]!==0||bytes[off+19]!==0||bytes[off+20]>1)throw bad();
      const bpp=bytes[off+16]*({0:1,2:3,3:1,4:2,6:4}[color]);
      const passes=bytes[off+20]===0 ? [[0,0,1,1]] :
        [[0,0,8,8],[4,0,8,8],[0,4,4,8],[2,0,4,4],[0,2,2,4],[1,0,2,2],[0,1,1,2]];
      for(const [x,y,dx,dy] of passes){
        if(width<=x||height<=y)continue;
        runs.push([1+Math.ceil(Math.ceil((width-x)/dx)*bpp/8),Math.ceil((height-y)/dy)]);
      }
    }else if(type==='IDAT'){
      if(idatDone||color===3&&!palette)throw bad();
      idat||=size>0;
      compressed.push(bytes.subarray(off+8,next-4));
    }else{
      if(type==='IEND'){
        if(size!==0||!idat||next!==bytes.length)throw bad();
        try{
          const expected=runs.reduce((n,[stride,rows])=>n+stride*rows,0);
          const packed=Buffer.concat(compressed);
          const {buffer,engine}=inflateSync(packed,{maxOutputLength:expected,info:true});
          if(buffer.length!==expected||engine.bytesWritten!==packed.length)throw bad();
          let pos=0;
          for(const [stride,rows] of runs)for(let n=0;n<rows;n++,pos+=stride)if(buffer[pos]>4)throw bad();
        }catch{throw bad();}
        return bytes;
      }
      if(type==='PLTE'){
        if(idat||palette||!size||size%3||size>768||color===0||color===4)throw bad();
        palette=true;
      }else if(/^[A-Z]/.test(type))throw bad();
      if(idat)idatDone=true;
    }
    off=next;
  }
  throw bad();
}
// [width,height] of a JPEG after a full marker walk from SOI to a final EOI, or null.
export function jpegSize(b) {
  if(b.length<4||b[0]!==0xff||b[1]!==0xd8)return null;
  let size=null;
  for(let off=2,count=0;off+2<=b.length&&count<10_000;count++) {
    if(b[off]!==0xff)return null;
    const m=b[off+1];
    if(m===0xff){off++;continue;} // fill byte
    if(m===0xd9)return size&&off+2===b.length?size:null;
    if(m===0x00||m===0x01||m>=0xd0&&m<=0xd8||off+4>b.length)return null;
    const len=b.readUInt16BE(off+2), next=off+2+len;
    if(len<2||next>b.length)return null;
    if(m>=0xc0&&m<=0xcf&&m!==0xc4&&m!==0xc8&&m!==0xcc){
      if(size||len<8)return null;
      size=[b.readUInt16BE(off+7),b.readUInt16BE(off+5)];
    }
    off=next;
    if(m===0xda) {
      if(!size)return null;
      // Entropy-coded data ends at the first marker that is not stuffing (FF00) or a restart (FFD0-FFD7).
      for(;;off+=2) {
        off=b.indexOf(0xff,off);
        if(off<0||off+1>=b.length)return null;
        if(b[off+1]!==0x00&&(b[off+1]<0xd0||b[off+1]>0xd7))break;
      }
    }
  }
  return null;
}
function jpeg(bytes) {
  const size=bytes.length<=MEDIA_LIMITS.imageBytes&&jpegSize(bytes);
  if(!size)throw bad();
  const [width,height]=size;
  if(width<1||height<1||width>8192||height>8192||width*height>30_000_000)throw bad();
  return bytes;
}
// Screen captures are JPEG by default or PNG on request; selected attachments are PNG.
const formats=[['data:image/png;base64,',png],['data:image/jpeg;base64,',jpeg]];
function decode(url) {
  const [prefix,check]=typeof url==='string'&&formats.find(([p])=>url.startsWith(p))||[];
  if(!prefix)throw Error('Retained images must be PNG or JPEG.');
  if(url.length>prefix.length+4*Math.ceil(MEDIA_LIMITS.imageBytes/3))
    throw Error('A retained image can be at most 9 MiB.');
  const raw=url.slice(prefix.length), b=Buffer.from(raw,'base64');
  if(b.length>MEDIA_LIMITS.imageBytes)throw Error('A retained image can be at most 9 MiB.');
  if(b.toString('base64')!==raw)throw bad();
  return check(b);
}

export class MediaStore {
  #base; #dir; #chat; #safe;
  constructor({directory,chatId,safeStorage}) {
    if(typeof chatId!=='string'||!chatId||chatId.length>256||typeof directory!=='string'||!path.isAbsolute(directory))
      throw Error('Invalid image store location.');
    this.#base=path.normalize(directory);
    this.#chat=createHash('sha256').update(chatId).digest('hex');
    this.#dir=path.join(this.#base,this.#chat);
    this.#safe=safeStorage;
  }
  #ensure(create) {
    canonicalDir(this.#base);
    if(create){
      try{fs.mkdirSync(this.#dir,{mode:0o700});syncDir(this.#base);}catch(e){if(e.code!=='EEXIST')throw e;}
    }
    canonicalDir(this.#dir);
  }
  #key(create){
    const s=this.#safe;
    if(!s?.isEncryptionAvailable()||s.getSelectedStorageBackend?.()==='basic_text')
      throw Error('OS-protected image storage is unavailable.');
    let wrapped;
    try{wrapped=read(path.join(this.#dir,keyFile),4096);}
    catch(e){
      if(!create||e.code!=='ENOENT')throw e;
      // A missing key in a populated chat is data loss, not a cue to create a replacement.
      if(fs.readdirSync(this.#dir).some(name=>name.endsWith('.img')))throw bad();
      const k=randomBytes(32);
      wrapped=s.encryptString(this.#chat+':'+k.toString('hex'));
      if(!Buffer.isBuffer(wrapped)||!wrapped.length||wrapped.length>4096)throw bad();
      atomic(this.#dir,keyFile,wrapped);
      return k;
    }
    const value=s.decryptString(wrapped);
    if(typeof value!=='string'||value.length!==129||!value.startsWith(this.#chat+':')||
        !/^[a-f0-9]{64}$/.test(value.slice(65)))throw bad();
    return Buffer.from(value.slice(65),'hex');
  }
  #aad(id){return Buffer.from('glidebridge-media-v1:'+this.#chat+':'+id);}
  put(url) {
    const bytes=decode(url);
    this.#ensure(true);
    let count=0,total=0;
    for(const name of fs.readdirSync(this.#dir)){
      if(!name.endsWith('.img')||!isId(name.slice(0,-4)))continue;
      count++;
      total+=Math.max(0,Number(regular(path.join(this.#dir,name)).size)-overhead);
    }
    if(count>=MEDIA_LIMITS.count)throw Error('This chat has reached its limit of 24 retained images. Start a new chat.');
    if(total+bytes.length>MEDIA_LIMITS.totalBytes)throw Error('This chat has reached its 48 MiB retained-image limit. Start a new chat.');
    const key=this.#key(true);
    try {
      const id=randomBytes(16).toString('hex'), iv=randomBytes(12);
      const cipher=createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(this.#aad(id));
      const enc=Buffer.concat([cipher.update(bytes),cipher.final()]);
      atomic(this.#dir,id+'.img',Buffer.concat([iv,cipher.getAuthTag(),enc]));
      return id;
    }finally{key.fill(0);}
  }
  get(id) {
    if(!isId(id))throw bad();
    let key;
    try {
      this.#ensure(false);
      const data=read(path.join(this.#dir,id+'.img'),MEDIA_LIMITS.imageBytes+overhead);
      if(data.length<=overhead)throw bad();
      key=this.#key(false);
      const cipher=createDecipheriv('aes-256-gcm',key,data.subarray(0,12));
      cipher.setAAD(this.#aad(id));cipher.setAuthTag(data.subarray(12,overhead));
      const b=Buffer.concat([cipher.update(data.subarray(overhead)),cipher.final()]);
      const [prefix,check]=formats[b[0]===0xff?1:0];
      return prefix+check(b).toString('base64');
    }catch{throw bad();}
    finally{key?.fill(0);}
  }
  prune(ids) {
    if(!Array.isArray(ids)||!ids.every(isId))throw bad();
    const keep=new Set(ids);
    try{this.#ensure(false);}catch(e){if(e.code==='ENOENT')return 0;throw e;}
    let count=0;
    for(const name of fs.readdirSync(this.#dir)){
      const id=name.slice(0,-4);
      if(!(/^\.tmp-[a-f0-9-]{36}$/.test(name)||name.endsWith('.img')&&isId(id)&&!keep.has(id)))continue;
      const file=path.join(this.#dir,name);
      canonicalDir(this.#dir);
      try{regular(file);}catch{continue;}
      fs.unlinkSync(file);
      count++;
    }
    if(count)syncDir(this.#dir);
    return count;
  }
}
