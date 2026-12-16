import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,win32} from 'node:path';
import {managedRoot} from '../app/managed-root.mjs';
import {Attachments} from '../app/attachments.mjs';
import {MediaStore} from '../app/media.mjs';

const short=String.raw`c:\Users\RUNNER~1\AppData\Local\Temp`;
const full=String.raw`C:\Users\runneradmin\AppData\Local\Temp`;
const stat=(ino,{link=false,dev=27n}={})=>({
  dev,ino:BigInt(ino),isDirectory:()=>!link,isSymbolicLink:()=>link
});
function fake({result=full,override=new Map()}={}){
  let called=0;
  return {
    get calls(){return called;},
    options:{platform:'win32',
      inspect(directory){
        if(override.has(directory))return override.get(directory);
        return stat(directory.split('\\').filter(Boolean).length+4);
      },
      resolveNative(directory){assert.equal(win32.relative(directory,short),'');called++;return result;}
    }
  };
}

test('managed AppData/temp roots accept a native Windows alias only with matching directory identities',()=>{
  const a=fake();
  assert.equal(managedRoot(short,a.options),full);
  assert.equal(a.calls,1);
  const b=fake({override:new Map([[String.raw`C:\Users\runneradmin`,stat(90,{dev:28n})]])});
  assert.throws(()=>managedRoot(short,b.options),/local app-data or temporary directory/);
});

test('Windows managed roots reject a reparse-point ancestor before following the path',()=>{
  const {options}=fake({override:new Map([[String.raw`c:\Users\RUNNER~1`,stat(13,{link:true})]])});
  let calls=0;
  options.resolveNative=()=>{calls++;return full;};
  assert.throws(()=>managedRoot(short,options),/local app-data or temporary directory/);
  assert.equal(calls,0);
});

test('Windows managed roots reject UNC, DOS device paths and changed volume or depth',()=>{
  for(const path of [
    '\\\\example\\shared\\temp','\\\\?\\C:\\Temp','\\\\.\\C:\\Temp','C:Temp','\\Temp','C:\\Temp:alt',
    'C:\\Users\\..\\Temp'
  ]){
    assert.throws(()=>managedRoot(path,{platform:'win32',inspect(){assert.fail('must not touch unsafe path');}}),
      /local app-data or temporary directory/);
  }
  for(const result of ['\\\\example\\shared\\temp','D:'+full.slice(2),'C:\\Temp']){
    assert.throws(()=>managedRoot(short,fake({result}).options),/local app-data or temporary directory/);
  }
});

test('a native OS temp root is canonical before deriving any app-owned path',t=>{
  const parent=managedRoot(tmpdir());
  const dir=mkdtempSync(join(parent,'glide-root-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  assert.equal(realpathSync.native(dir),dir);
});

test('a canonical OS root does not authorize attachment or retained-image redirection below it',async t=>{
  const parent=managedRoot(tmpdir()),dir=mkdtempSync(join(parent,'glide-root-links-'));
  t.after(()=>rmSync(dir,{force:true,recursive:true}));
  const inside=join(dir,'chat'),outside=join(dir,'separate');
  mkdirSync(inside);mkdirSync(outside);
  const id='12345678-1234-1234-1234-123456781234';
  writeFileSync(join(outside,'sample.md'),'# Outside the chat');
  const kind=process.platform==='win32'?'junction':'dir';
  const attachment=new Attachments({root:inside});
  symlinkSync(outside,join(inside,id),kind);
  await assert.rejects(attachment.preview(id,{kind:'file',name:'sample.md'}),/no longer a local session file/);

  const mediaDir=join(inside,'media');
  symlinkSync(outside,mediaDir,kind);
  const safeStorage={isEncryptionAvailable:()=>true,encryptString:()=>assert.fail('never create a key outside the chat')};
  const store=new MediaStore({directory:mediaDir,chatId:'glide fixture',safeStorage});
  const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=';
  assert.throws(()=>store.put(png),/not a local app directory/);
});
