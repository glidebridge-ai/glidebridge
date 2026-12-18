import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';

// Temporary tool rows (event tool-status, snapshot toolStatus): label and argument length only, main chat only, never saved.
const temp=()=>mkdtempSync(join(tmpdir(),'glidebridge-toolstatus-'));
const cmd=(name,args,id)=>({type:'function_call',namespace:'glidebridge',call_id:id,name,arguments:typeof args==='string'?args:JSON.stringify(args)});
const frameOf=input=>{const s=input.at(-1).content[0].text;return JSON.parse(s.slice(s.indexOf('{'))).frame;};
const until=async(fn,ms=3000)=>{const t=Date.now();while(!fn()){if(Date.now()-t>ms)throw Error('timed out');await sleep(2);}};
const SECRET='Get-ChildItem -Name SecretFolderName';
function fakeWindows(){
  const w={acts:[],shells:0,captures:0,
    async capture(){w.captures++;return {width:800,height:600,hash:'h'+w.captures,dataUrl:'data:image/png;base64,QUJD'};},
    async inspect(){return {desktopStable:true,displayStable:true,windowStable:true,cursorStable:true,focusOutsideAssistant:true};},
    async act({frame,action}){w.acts.push(action);return {message:action.kind+' sent to Windows.',frame};},
    async shell(){w.shells++;await sleep(30);return 'Exit code: 0';},
    async restoreCursor(){return true;}};
  return w;
}
async function setup(script){
  const fake=demoAdapter(),w=fakeWindows(),log=[],events=[];
  fake.provider.run=async o=>{log.push(o);return script(o,log.length-1,w);};
  const agent=new Assistant({root:temp(),provider:fake.provider,windows:{...fake.windows,...w},emit:e=>events.push(e)});
  await agent.connect();
  agent.settings({threshold:500000,fps:2});
  const statuses=()=>events.filter(e=>e.type==='tool-status').map(e=>e.status);
  return {agent,log,w,events,statuses};
}
// Sends the call text as tool deltas in small pieces.
async function write(o,call,{index=0,piece=5,ms=8}={}){
  o.onToolDelta({kind:'start',index,callId:call.call_id,name:call.name});
  for(const p of call.arguments.match(new RegExp('.{1,'+piece+'}','gs'))){await sleep(ms);o.onToolDelta({kind:'args',index,callId:call.call_id,name:call.name,delta:p});}
  o.onToolDelta({kind:'end',index,callId:call.call_id,name:call.name});
}

test('a PowerShell call shows preparing (throttled, length only), then running, then the saved row replaces it',async()=>{
  const call=cmd('powershell',{command:SECRET+' '.repeat(40)+'| Out-String'},'p1');
  const {agent,events,statuses,log}=await setup(async(o,n)=>{
    if(n>0)return {text:'done'};
    await write(o,call);
    return {text:'Listing.',calls:[call]};
  });
  agent.send('list files');await agent.pending;
  assert.equal(agent.messages.at(-1).text,'done');
  assert.equal(log.length,2);
  const all=statuses();
  const writing=all.filter(s=>s?.calls?.[0]?.phase==='writing');
  const pieces=Math.ceil(call.arguments.length/5);
  assert.ok(writing.length>=1&&writing.length<pieces/2,'throttled: '+writing.length+' updates for '+pieces+' pieces');
  assert.deepEqual(Object.keys(writing[0].calls[0]).sort(),['chars','index','label','phase']);
  assert.equal(writing[0].calls[0].label,'PowerShell');
  const chars=writing.map(s=>s.calls[0].chars);
  assert.deepEqual(chars,[...chars].sort((a,b)=>a-b),'the length only grows');
  assert.ok(chars.every(c=>c<=call.arguments.length));
  const cleared=all.indexOf(null),running=all.findIndex(s=>s?.calls?.[0]?.phase==='running');
  assert.ok(cleared>0&&running>cleared,'preparing is cleared when the response completes, then the tool runs');
  assert.deepEqual(all[running].calls[0],{index:0,label:'PowerShell',chars:0,phase:'running'});
  assert.equal(JSON.stringify(events.filter(e=>e.type==='tool-status')).includes('SecretFolderName'),false,'never the argument text');
  assert.equal(agent.snapshot().toolStatus,null);
  assert.equal(events.filter(e=>e.type==='state').at(-1).state.toolStatus,null);
  assert.equal(JSON.stringify(agent.history.current.events).includes('preparing'),false,'nothing is saved');
});

