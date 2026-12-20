import test from 'node:test';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
import {mkdtempSync,rmSync,readFileSync,existsSync} from 'node:fs';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {Assistant} from '../app/engine.mjs';
import {SessionStore} from '../app/sessions.mjs';
import {SessionHub} from '../app/mcp-sessions.mjs';
import {mcpTools,MCP_TOOLS,ownError} from '../app/mcp-tools.mjs';
import {McpHttp,McpKey,mcpSettings,readMcpSettings,changeMcpSettings,keyHash} from '../app/mcp-server.mjs';
import {demoAdapter,demoSafeStorage} from '../app/demo.mjs';

async function until(check,what){
  for(let i=0;i<2500;i++){if(check())return;await sleep(2);}
  throw Error('Timed out: '+what);
}
const prompt=input=>input.findLast(i=>i.role==='user'&&typeof i.content==='string'&&!i.content.startsWith('UNTRUSTED_DATA'))?.content??'';
// A store, the window's Assistant and the hub, all with the offline demo adapter. A prompt with "slow" waits until stopped.
async function fixture(t,{maxJobs=2,defaultModel=null,questionMs}={}){
  const root=mkdtempSync(join(tmpdir(),'gb-mcp-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const store=new SessionStore({root}),adapter=demoAdapter(),runs=[];
  const provider={...adapter.provider,run:async o=>{
    runs.push(o);
    if(/slow/.test(prompt(o.input)))await new Promise((_,reject)=>o.signal.addEventListener('abort',()=>reject(o.signal.reason),{once:true}));
    return adapter.provider.run(o);
  }};
  const make=(id,persistPrefs)=>new Assistant({root:join(store.dir,id),settingsPath:join(root,'preferences.json'),provider,windows:adapter.windows,emit:()=>{},sessionId:id,persistPrefs});
  const win=make(store.activeId,true);
  await win.connect();
  const settings={maxJobs,defaultModel},built=[];
  let changes=0;
  const hub=new SessionHub({store,window:()=>win,settings:()=>settings,onChange:()=>changes++,questionMs,
    build:id=>{const a=make(id,false);Object.assign(a.state,{connected:win.state.connected,models:win.state.models});built.push(a);return a;},
    sync:a=>{if(a!==win)Object.assign(a.state,{connected:win.state.connected,models:win.state.models,picker:structuredClone(win.state.picker)});}});
  t.after(()=>{hub.stopAll();win.stop({quiet:true});});
  return {root,store,win,hub,settings,built,runs,adapter,get changes(){return changes;}};
}
async function serve(t,f,{key='gb_test-key',beatMs}={}){
  const records=[],logs=[];
  const http=new McpHttp({createServer,host:'127.0.0.1',port:0,keyHash:keyHash(key),log:e=>logs.push(e),
    tools:mcpTools({hub:f.hub,record:e=>records.push(e),version:'1.0.0',beatMs,screenshot:({display,signal})=>f.adapter.windows.capture({displayId:display,signal})})});
  await http.start();
  t.after(()=>http.close());
  const url='http://127.0.0.1:'+http.port+'/mcp';
  const client=new Client({name:'glide-test',version:'1.0.0'});
  await client.connect(new StreamableHTTPClientTransport(new URL(url),{requestInit:{headers:{Authorization:'Bearer '+key}}}));
  t.after(()=>client.close());
  return {http,url,client,records,logs,call:(name,args={},options)=>client.callTool({name,arguments:args},undefined,options)};
}

test('settings: off by default, only known values, our own errors',t=>{
  assert.deepEqual(mcpSettings(null),{enabled:false,host:'127.0.0.1',port:7777,maxJobs:2,defaultModel:null});
  assert.deepEqual(mcpSettings({enabled:'yes',host:'example.com',port:80,maxJobs:9,defaultModel:'a b'}),mcpSettings({}));
  assert.deepEqual(mcpSettings({enabled:true,host:'0.0.0.0',port:8123,maxJobs:4,defaultModel:'demo-text'}),{enabled:true,host:'0.0.0.0',port:8123,maxJobs:4,defaultModel:'demo-text'});
  const dir=mkdtempSync(join(tmpdir(),'gb-mcp-set-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  assert.equal(readMcpSettings(join(dir,'missing.json')).enabled,false);
  const s=mcpSettings({});
  assert.deepEqual(changeMcpSettings(s,{port:9000,maxJobs:1}),{...s,port:9000,maxJobs:1});
  for(const [p,message] of [[{enabled:1},/toggle/],[{host:'::'},/127\.0\.0\.1/],[{port:1023},/port/],[{maxJobs:0},/1 to 4/],[{defaultModel:''},/model/]])
    assert.throws(()=>changeMcpSettings(s,p),message);
  assert.equal(changeMcpSettings({...s,defaultModel:'x'},{defaultModel:null}).defaultModel,null);
});

test('key: created once per press, kept sealed, never plain in the file',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-mcp-key-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const sealed={...demoSafeStorage,encryptString:text=>Buffer.from([...Buffer.from(text)].map(b=>b^0x5a)),decryptString:bytes=>Buffer.from([...bytes].map(b=>b^0x5a)).toString('utf8')};
  const k=new McpKey({file:join(dir,'account','mcp-key.json'),safeStorage:sealed});
  assert.equal(k.hasKey,false);assert.equal(k.read(),null);assert.equal(k.hash(),null);
  const key=k.create();
  assert.match(key,/^gb_[A-Za-z0-9_-]{43}$/);
  assert.equal(k.read(),key);assert.deepEqual(k.hash(),keyHash(key));
  assert.doesNotMatch(readFileSync(k.file,'utf8'),new RegExp(key.slice(3)));
  assert.notEqual(k.create(),key);
  assert.throws(()=>new McpKey({file:join(dir,'x.json'),safeStorage:{isEncryptionAvailable:()=>false}}).create(),/encryption/);
});

test('HTTP: path, Origin, key, method, size and JSON are checked before any tool runs',async t=>{
  const f=await fixture(t);
  const logs=[];let built=0;
  const http=new McpHttp({createServer,host:'127.0.0.1',port:0,keyHash:keyHash('gb_right'),log:e=>logs.push(e),maxBody:2048,
    tools:()=>{built++;return mcpTools({hub:f.hub,screenshot:async()=>null})();}});
  await http.start();t.after(()=>http.close());
  const url='http://127.0.0.1:'+http.port;
  const body=JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}});
  const headers={'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'Bearer gb_right'};
  const send=(path,init={})=>fetch(url+path,{method:'POST',body,...init,headers:{...headers,...init.headers}});
  assert.equal((await send('/other')).status,404);
  assert.equal((await send('/mcp',{headers:{origin:'https://evil.example'}})).status,403);
  assert.equal((await send('/mcp',{headers:{authorization:'Bearer gb_wrong'}})).status,401);
  assert.equal((await send('/mcp',{headers:{authorization:''}})).status,401);
  assert.equal((await fetch(url+'/mcp',{headers})).status,405);
  assert.equal((await send('/mcp',{body:'x'.repeat(4096)})).status,413);
  assert.equal((await send('/mcp',{body:'{'})).status,400);
  assert.equal(built,0,'no McpServer is built for a refused request');
  const ok=await send('/mcp',{headers:{origin:'http://localhost:3000'}});
  assert.equal(ok.status,200);
  assert.ok((await ok.text()).includes('ask'));
  assert.deepEqual(logs.filter(l=>l.phase==='denied').map(l=>l.reason),['path','origin','auth','auth','method','size','json']);
  // A second server on the same port fails with our own text.
  const twice=new McpHttp({createServer,host:'127.0.0.1',port:http.port,keyHash:keyHash('k'),tools:()=>null});
  await assert.rejects(twice.start(),/Port \d+ is in use/);
  await http.close();assert.equal(http.running,false);
});

test('tools: list, create, ask without a session, history, titles; only switched-on models',async t=>{
  const f=await fixture(t);
  const s=await serve(t,f);
  assert.deepEqual((await s.client.listTools()).tools.map(x=>x.name).sort(),[...MCP_TOOLS].sort());
  f.win.setPicker({models:['demo-text']});
  const models=(await s.call('list_models')).structuredContent.models;
  assert.deepEqual(models.map(m=>m.id),['demo-vision']);assert.equal(models[0].default,true);
  const openId=f.store.activeId;
  const created=(await s.call('create_session',{title:'Report'})).structuredContent;
  assert.equal(created.title,'mcp: Report');assert.equal(f.store.activeId,openId,'the open chat stays open');
  assert.equal((await s.call('create_session',{model:'demo-text'})).isError,true,'a switched-off model is refused');
  const r=await s.call('ask',{text:'Please summarize the weekly report'});
  assert.equal(r.isError,undefined);
  const {session_id,status,reply}=r.structuredContent;
  assert.equal(status,'done');assert.match(reply,/offline demo/);
  assert.ok(r.content[0].text.endsWith('\n\nsession_id: '+session_id),'the text names the session for text-only clients');
  assert.ok((await s.call('get_status',{session_id})).content[0].text.endsWith('session_id: '+session_id));
  assert.equal(f.store.entries.find(e=>e.id===session_id).label,'mcp: Summarize the weekly report');
  assert.equal(f.store.activeId,openId);
  const history=(await s.call('get_history',{session_id})).structuredContent.messages;
  assert.deepEqual(history.map(m=>m.role),['user','assistant']);
  const list=(await s.call('list_sessions')).structuredContent.sessions;
  assert.deepEqual(list.map(x=>x.title).sort(),['mcp: Report','mcp: Summarize the weekly report']);
  assert.ok((await s.call('list_sessions',{mcp_only:false})).structuredContent.sessions.length===3);
  assert.equal(f.hub.assistants().length,0,'idle background Assistants are dropped');
  assert.equal(JSON.parse(readFileSync(join(f.root,'preferences.json'),'utf8')).model,'demo-vision','a background chat never writes preferences');
  assert.ok(s.records.some(e=>e.tool==='ask'&&e.result==='done'));
  const bad=await s.call('get_history',{session_id:'00000000-0000-4000-8000-000000000000'});
  assert.equal(bad.isError,true);assert.match(bad.content[0].text,/Unknown session_id/);
});

test('tools: a question returns status question; answer finishes the same job',async t=>{
  const f=await fixture(t);
  const s=await serve(t,f);
  const q=(await s.call('ask',{text:'Ask me a sample question'})).structuredContent;
  assert.equal(q.status,'question');
  assert.deepEqual(q.question.options,['Blue','Green','Orange']);
  assert.equal(f.hub.status(q.session_id).status,'question');
  assert.equal(f.hub.assistants().length,1,'a waiting question keeps its Assistant');
  assert.equal((await s.call('answer',{session_id:q.session_id,options:[1],text:'x'})).isError,true);
  const done=(await s.call('answer',{session_id:q.session_id,options:[1]})).structuredContent;
  assert.equal(done.status,'done');assert.match(done.reply,/simulated answer/);
  assert.equal((await s.call('answer',{session_id:q.session_id,text:'again'})).isError,true);
  await until(()=>f.hub.assistants().length===0,'idle Assistant dropped');
});

test('jobs: async + get_status, the limit, steering, stop and delete rules',async t=>{
  const f=await fixture(t,{maxJobs:1});
  const s=await serve(t,f);
  const started=(await s.call('ask',{text:'slow job one',async:true})).structuredContent;
  assert.equal(started.status,'running');
  const id=started.session_id;
  await until(()=>f.hub.status(id).busy,'job running');
  assert.equal((await s.call('get_status',{session_id:id})).structuredContent.status,'running');
  const refused=await s.call('ask',{text:'another job'});
  assert.equal(refused.isError,true);assert.match(refused.content[0].text,/already running 1 MCP job/);
  assert.deepEqual(f.hub.busyIds(),[id]);
  assert.equal((await s.call('delete_session',{session_id:id})).isError,true,'a busy session cannot be deleted');
  // A new message to the running session steers it (queued like the window).
  // A new message to the running session steers it (like the window): the slow turn ends at a safe point and the new one runs.
  const steer=(await s.call('ask',{text:'then say hello',session_id:id})).structuredContent;
  assert.equal(steer.status,'done');assert.match(steer.reply,/offline demo/);
  assert.ok(f.runs.some(o=>prompt(o.input)==='then say hello'));
  await s.call('ask',{text:'slow job two',session_id:id,async:true});
  await until(()=>f.hub.status(id).busy,'second job running');
  assert.deepEqual((await s.call('stop',{session_id:id})).structuredContent,{stopped:1});
  await until(()=>!f.hub.status(id).busy&&f.hub.jobs()===0,'stopped');
  assert.equal(f.hub.status(id).status,'stopped');
  assert.equal((await s.call('delete_session',{session_id:f.store.activeId})).isError,true,'the open chat cannot be deleted');
  assert.equal((await s.call('delete_session',{session_id:id})).structuredContent.deleted,true);
  assert.ok(!existsSync(join(f.store.dir,id)));assert.ok(!f.store.entries.some(e=>e.id===id));
});

test('stopAll (Stop button, global shortcut) stops every MCP job; a cancelled client call stops its job',async t=>{
  const f=await fixture(t);
  const a=f.hub.ask({text:'slow a'}),b=f.hub.ask({text:'slow b'});
  await until(()=>f.hub.jobs()===2&&f.built.every(x=>x.main),'two jobs');
  assert.equal(f.hub.stopAll(),2);
  assert.deepEqual([(await a).status,(await b).status],['stopped','stopped']);
  const control=new AbortController();
  const c=f.hub.ask({text:'slow c',signal:control.signal});
  await until(()=>f.hub.jobs()===1&&f.built[2]?.main,'job c');
  control.abort();
  assert.equal((await c).status,'stopped');
  await until(()=>f.hub.jobs()===0,'no jobs');
});

test('models: argument, session, MCP default, window model; the open chat keeps the user\'s model',async t=>{
  const f=await fixture(t,{defaultModel:'demo-text'});
  const r=await f.hub.ask({text:'hello there'});
  assert.equal(f.built[0].state.model,'demo-text');
  const s=f.hub.create({model:'demo-vision'});
  assert.equal(JSON.parse(readFileSync(join(f.store.dir,s.session_id,'mcp.json'),'utf8')).model,'demo-vision');
  await f.hub.ask({text:'hi',session_id:s.session_id});
  assert.equal(f.built[1].state.model,'demo-vision');
  await f.hub.ask({text:'hi',session_id:r.session_id,model:'demo-vision'});
  assert.equal(f.built[2].state.model,'demo-vision');
  f.settings.defaultModel='missing-model';
  await assert.rejects(f.hub.ask({text:'hi'}),/MCP default model missing-model is not available/);
  f.settings.defaultModel=null;
  await assert.rejects(f.hub.ask({text:'hi',session_id:f.store.activeId,model:'demo-text'}),/open in Glidebridge/);
  const own=await f.hub.ask({text:'hi',session_id:f.store.activeId});
  assert.equal(own.status,'done');assert.equal(f.win.state.model,'demo-vision');
});

test('adopt and release: one Assistant per chat; the window takes over a running background job',async t=>{
  const f=await fixture(t);
  const job=f.hub.ask({text:'slow adopt'});
  await until(()=>f.built[0]?.main,'running');
  const a=f.built[0];
  assert.equal(f.hub.adopt(a.sessionId),a);
  assert.equal(f.hub.assistants().length,0);
  assert.equal(f.hub.jobs(),1,'the call still counts while adopted');
  a.stop();
  assert.equal((await job).status,'stopped');
  f.hub.release(a);
  assert.equal(f.hub.assistants().length,0,'an idle Assistant is not kept');
});

test('progress notifications and the screenshot tool (no model)',async t=>{
  const f=await fixture(t);
  const s=await serve(t,f);
  const seen=[];
  const r=await s.call('ask',{text:'hello',include_screenshot:true},{onprogress:p=>seen.push(p)});
  assert.equal(r.structuredContent.status,'done');
  assert.ok(seen.length>=1&&seen.every(p=>typeof p.message==='string'));
  assert.equal(r.content.at(-1).type,'image');
  const runs=f.runs.length;
  const shot=await s.call('screenshot',{display:'sample-2'});
  assert.equal(shot.content[0].type,'image');assert.equal(shot.content[0].mimeType,'image/jpeg');
  assert.equal(f.runs.length,runs,'no model call');
});

test('HTTP: a client cancel or timeout stops the job and frees the slot; Bearer in any case; own error text',async t=>{
  const f=await fixture(t,{maxJobs:1});
  const s=await serve(t,f);
  const control=new AbortController();
  const call=s.call('ask',{text:'slow http cancel'},{signal:control.signal});
  await until(()=>f.hub.jobs()===1&&f.built[0]?.main,'job running');
  control.abort();
  await assert.rejects(call);
  await until(()=>f.hub.jobs()===0&&!f.built[0].main,'cancelled job stopped');
  assert.equal(f.hub.status(f.built[0].sessionId).status,'stopped');
  assert.ok(s.logs.some(l=>l.phase==='cancel'),'the cancel POST is seen');
  // A client timeout sends notifications/cancelled too.
  await assert.rejects(s.call('ask',{text:'slow http timeout'},{timeout:300}));
  await until(()=>f.hub.jobs()===0&&f.built[1]&&!f.built[1].main,'timed-out job stopped');
  assert.equal((await s.call('ask',{text:'hello again'})).structuredContent.status,'done','the slot is free');
  const r=await fetch(s.url,{method:'POST',body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),
    headers:{'content-type':'application/json',accept:'application/json, text/event-stream',authorization:'bearer gb_test-key'}});
  assert.equal(r.status,200,'the Bearer scheme is case-insensitive');
  assert.equal(ownError(Error('Choose a port.')),'Choose a port.');
  assert.equal(ownError(Object.assign(Error('EACCES: permission denied, open C:\\Users\\x'),{code:'EACCES',syscall:'open'}),'Saved?'),'Saved?');
  assert.equal(ownError(new TypeError('x is not a function')),'The request failed.');
  const k=new McpKey({file:join(f.root,'k.json'),safeStorage:{...demoSafeStorage,decryptString:()=>{throw Error('DPAPI 0x8009000b');}}});
  k.create();
  assert.throws(()=>k.read(),/^Error: The MCP key could not be read/);
});

