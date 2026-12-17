import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {MediaStore,MEDIA_LIMITS} from '../app/media.mjs';
import {managedRoot} from '../app/managed-root.mjs';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=';
const url='data:image/png;base64,'+png;
const testSafe={isEncryptionAvailable:()=>true,encryptString:text=>Buffer.from(text),decryptString:data=>data.toString()};
const call=(name,args,id)=>({type:'function_call',namespace:'glidebridge',name,call_id:id,arguments:JSON.stringify(args)});
const images=input=>input.filter(i=>Array.isArray(i.content)).length;
const temp=t=>{const dir=mkdtempSync(join(managedRoot(tmpdir()),'gb-cache-test-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const local=root=>{const directory=join(root,'media');mkdirSync(directory,{recursive:true});return new MediaStore({directory,chatId:'chat-fixture',safeStorage:testSafe});};
function agent(root,{provider,windows,sessionId='chat-fixture',mediaStore}={}){
  const fake=demoAdapter();
  return new Assistant({root,sessionId,mediaStore,emit:()=>{},provider:{...fake.provider,...provider},windows:{...fake.windows,...windows}});
}

test('23 screenshots in one turn drop only the oldest images in place, without a summary',async t=>{
  const root=temp(t),mediaStore=local(root),requests=[];
  let captures=0;
  // A large-context model (like GPT-6.3 Astra): on the 32k demo model, image tokens alone trigger text compaction first.
  const provider={async models(){return (await demoAdapter().provider.models()).map(m=>({...m,context:1050000}));},
  async run({input,requestKind}){
    assert.notEqual(requestKind,'summary','image limit must not trigger a summary');
    requests.push(input);
    return captures<23?{calls:[call('capture',{},'cap'+captures)]}:{text:'Reviewed all screenshots.'};
  }};
  const windows={async capture(){captures++;return {displayId:'sample-1',width:1,height:1,hash:'h'+captures,dataUrl:url};}};
  const a=agent(root,{provider,windows,mediaStore});await a.connect();
  a.state.fps=1000; // Test only: skip the real capture pacing.
  a.send('Take 23 screenshots of the fixture.');await a.pending;
  assert.equal(captures,23);assert.equal(requests.length,24);
  // Requests 0..22 carry 0..22 images; the 24th would carry 23 and drops to half the limit.
  assert.deepEqual(requests.map(images),[...Array.from({length:23},(_,i)=>i),MEDIA_LIMITS.count/2]);
  // Up to the image limit, every request is an exact prefix of the next one.
  for(let i=1;i<23;i++)assert.equal(JSON.stringify(requests[i].slice(0,requests[i-1].length)),JSON.stringify(requests[i-1]));
  // After the drop, the start of the request (prompt, workspace, user message) is unchanged,
  // and the oldest screenshot position now holds a short text note.
  const firstImage=requests[22].findIndex(i=>Array.isArray(i.content));
  assert.deepEqual(requests[23].slice(0,firstImage),requests[22].slice(0,firstImage));
  assert.match(requests[23][firstImage].content,/^UNTRUSTED_DATA system .*Earlier image removed/);
  // +3 = the last capture call, its result and its new screenshot; the 11 dropped images were replaced, not removed.
  assert.equal(requests[23].length,requests[22].length+3,'no event was removed, only replaced');
  const events=a.history.current.events;
  assert.equal(a.history.current.previous,null,'no summary segment was created');
  assert.equal(events.filter(e=>e.role==='media').length,MEDIA_LIMITS.count/2);
  assert.equal(events.filter(e=>e.role==='system'&&/Earlier image removed/.test(e.text)).length,11);
  // MediaStore keeps files in a per-chat folder named by the SHA-256 of the chat ID.
  const chatDir=join(root,'media',createHash('sha256').update('chat-fixture').digest('hex'));
  assert.equal(readdirSync(chatDir).filter(n=>n.endsWith('.img')).length,MEDIA_LIMITS.count/2);
  assert.match(a.messages.at(-1).text,/Reviewed all screenshots/);
  assert.match(a.state.notice,/Older images were removed/);
});
