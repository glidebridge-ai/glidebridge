import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,readFileSync,writeFileSync,rmSync,readdirSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {MediaStore} from '../app/media.mjs';
import {Attachments} from '../app/attachments.mjs';
import {SessionStore} from '../app/sessions.mjs';
import {streamResponse} from '../vendor/siwc/responses.js';
import {managedRoot} from '../app/managed-root.mjs';
import {modeNote} from '../app/tools.mjs';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=';
const url='data:image/png;base64,'+png;
const testSafe={isEncryptionAvailable:()=>true,encryptString:text=>Buffer.from(text),decryptString:data=>data.toString()};
const call=(name,args,id)=>({type:'function_call',namespace:'glidebridge',name,call_id:id,arguments:JSON.stringify(args)});
const replies=(...output)=>[{type:'response.completed',response:{output}}];
const response=text=>[{type:'response.output_text.delta',delta:text},...replies()];
const images=body=>body.input.filter(i=>Array.isArray(i.content));
const exactPrefix=(a,b)=>assert.equal(JSON.stringify(b.input.slice(0,a.input.length)),JSON.stringify(a.input));
const eventually=async(check)=>{
  for(let i=0;i<60&&!check();i++)await new Promise(resolve=>setTimeout(resolve,5));
  assert.ok(check());
};
const temp=t=>{const dir=mkdtempSync(join(managedRoot(tmpdir()),'gb024-test-'));t.after(()=>rmSync(dir,{force:true,recursive:true}));return dir;};
const local=(root,chatId='chat-fixture')=>{
  const directory=join(root,'media');mkdirSync(directory,{recursive:true});
  return new MediaStore({directory,chatId,safeStorage:testSafe});
};
function agent(root,{provider,windows,voice,mediaStore=local(root),attachments,sessionId='chat-fixture'}={}){
  const fake=demoAdapter();
  return new Assistant({root,sessionId,mediaStore,voice,attachments,emit:()=>{},provider:{...fake.provider,...provider},windows:{...fake.windows,...windows}});
}
function intercept(t,script){
  const requests=[];
  t.mock.method(globalThis,'fetch',async(got,req)=>{
    assert.equal(new URL(got).origin,'https://api.openai.com');
    const body=JSON.parse(req.body), previous=requests.length;requests.push(body);
    assert.equal(body.store,false);assert.equal(body.stream,true);
    for(const k of ['prompt_cache_retention','prompt_cache_options'])assert.equal(Object.hasOwn(body,k),false);
    const row=script[previous];assert.ok(row,'unexpected request');
    return new Response(row.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}});
  });
  return {requests,provider:{run:o=>streamResponse('offline-only',o,o.signal)}};
}
test('actual outgoing prefix keeps same attached and requested PNGs through follow-up, new user message and restart',async t=>{
  const root=temp(t);
  const mediaStore=local(root);
  const file=join(root,'sample.png'), attachments=new Attachments({root:join(root,'attachments'),memoryImages:true,normalizer:async b=>b});
  const input=Buffer.from(png,'base64');writeFileSync(file,input);
  const {provider,requests}=intercept(t,[replies(call('capture',{},'capture-fixture')),response('Saw two images.'),
    response('First follow-up.'),response('Restart follow-up.')]);
  let captures=0;
  const windows={async capture(){captures++;return {displayId:'sample-1',width:1,height:1,hash:'one',dataUrl:url};}};
  const a=agent(root,{mediaStore,provider,windows,attachments});await a.connect();
  await attachments.add([file]);
  a.send('Review the selected PNG and take one screenshot of the local fixture.');await a.pending;
  a.send('Describe those same images.');await a.pending;
  assert.equal(captures,1);
  assert.deepEqual(requests.map(r=>images(r).length),[1,2,2]);
  const a2=agent(root,{provider,windows,attachments: new Attachments({root:join(root,'attachments'),memoryImages:true})});await a2.connect();
  a2.send('Use only the already shared images.');await a2.pending;
  assert.deepEqual(requests.map(r=>images(r).length),[1,2,2,2]);
  for(let n=1;n<requests.length;n++)exactPrefix(requests[n-1],requests[n]);
  assert.equal(captures,1);
  const history=readFileSync(join(root,'history','00000001.json'),'utf8');
  assert.doesNotMatch(history,/data:image|iVBORw0KGgo/);
  const attachment=a.messages.find(x=>x.attachments)?.attachments[0];
  assert.equal((await a2.previewAttachment(attachment.id)).dataUrl,url);
  const secondChat=local(root,'different-chat');
  const captureEvent=a.history.current.events.find(x=>x.role==='media');
  assert.throws(()=>secondChat.get(captureEvent.mediaId),/missing|decrypted/);
});
test('compaction removes prior image bytes, not originals or newly selected images, with a visible note',async t=>{
  const root=temp(t), mediaStore=local(root);
  const file=join(root,'sample.png');writeFileSync(file,Buffer.from(png,'base64'));
  const attachments=new Attachments({root:join(root,'attachments'),memoryImages:true,normalizer:async b=>b});
  const {provider,requests}=intercept(t,[response('First.'),response('Condensed text only.'),response('Latest picture only.')]);
  const a=agent(root,{mediaStore,provider,attachments});await a.connect();
  await attachments.add([file]);a.send('Describe this older image.');await a.pending;
  const old=a.history.current.events.find(x=>x.role==='media');
  a.settings({threshold:4000,fps:1});await attachments.add([file]);
  a.send('Describe this newly selected image.');await a.pending;
  assert.deepEqual(requests.map(r=>images(r).length),[1,0,1]);
  const fresh=a.history.current.events.find(x=>x.role==='media');
  assert.notEqual(fresh.mediaId,old.mediaId);
  assert.equal(mediaStore.get(fresh.mediaId),url);
  assert.throws(()=>mediaStore.get(old.mediaId),/missing|decrypted/);
  assert.match(a.messages.map(e=>e.text).join('\n'),/retained images and screenshots were removed/);
  assert.equal(readFileSync(file).toString('base64'),png);
});
test('clear current chat deletes its protected images without deleting other chats',async t=>{
  const root=temp(t), store=new SessionStore({root});
  const a=store.activeId, was=local(store.activeRoot,a), first=was.put(url);
  store.create();const b=store.activeId, current=local(store.activeRoot,b), second=current.put(url);
  store.reset();
  assert.equal(was.get(first),url);
  assert.throws(()=>current.get(second),/missing|decrypted/);
});
test('hands-free screenshot is one per activation, never on open, plus origin and no ordinary screen capture',async t=>{
  const root=temp(t), requests=[];let heard,captures=0;
  const voice={async start({onReady,onText,signal}){
    heard=onText;onReady('en');await new Promise(r=>signal.addEventListener('abort',r,{once:true}));
  }};
  const a=agent(root,{voice,provider:{async run(req){requests.push(req);return {text:'Done'};}},
    windows:{async capture(){captures++;return {displayId:'sample-1',width:1,height:1,hash:'one',dataUrl:url};}}});
  await a.connect();
  a.send('Regular typed instruction.');await a.pending;assert.equal(captures,0);
  a.microphone('handsfree',{firstScreenshot:true});
  await eventually(()=>a.state.voice==='handsfree');assert.equal(captures,0);
  heard('Open the safe test window.');await a.pending;assert.equal(captures,1);
  assert.match(requests.at(-1).input.find(x=>typeof x.content==='string'&&x.content.includes('Open the safe')).content,/unreviewed hands-free/);
  const spoken=requests.at(-1).input,at=spoken.findIndex(x=>typeof x.content==='string'&&x.content.includes('Open the safe'));
  assert.deepEqual(spoken[at+1],{role:'developer',content:modeNote(true)});
  assert.equal(requests[0].input.filter(x=>x.role==='developer').length,2,'a typed chat carries no mode note');
  heard('Tell me what was visible.');await a.pending;assert.equal(captures,1);
  assert.equal(images(requests.at(-1)).length,1);
  a.stop();await eventually(()=>a.state.voice==='off');
});
test('Stop before an authorized voice capture completes prevents persistence and dispatch',async t=>{
  const root=temp(t), requests=[];let heard,start,deliver;
  const early=new Promise(r=>{start=r;});
  const a=agent(root,{voice:{async start({onReady,onText,signal}){heard=onText;onReady('en');await new Promise(r=>signal.addEventListener('abort',r,{once:true}));}},
    provider:{async run(options){requests.push(options);return {text:'Should not happen'};}},
    windows:{async capture(){start();return new Promise(resolve=>{deliver=resolve;});}}});
  await a.connect();a.microphone('handsfree',{firstScreenshot:true});
  await eventually(()=>a.state.voice==='handsfree');heard('Look at the harmless fixture.');await early;
  const pending=a.pending;a.stop();deliver({displayId:'sample-1',width:1,height:1,hash:'one',dataUrl:url});await pending;
  assert.equal(requests.length,0);
  assert.equal(a.history.current.events.filter(x=>x.role==='media').length,0);
});
test('authored web citations are allowlisted and cannot be opened outside their active message',async t=>{
  const root=temp(t), requests=[];
  const a=agent(root,{provider:{async run(options){requests.push(options);return {text:'Cited answer',citations:[
    {url:'https://example.com/',title:'Source',start:0,end:5},
    {url:'https://user:pass@example.com/',title:'Should never open',start:0,end:5},
    {url:'file:///secret',title:'Should never open',start:0,end:5}]};}}});
  await a.connect();
  a.send('Search a public topic.');await a.pending;
  assert.equal(requests.at(-1).webSearch,true);
  const result=a.messages.at(-1);
  assert.equal(result.citations.length,1);assert.equal(a.citationURL(result.id,0),'https://example.com/');
  assert.throws(()=>a.citationURL('other-chat',0),/not available/);
  assert.throws(()=>a.citationURL(result.id,1),/not available/);
});
test('reply links open only when https and written in that assistant reply',async t=>{
  const root=temp(t);
  const a=agent(root,{provider:{async run(){return {text:'See [docs](https://example.com/a?b=1) or http://plain.example/.'};}}});
  await a.connect();
  a.send('Where are the docs?');await a.pending;
  const reply=a.messages.at(-1),question=a.messages.find(m=>m.role==='user');
  assert.equal(a.linkURL(reply.id,'https://example.com/a?b=1'),'https://example.com/a?b=1');
  assert.throws(()=>a.linkURL(reply.id,'https://evil.example/'),/not available/);
  assert.throws(()=>a.linkURL(reply.id,'http://plain.example/'),/https/);
  assert.throws(()=>a.linkURL(reply.id,'https://user:pw@example.com/'),/https/);
  assert.throws(()=>a.linkURL(question.id,'https://example.com/a?b=1'),/not available/);
  assert.throws(()=>a.linkURL('other-chat','https://example.com/a?b=1'),/not available/);
});