test('progress heartbeat: a long quiet step keeps a resetTimeoutOnProgress client waiting',async t=>{
  const f=await fixture(t);
  const s=await serve(t,f,{beatMs:40});
  const seen=[];
  const call=s.call('ask',{text:'slow heartbeat'},{onprogress:p=>seen.push(p),resetTimeoutOnProgress:true,timeout:250});
  await until(()=>seen.length>=10,'heartbeats');
  assert.ok(seen.some(p=>p.message==='Working…'));
  f.hub.stopAll();
  assert.equal((await call).structuredContent.status,'stopped','no client timeout after 10 heartbeats');
});

test('adopt: the window never saves the MCP model; after the job the chat goes back to the window model',async t=>{
  const f=await fixture(t);
  const prefs=()=>JSON.parse(readFileSync(join(f.root,'preferences.json'),'utf8')).model;
  assert.equal(f.win.state.model,'demo-vision');
  const job=f.hub.ask({text:'slow adopt model',model:'demo-text'});
  await until(()=>f.built[0]?.main,'running');
  const a=f.hub.adopt(f.built[0].sessionId);
  a.adoptFrom(f.win);
  assert.equal(a.state.model,'demo-text','the running job keeps its model');
  a.persist();
  assert.equal(prefs(),'demo-vision','preferences.json keeps the window model');
  a.stop();
  assert.equal((await job).status,'stopped');
  await until(()=>!a.main,'turn ended');
  assert.equal(a.state.model,'demo-vision');assert.equal(prefs(),'demo-vision');assert.equal(a.windowModel,null);
});

