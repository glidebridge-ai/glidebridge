import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {History,event} from '../app/history.mjs';
import {toInput} from '../app/context.mjs';

const media=(id,text)=>event('media',text,{hidden:true,mediaId:id.repeat(32),imageBytes:10,imageTokens:4096});

test('dropMedia replaces only the oldest images in place; text and order are kept, no summary',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-history-media-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const h=new History(dir);
  h.append(event('user','first'),media('a','old shot'),event('assistant','seen'),media('b','new shot'),event('user','next'));
  const before=toInput(h.current,{loadMedia:id=>'data:image/png;base64,'+id});
  assert.equal(h.dropMedia(['a'.repeat(32)],'Earlier image removed.'),1);
  const after=toInput(h.current,{loadMedia:id=>'data:image/png;base64,'+id});
  assert.equal(h.current.id,'00000001');assert.equal(h.current.previous,null);
  assert.equal(after.length,before.length);
  assert.deepEqual(after[0],before[0]);
  assert.match(after[1].content,/UNTRUSTED_DATA system .*Earlier image removed\. old shot/);
  assert.deepEqual(after.slice(2),before.slice(2));
  assert.deepEqual(h.current.events.filter(e=>e.role==='media').map(e=>e.mediaId),['b'.repeat(32)]);
  assert.equal(new History(dir).current.events.length,5);
  // A retained screen capture may be JPEG; its data URL is sent as stored.
  assert.match(JSON.stringify(toInput(h.current,{loadMedia:id=>'data:image/jpeg;base64,'+id})),/"data:image\/jpeg;base64,b{32}"/);
});
