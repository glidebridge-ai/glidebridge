import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createHash,randomBytes,createCipheriv,createDecipheriv} from 'node:crypto';
import {MediaStore,MEDIA_LIMITS} from '../app/media.mjs';

const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=';
function setup(t){
  const directory=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'glidebridge-media-'));
  t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
  const k=randomBytes(32);
  const safeStorage={
    isEncryptionAvailable:()=>true,
    encryptString(s){const iv=randomBytes(12),c=createCipheriv('aes-256-gcm',k,iv);const b=Buffer.concat([c.update(s,'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),b]);},
    decryptString(b){const c=createDecipheriv('aes-256-gcm',k,b.subarray(0,12));c.setAuthTag(b.subarray(12,28));return Buffer.concat([c.update(b.subarray(28)),c.final()]).toString();}
  };
  const open=chatId=>new MediaStore({directory,chatId,safeStorage});
  const dir=chat=>path.join(directory,createHash('sha256').update(chat).digest('hex'));
  return {open,dir,directory,safeStorage};
}
test('retains exact PNG on restart, with encrypted image and separate wrapped key',t=>{
  const {open,dir}=setup(t), id=open('one').put(png);
  assert.equal(open('one').get(id),png);
  assert.throws(()=>open('other').get(id),/missing/);
  const raw=fs.readFileSync(path.join(dir('one'),id+'.img'));
  assert.equal(raw.includes(Buffer.from(png.split(',')[1],'base64')),false);
  assert.equal(raw.includes(Buffer.from(png)),false);
  const wrapped=fs.readFileSync(path.join(dir('one'),'key.sealed'));
  assert.equal(wrapped.includes(Buffer.from(':'+Buffer.alloc(32).toString('hex'))),false);
  assert.notDeepEqual(open('two').put(png),id);
  fs.copyFileSync(path.join(dir('one'),id+'.img'),path.join(dir('two'),id+'.img'));
  fs.copyFileSync(path.join(dir('one'),'key.sealed'),path.join(dir('two'),'key.sealed'));
  assert.throws(()=>open('two').get(id),/missing/);
});
test('rejects invalid images, invalid IDs, unavailable encryption and image tampering',t=>{
  const {open,dir,directory}=setup(t), s=open('one');
  for(const invalid of ['data:image/png;base64,ZmFrZQ==',png+'=',png.slice(0,-8),png.slice(0,42)+'Z'+png.slice(43)])
    assert.throws(()=>s.put(invalid));
  assert.throws(()=>s.put('data:image/png;base64,'+'A'.repeat(4*Math.ceil(MEDIA_LIMITS.imageBytes/3)+1)),/9 MiB/);
  const id=s.put(png), dest=path.join(dir('one'),id+'.img');
  const data=fs.readFileSync(dest);data[data.length-1]^=1;fs.writeFileSync(dest,data);
  assert.throws(()=>s.get(id),/missing/);
  assert.throws(()=>s.get('../key.sealed'));
  assert.throws(()=>new MediaStore({directory,chatId:'no',safeStorage:{isEncryptionAvailable:()=>false}}).put(png),/unavailable/);
});
test('count limit fails explicitly; prune expires only unreferenced regular images',t=>{
  const {open,dir,directory}=setup(t), s=open('one');
  const ids=Array.from({length:MEDIA_LIMITS.count},()=>s.put(png));
  assert.throws(()=>s.put(png),/24 retained/);
  const outside=path.join(directory,'do-not-delete');fs.writeFileSync(outside,'keep');
  const hard=path.join(dir('one'),'0'.repeat(32)+'.img');fs.linkSync(outside,hard);
  const symlink=path.join(dir('one'),'1'.repeat(32)+'.img');
  if(process.platform!=='win32')fs.symlinkSync(outside,symlink);
  assert.throws(()=>s.get('0'.repeat(32)));
  assert.equal(s.prune(ids.slice(1)),1);
  assert.throws(()=>s.get(ids[0]),/missing/);
  assert.equal(s.get(ids[1]),png);
  assert.equal(fs.readFileSync(hard,'utf8'),'keep');
  assert.equal(fs.readFileSync(outside,'utf8'),'keep');
  if(process.platform!=='win32')assert.equal(fs.lstatSync(symlink).isSymbolicLink(),true);
  assert.throws(()=>s.prune(['../do-not-delete']));
});
test('total byte cap rejects the next otherwise valid PNG without deleting prior media',async t=>{
  const {crc32}=await import('node:zlib');
  const {open}=setup(t),s=open('byte-cap');
  const base=Buffer.from(png.split(',')[1],'base64');
  const payload=Buffer.alloc(8*1024*1024,0x41);
  const typeAndData=Buffer.concat([Buffer.from('tEXtComment\0'),payload]);
  const length=Buffer.alloc(4),crc=Buffer.alloc(4);
  length.writeUInt32BE(typeAndData.length-4);
  crc.writeUInt32BE(crc32(typeAndData));
  const big='data:image/png;base64,'+Buffer.concat([base.subarray(0,33),length,typeAndData,crc,base.subarray(33)]).toString('base64');
  const ids=Array.from({length:5},()=>s.put(big));
  assert.throws(()=>s.put(big),/48 MiB/);
  assert.equal(s.get(ids[0]),big);
});