test('the user\'s own window question: MCP cannot answer, see or stop it; an MCP question in the open chat it can',async t=>{
  const f=await fixture(t);
  const id=f.store.activeId;
  f.win.send('Ask me a sample question');
  await until(()=>f.win.asking?.resolve,'window question');
  await assert.rejects(f.hub.answer({session_id:id,options:[0]}),/asked in the Glidebridge window/);
  const st=f.hub.status(id);
  assert.equal(st.status,'running');assert.equal(st.question,undefined);
  assert.deepEqual(f.hub.stop(id),{stopped:0});
  f.win.answerAsk({id:f.win.asking.id,choices:[0]});
  await until(()=>!f.win.main,'window turn ended');
  const q=await f.hub.ask({text:'Ask me a sample question',session_id:id});
  assert.equal(q.status,'question');
  assert.equal(f.hub.status(id).status,'question');
  assert.equal((await f.hub.answer({session_id:id,options:[2]})).status,'done');
});

test('MCP ask never takes the draft attachments; a failed ask leaves no empty session',async t=>{
  const f=await fixture(t);
  let prepared=0;
  f.win.attachments={chips:[{id:'x'}],prepare(){prepared++;return {files:[],asContext:[],commit(){}};}};
  assert.equal((await f.hub.ask({text:'hello',session_id:f.store.activeId})).status,'done');
  assert.equal(prepared,0,'the draft stays with the user');
  f.win.send('hello from the window');
  assert.equal(prepared,1);
  await until(()=>!f.win.main,'window turn ended');
  const count=f.store.entries.length;
  await assert.rejects(f.hub.ask({text:'hi',model:'missing-model'}),/not available/);
  f.settings.defaultModel='missing-model';
  await assert.rejects(f.hub.ask({text:'hi'}),/not available/);
  assert.equal(f.store.entries.length,count,'no empty chat is left');
});