test('parallel calls get one row each; an unknown tool name shows as Tool',async()=>{
  const {agent,statuses}=await setup(async(o,n)=>{
    if(n>0)return {text:'done'};
    o.onToolDelta({kind:'start',index:0,callId:'a',name:'powershell'});
    o.onToolDelta({kind:'start',index:1,callId:'b',name:'no_such_tool'});
    o.onToolDelta({kind:'args',index:1,delta:'{"x":1}'}); // siwc args carry only index and delta
    o.onToolDelta({kind:'start',index:99,callId:'c',name:'powershell'}); // out of range: ignored
    await sleep(300);
    return {text:'nothing to run'};
  });
  agent.send('two things');await agent.pending;
  const both=statuses().filter(s=>s?.calls?.length===2);
  assert.ok(both.length>=1);
  assert.deepEqual(both.at(-1).calls.map(c=>[c.index,c.label,c.chars]),[[0,'PowerShell',0],[1,'Tool',7]]);
  assert.equal(statuses().at(-1),null);
  assert.equal(agent.snapshot().toolStatus,null);
});

test('workers get no listener and send no tool rows',async()=>{
  const seen=[];
  const {agent,statuses}=await setup(async o=>{
    seen.push([o.requestKind,typeof o.onToolDelta]);
    return {text:'worker done'};
  });
  agent.dispatch('worker_create',{model:'demo-vision',task:'do it'},agent.state.workspace);
  await until(()=>agent.pool.size&&agent.activeWorkers()===0);
  assert.deepEqual(seen,[['worker','undefined']]);
  assert.deepEqual(statuses(),[]);
});

test('stop while a call is written clears the row',async()=>{
  let started=false;
  const {agent,statuses}=await setup(async o=>{
    o.onToolDelta({kind:'start',index:0,callId:'p',name:'powershell'});
    o.onToolDelta({kind:'args',index:0,delta:'{"command":'});
    started=true;
    await new Promise((_,reject)=>o.signal.addEventListener('abort',()=>reject(Object.assign(Error('Stopped.'),{code:'aborted'})),{once:true}));
  });
  agent.send('list files');
  await until(()=>started);
  assert.equal(agent.snapshot().toolStatus.calls[0].label,'PowerShell');
  agent.stop();
  await agent.pending;
  assert.equal(statuses().at(-1),null);
  assert.equal(agent.snapshot().toolStatus,null);
});

test('a web-search retry clears the rows of the failed try first',async()=>{
  const {agent,statuses,log}=await setup(async(o,n)=>{
    if(n===0){
      o.onToolDelta({kind:'start',index:0,callId:'p',name:'powershell'});
      throw Object.assign(Error('Web search is not available.'),{code:'web_search_unavailable'});
    }
    return {text:'done'};
  });
  agent.send('look something up');await agent.pending;
  assert.equal(log.length,2);assert.equal(log[0].webSearch,true);
  assert.equal(agent.messages.at(-1).text,'done');
  const all=statuses();
  assert.equal(all[0].calls[0].phase,'writing');assert.equal(all[1],null);
  assert.equal(agent.snapshot().toolStatus,null);
});

test('no running row for a desktop batch',async()=>{
  const {agent,statuses,w}=await setup(async(o,n)=>{
    if(n>0)return {text:'done'};
    const call=cmd('desktop_batch',{frame:frameOf(o.input),steps:[{kind:'click',x:12,y:12}]},'d1');
    await write(o,call,{piece:40,ms:1});
    return {calls:[call]};
  });
  agent.screenOnSend(true);
  agent.send('click');await agent.pending;
  assert.equal(w.acts.length,1);
  assert.ok(statuses().some(s=>s?.calls?.[0]?.label==='Desktop batch'&&s.calls[0].phase==='writing'));
  assert.equal(statuses().some(s=>s?.calls?.[0]?.phase==='running'),false);
});
