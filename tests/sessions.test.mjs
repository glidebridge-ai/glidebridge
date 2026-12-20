import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync,readFileSync,readdirSync,writeFileSync,existsSync,rmSync,symlinkSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {SessionStore} from '../app/sessions.mjs';
import {History,event} from '../app/history.mjs';

function setup(t){
  const root=mkdtempSync(join(tmpdir(),'sessions-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  return root;
}
function put(dir,name){
  mkdirSync(dir,{recursive:true});
  const path=join(dir,name);
  writeFileSync(path,'keep');
  return path;
}
function interrupt(s,pending){
  writeFileSync(s.index,JSON.stringify({activeId:s.activeId,entries:s.entries,pending}));
}
test('legacy move and resume: only attachment metadata changes',t=>{
  const root=setup(t),id=randomUUID(),name='note.txt';
  const path=put(join(root,'attachments',id),name);
  const history=new History(join(root,'history'));
  history.append(event('user',path,{attachments:[{id,name,path},{id,name,path:'elsewhere'}]}));
  const s=new SessionStore({root});
  const message=new History(join(s.activeRoot,'history')).current.events[0];
  assert.equal(message.text,path);
  assert.equal(message.attachments[1].path,'elsewhere');
  assert.equal(message.attachments[0].path,join(s.activeRoot,'attachments',id,name));
  assert.equal(readFileSync(message.attachments[0].path,'utf8'),'keep');
  renameSync(join(s.activeRoot,'attachments'),join(root,'attachments'));
  interrupt(s,'migrate');
  const resumed=new SessionStore({root});
  assert.equal(resumed.activeId,s.activeId);
  assert.ok(existsSync(message.attachments[0].path));
});
test('new chat retains previous data; clear and interrupted clear are local',t=>{
  const root=setup(t);
  const retained=[put(root,'preferences.json'),put(join(root,'account'),'token'),put(join(root,'workspace'),'original')];
  const s=new SessionStore({root}),id=s.activeId;
  retained.push(put(join(s.activeRoot,'workers'),'worker'));
  s.rename(id,'Original');
  const next=s.create(),other=s.activeId;
  retained.push(put(join(next,'workspace'),'another'));
  assert.equal(s.switch(id),join(root,'sessions',id));
  assert.equal(new SessionStore({root}).entries[1].label,'Original');
  s.switch(other);
  for(const replay of [false,true]){
    const removed=['workers','history','attachments'].map(d=>put(join(next,d),'fixture'));
    removed.push(put(next,'usage.json'));
    if(replay){interrupt(s,'reset');new SessionStore({root});}
    else assert.equal(s.reset(),next);
    for(const path of removed)assert.ok(!existsSync(path));
    for(const path of retained)assert.equal(readFileSync(path,'utf8'),'keep');
  }
});
test('invalid IDs, malformed index and oversize index fail closed',t=>{
  const root=setup(t),s=new SessionStore({root});
  for(const id of ['../account','..',null,[],randomUUID()])assert.throws(()=>s.switch(id));
  for(const text of [JSON.stringify({entries:[{...s.entries[0],id:'..'}],activeId:'..'}),' '.repeat(1048577)]){
    writeFileSync(s.index,text);
    assert.throws(()=>new SessionStore({root}));
    assert.equal(readFileSync(s.index,'utf8'),text);
  }
});
test('reject linked ancestors and nested redirects before reset',t=>{
  const root=setup(t),s=new SessionStore({root});
  const data=put(join(s.activeRoot,'history'),'segment'),account=join(root,'account'),key=put(account,'key');
  const link=join(root,'link');
  symlinkSync(account,link,'junction');
  assert.throws(()=>new SessionStore({root:join(link,'child')}));
  symlinkSync(account,join(s.activeRoot,'history','redirect'),'junction');
  assert.throws(()=>s.reset());
  assert.ok(existsSync(data)&&existsSync(key));
});
test('interrupted naming recovers the first visible user message across history segments',t=>{
  const root=setup(t),legacy=new History(join(root,'history'));
  legacy.append(event('user','Hidden instructions',{hidden:true}));
  legacy.seal('hidden first segment',0);
  legacy.append(event('user','Could you outline my budget for 2027?'));
  legacy.seal('later segment',1);
  legacy.append(event('user','Newer input must not replace the title'));
  const s=new SessionStore({root});
  assert.equal(s.recoverTitle(),true);
  assert.equal(s.entries[0].label,'Outline my budget for 2027');
  assert.equal(new SessionStore({root}).entries[0].label,'Outline my budget for 2027');
  assert.equal(s.recoverTitle(),false);
  assert.equal(s.nameFromFirstMessage(s.activeId,'Second message'),false);
});
test('private first line gets a persistent no-content title; manual labels survive recovery',t=>{
  const root=setup(t),s=new SessionStore({root}),initial=s.activeId;
  const history=new History(join(s.activeRoot,'history'));
  history.append(event('user','My password is example123'));
  const reopened=new SessionStore({root});
  assert.equal(reopened.recoverTitle(),true);
  assert.equal(reopened.entries[0].label,'Untitled conversation');
  assert.doesNotMatch(readFileSync(s.index,'utf8'),/password|example/i);
  reopened.rename(initial,'New chat');
  assert.equal(new SessionStore({root}).recoverTitle(),false);
  reopened.reset();
  assert.equal(reopened.nameFromFirstMessage(initial,'برنامه‌ریزی سفر'),true);
  assert.equal(reopened.entries[0].label,'برنامه‌ریزی سفر');
  assert.equal(reopened.entries[0].titleOrigin,'automatic');
});
test('accepted typed and voice messages persist a title before the first provider request fails',async t=>{
  const {Assistant}=await import('../app/engine.mjs'),{demoAdapter}=await import('../app/demo.mjs');
  const root=setup(t),s=new SessionStore({root});
  for(const voice of [false,true]){
    if(voice)s.create();
    const id=s.activeId,demo=demoAdapter();
    let titleAtRequest=null;
    demo.provider.run=async()=>{
      titleAtRequest=new SessionStore({root}).entries.find(e=>e.id===id).label;
      throw Error('offline fixture failure');
    };
    const a=new Assistant({root:s.activeRoot,...demo,emit:()=>{},
      onFirstMessage:text=>s.nameFromFirstMessage(id,text)});
    await a.connect();
    assert.deepEqual(a.send(voice?'Summarize my plans':'List Canadian provinces',{voice}),{accepted:true});
    await a.pending;
    assert.equal(titleAtRequest,voice?'Summarize my plans':'List Canadian provinces');
    assert.equal(s.recoverTitle(id),false);
  }
});
test('MCP sessions: created without opening, named once, removed with crash recovery',t=>{
  const root=setup(t),s=new SessionStore({root}),open=s.activeId;
  const auto=s.create('mcp: New session',{activate:false,titleOrigin:'mcp-auto'});
  const named=s.create('mcp: Report',{activate:false,titleOrigin:'mcp'});
  assert.equal(s.activeId,open);assert.ok(existsSync(auto)&&existsSync(named));
  const id=auto.split(/[\\/]/).at(-1),other=named.split(/[\\/]/).at(-1);
  assert.equal(s.rootOf(id),auto);
  assert.throws(()=>s.create('x',{titleOrigin:'other'}));
  assert.equal(s.nameMcp(other,'Summarize the notes'),false,'a client title stays');
  assert.equal(s.nameFromFirstMessage(id,'Summarize the notes'),false,'an MCP session is not named like a window chat');
  assert.equal(s.nameMcp(id,'Hi, could you summarize these notes?'),true);
  assert.equal(s.entries.find(e=>e.id===id).label,'mcp: Summarize these notes');
  assert.equal(s.nameMcp(id,'Something else'),false,'named once');
  assert.throws(()=>s.remove(open),/cannot be deleted/);
  put(join(named,'history'),'20260101.json');
  s.remove(other);
  assert.ok(!existsSync(named));assert.ok(!s.entries.some(e=>e.id===other));
  assert.ok(!readdirSync(s.dir).some(n=>n.startsWith('.removed-')),'no trash folder is left');
  assert.deepEqual(new SessionStore({root}).entries.map(e=>e.id),s.entries.map(e=>e.id));
  // A crash after the rename, before the index was saved: the chat is still listed and gets its folder back.
  renameSync(auto,join(s.dir,'.removed-'+id));
  const back=new SessionStore({root});
  assert.ok(existsSync(auto));assert.ok(back.entries.some(e=>e.id===id));
  // A crash after the index was saved: the trash folder of a chat that is not listed is deleted at the next start.
  const stray=join(s.dir,'.removed-'+other);
  put(join(stray,'history'),'20260101.json');
  new SessionStore({root});
  assert.ok(!existsSync(stray));
  // An index from an earlier version with a removal journal: the next start finishes the removal.
  writeFileSync(s.index,JSON.stringify({activeId:s.activeId,entries:s.entries,pending:'remove',removing:id}));
  const resumed=new SessionStore({root});
  assert.ok(!existsSync(auto));assert.ok(!resumed.entries.some(e=>e.id===id));assert.equal(resumed.activeId,open);
  // A removal journal for the open chat is never accepted.
  writeFileSync(s.index,JSON.stringify({activeId:open,entries:resumed.entries,pending:'remove',removing:open}));
  assert.throws(()=>new SessionStore({root}));
  assert.ok(existsSync(join(s.dir,open)));
});