test('a background question without an answer stops after the time limit; stopAll skips the chat Stop already stopped',async t=>{
  const f=await fixture(t,{questionMs:80});
  const q=await f.hub.ask({text:'Ask me a sample question'});
  assert.equal(q.status,'question');
  await until(()=>f.hub.jobs()===0&&f.hub.assistants().length===0,'question timed out');
  const st=f.hub.status(q.session_id);
  assert.equal(st.status,'stopped');assert.match(st.last_reply,/No answer came in 1 minutes/);
  // sync: a background Assistant gets the window's model switches before a call.
  f.win.setPicker({models:['demo-text']});
  const r=await f.hub.ask({text:'Ask me a sample question',session_id:q.session_id});
  assert.equal(r.status,'question');
  assert.deepEqual(f.hub.assistants()[0].state.picker.models,['demo-text']);
  // stopAll({skip}): the window chat's MCP job is stopped by main's Stop, not twice.
  const own=f.hub.ask({text:'slow own',session_id:f.store.activeId});
  await until(()=>f.win.main&&f.hub.jobs()===2,'two jobs');
  let stops=0;const stop=f.win.stop.bind(f.win);f.win.stop=o=>{stops++;return stop(o);};
  assert.equal(f.hub.stopAll({skip:f.win}),2);
  assert.equal(stops,0);
  f.win.stop();
  assert.equal((await own).status,'stopped');
  await until(()=>f.hub.jobs()===0,'all stopped');
});
