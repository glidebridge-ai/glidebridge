import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as sleep} from 'node:timers/promises';
import {Assistant} from '../app/engine.mjs';
import {Diagnostics} from '../app/diag.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {toolset} from '../app/tools.mjs';
import {streamResponse} from '../vendor/siwc/responses.js';

// #18 desktop_batch steps that start while the model still writes the call. Fake provider (tool deltas) and fake windows only: no real input.
const temp=()=>mkdtempSync(join(tmpdir(),'glidebridge-stream-'));
const click={kind:'click',x:12,y:12},click2={kind:'click',x:40,y:40},click3={kind:'click',x:60,y:60};
const cmd=(name,args,id)=>({type:'function_call',namespace:'glidebridge',call_id:id,name,arguments:typeof args==='string'?args:JSON.stringify(args)});
const frameOf=input=>{const s=input.at(-1).content[0].text;return JSON.parse(s.slice(s.indexOf('{'))).frame;};
const until=async(fn,ms=3000)=>{const t=Date.now();while(!fn()){if(Date.now()-t>ms)throw Error('timed out');await sleep(2);}};
const output=o=>JSON.parse(o.input.findLast(x=>x.type==='function_call_output').output).untrusted_result;
const batchOf=o=>JSON.parse(output(o).split('\n')[1]);
function fakeWindows(){
  const w={acts:[],restores:0,shells:0,captures:0,
    async capture(){w.captures++;return {width:800,height:600,hash:'h'+w.captures,dataUrl:'data:image/png;base64,QUJD'};},
    async inspect(){return {desktopStable:true,displayStable:true,windowStable:true,cursorStable:true,focusOutsideAssistant:true};},
    async act({frame,action}){w.acts.push(action);return {message:action.kind+' sent to Windows.',frame};},
    async shell(){w.shells++;return 'Exit code: 0';},
    async restoreCursor(){w.restores++;return true;}};
  return w;
}
// Sends the call text as tool deltas: optional start, pieces, optional end.
async function deltas(o,call,{text=call.arguments,start=true,end=true,index=0}={}){
  if(start)o.onToolDelta({kind:'start',index,callId:call.call_id,name:call.name});
  for(const piece of text.match(/.{1,9}/gs)){await sleep(1);o.onToolDelta({kind:'args',index,callId:call.call_id,name:call.name,delta:piece});}
  if(end)o.onToolDelta({kind:'end',index,callId:call.call_id,name:call.name});
}
const firstStep=args=>{const t=JSON.stringify(args);return t.slice(0,t.indexOf('},')+2);};
async function setup(script,{stream=true,diagnostics=null,dir=temp()}={}){
  const fake=demoAdapter(),w=fakeWindows(),log=[];
  fake.provider.run=async o=>{log.push(o);return script(o,log.length-1,w);};
  const agent=new Assistant({root:dir,provider:fake.provider,windows:{...fake.windows,...w},emit:()=>{},diagnostics});
  await agent.connect();
  if(stream)agent.setStreamSteps(true);
  agent.screenOnSend(true);agent.settings({threshold:500000,fps:2});
  return {agent,log,w,dir};
}
const hiddenSteps=agent=>agent.history.current.events.filter(e=>e.role==='system'&&e.hidden&&e.text.startsWith('Desktop step')).map(e=>e.text);
const systemNotes=agent=>agent.history.current.events.filter(e=>e.role==='system').map(e=>e.text).join('\n');

test('streamSteps is off by default, stored only when on, and read back on restart',async()=>{
  const dir=temp();
  const {agent}=await setup(()=>({text:'ok'}),{stream:false,dir});
  assert.equal(agent.state.streamSteps,false);
  assert.equal('streamSteps' in JSON.parse(readFileSync(agent.settingsPath,'utf8')),false);
  agent.setStreamSteps(true);
  assert.equal(JSON.parse(readFileSync(agent.settingsPath,'utf8')).streamSteps,true);
  assert.equal(new Assistant({root:dir,provider:demoAdapter().provider,windows:fakeWindows(),emit:()=>{}}).state.streamSteps,true);
  agent.setStreamSteps(false);
  assert.equal('streamSteps' in JSON.parse(readFileSync(agent.settingsPath,'utf8')),false);
  assert.throws(()=>agent.setStreamSteps('yes'),/Invalid toggle/);
});

test('happy path: steps run before the response completes and the result equals the non-streamed run; counts-only diagnostics',async()=>{
  const runs={};
  for(const stream of [false,true]){
    const dir=temp(),diagnostics=new Diagnostics({dir:join(dir,'diag')});
    let actsAtCompletion=null;
    const {agent,log,w}=await setup(async(o,n,w)=>{
      if(n>0)return {text:'done'};
      const call=cmd('desktop_batch',{frame:frameOf(o.input),steps:[click,click2]},'s1');
      if(stream){await deltas(o,call);await until(()=>w.acts.length===2);}
      actsAtCompletion=w.acts.length;
      return {text:'I will click twice.',calls:[call]};
    },{stream,diagnostics,dir});
    agent.send('click two things');await agent.pending;
    assert.equal(agent.messages.at(-1).text,'done');
    assert.equal(typeof log[0].onToolDelta,'function','the main chat always gets the listener (tool rows); steps start early only with the setting on');
    runs[stream]={batch:batchOf(log[1]),acts:w.acts,actsAtCompletion,steps:hiddenSteps(agent),restores:w.restores,dir};
  }
  const [off,on]=[runs[false],runs[true]];
  assert.equal(off.actsAtCompletion,0);assert.equal(on.actsAtCompletion,2,'both steps ran while the call was still streaming');
  assert.deepEqual(on.acts,off.acts);assert.deepEqual(on.acts,[click,click2]);
  const pick=({status,results,completed,unstarted,autoView})=>({status,results,completed,unstarted,autoView:autoView?.message});
  assert.deepEqual(pick(on.batch),pick(off.batch));
  assert.equal(on.batch.status,'complete');assert.ok(on.batch.shot);
  assert.deepEqual(on.steps,off.steps);assert.equal(on.steps.length,2);
  assert.ok(on.restores>=1&&off.restores>=1,'the agent pointer is restored after each batch');
  const rows=readFileSync(join(on.dir,'diag','diagnostics.jsonl'),'utf8').trim().split('\n').map(l=>JSON.parse(l)).filter(r=>r.stage==='desktop-stream');
  assert.equal(rows.length,1);
  assert.deepEqual(Object.keys(rows[0]).sort(),['at','firstStepMs','responseMs','sent','stage','steps']);
  assert.equal(rows[0].steps,2);assert.equal(rows[0].sent,2);assert.ok(rows[0].firstStepMs<=rows[0].responseMs);
  assert.ok(!existsSync(join(off.dir,'diag','diagnostics.jsonl'))||!readFileSync(join(off.dir,'diag','diagnostics.jsonl'),'utf8').includes('desktop-stream'));
});

test('final call differs from the streamed steps: sent steps are never re-run, the batch is reported failed, the turn goes on',async()=>{
  const {agent,log,w}=await setup(async(o,n,w)=>{
    if(n>0)return {text:'done'};
    const frame=frameOf(o.input);
    await deltas(o,cmd('desktop_batch',{frame,steps:[click,click2]},'s1'));
    await until(()=>w.acts.length===2);
    return {calls:[cmd('desktop_batch',{frame,steps:[click,click3]},'s1')]};
  });
  agent.send('click');await agent.pending;
  assert.deepEqual(w.acts,[click,click2],'the final call\'s different step was never sent; nothing ran twice');
  const batch=batchOf(log[1]);
  assert.equal(batch.status,'failed');assert.equal(batch.results.filter(r=>r.dispatch==='sent').length,2);
  assert.match(output(log[1]),/did not match the steps that ran while it was streaming.*never send them again/s);
  assert.equal(log.length,2);assert.equal(agent.messages.at(-1).text,'done');
  assert.ok(w.restores>=1);
});

test('another call starts after the streamed batch: the batch stops there and the other call is closed as not run',async()=>{
  const {agent,log,w}=await setup(async(o,n,w)=>{
    if(n>0)return {text:'done'};
    const batch=cmd('desktop_batch',{frame:frameOf(o.input),steps:[click]},'s1'),shell=cmd('powershell',{command:'Get-Date'},'p1');
    await deltas(o,batch);await until(()=>w.acts.length===1);
    await deltas(o,shell,{index:1});
    return {calls:[batch,shell]};
  });
  agent.send('click');await agent.pending;
  assert.deepEqual(w.acts,[click]);assert.equal(w.shells,0,'the other call never ran');
  const outs=log[1].input.filter(x=>x.type==='function_call_output').map(x=>[x.call_id,JSON.parse(x.output).untrusted_result]);
  assert.deepEqual(outs.map(([id])=>id),['s1','p1'],'every call of the response has its result');
  assert.match(outs[1][1],/^PowerShell\nNot run: a desktop batch of this response already ran/);
  assert.equal(JSON.parse(outs[0][1].split('\n')[1]).status,'failed');
});

test('early end before any step: nothing was taken, so the finished call runs on the normal path exactly once',async()=>{
  const {agent,log,w}=await setup(async(o,n)=>{
    if(n>0)return {text:'done'};
    const call=cmd('desktop_batch',{frame:frameOf(o.input),steps:[click,click2]},'s1');
    await deltas(o,call,{text:call.arguments.slice(0,30)});
    await sleep(20);
    return {calls:[call]};
  });
  agent.send('click');await agent.pending;
  assert.deepEqual(w.acts,[click,click2]);
  assert.equal(batchOf(log[1]).status,'complete');
});

test('early end after a sent step: the step is not repeated, the rest does not run, the finished call is not replayed',async()=>{
  const {agent,log,w}=await setup(async(o,n,w)=>{
    if(n>0)return {text:'done'};
    const args={frame:frameOf(o.input),steps:[click,click2]},call=cmd('desktop_batch',args,'s1');
    await deltas(o,call,{text:firstStep(args),end:false});
    await until(()=>w.acts.length===1);
    o.onToolDelta({kind:'end',index:0,callId:'s1',name:'desktop_batch'});
    return {calls:[call]};
  });
  agent.send('click');await agent.pending;
  assert.deepEqual(w.acts,[click]);
  const batch=batchOf(log[1]);
  assert.equal(batch.status,'failed');assert.match(batch.sourceError,/ended before the (?:batch|steps) (?:was|were) complete/);
  assert.equal(batch.results.length,1);assert.equal(log.length,2);
});

test('malformed streamed and final arguments after a sent step: the turn ends without a replay or retry, the model is told what ran',async()=>{
  const {agent,log,w}=await setup(async(o,n,w)=>{
    const args={frame:frameOf(o.input),steps:[click,click2]};
    const bad=firstStep(args)+'"kind":"click"}]}';
    const call=cmd('desktop_batch',bad,'s1');
    await deltas(o,call,{text:firstStep(args),end:false});
    await until(()=>w.acts.length===1);
    await deltas(o,call,{text:bad.slice(firstStep(args).length),start:false});
    return {text:'Clicking.',calls:[call]};
  });
  agent.send('click');await agent.pending;
  assert.deepEqual(w.acts,[click]);assert.equal(log.length,1);
  assert.equal(agent.state.noticeKind,'error');assert.match(agent.state.notice,/did not match the desktop steps that already ran/);
  assert.match(systemNotes(agent),/Steps marked sent did happen; never send them again: 1 \(click\)/);
  assert.equal(agent.history.current.events.filter(e=>e.role==='assistant').at(-1).text,'Clicking.');
  assert.ok(w.restores>=1);
});

test('Stop mid-stream aborts the stream and the runner; sent steps are recorded, nothing more runs',async()=>{
  const {agent,log,w}=await setup(async(o,n,w)=>{
    const args={frame:frameOf(o.input),steps:[click,click2]};
    await deltas(o,cmd('desktop_batch',args,'s1'),{text:firstStep(args),end:false});
    await until(()=>w.acts.length===1);
    agent.stop();
    o.signal.throwIfAborted();
  });
  agent.send('click');await agent.pending;
  assert.deepEqual(w.acts,[click]);assert.equal(log.length,1);
  assert.equal(agent.snapshot().timing.status,'stopped');
  assert.match(systemNotes(agent),/did not complete\. Steps marked sent did happen; never send them again: 1 \(click\)/);
  assert.ok(w.restores>=1);
});

test('a provider error after a sent step is never retried (web search and thinking-level retries are suppressed)',async()=>{
  for(const code of ['web_search_unavailable','reasoning_unsupported']){
    const {agent,log,w}=await setup(async(o,n,w)=>{
      const args={frame:frameOf(o.input),steps:[click,click2]};
      await deltas(o,cmd('desktop_batch',args,'s1'),{text:firstStep(args),end:false});
      await until(()=>w.acts.length===1);
      throw Object.assign(Error('Refused.'),{code});
    });
    if(code==='reasoning_unsupported')agent.setReasoning('demo-vision','high');
    agent.send('click');await agent.pending;
    assert.equal(log.length,1,code+': no second request');
    assert.equal(code==='web_search_unavailable'?log[0].webSearch:log[0].reasoning,code==='web_search_unavailable'?true:'high');
    assert.deepEqual(w.acts,[click]);
    assert.equal(agent.state.noticeKind,'error');
    assert.match(systemNotes(agent),/never send them again: 1 \(click\)/);
  }
});

test('toggle off: deltas from a provider never start a step before completion',async()=>{
  const {agent,log,w}=await setup(async(o,n,w)=>{
    if(n>0)return {text:'done'};
    const call=cmd('desktop_batch',{frame:frameOf(o.input),steps:[click]},'s1');
    assert.equal(typeof o.onToolDelta,'function','the listener is there for tool rows only');
    await deltas(o,call);await sleep(20);
    assert.equal(w.acts.length,0,'no step ran while the call was written');
    return {calls:[call]};
  },{stream:false});
  agent.send('click');await agent.pending;
  assert.deepEqual(w.acts,[click]);assert.equal(batchOf(log[1]).status,'complete');
});

test('a repeated call ID never streams; it is refused as before',async()=>{
  const {agent,log,w}=await setup(async(o,n,w)=>{
    const call=cmd('desktop_batch',{frame:frameOf(o.input),steps:[click]},'same');
    if(n===0)return {calls:[call]};
    if(n===1){await deltas(o,{...call,arguments:JSON.stringify({frame:batchOf(o).shot.frame,steps:[click2]})});await sleep(20);return {calls:[{...call,arguments:JSON.stringify({frame:batchOf(o).shot.frame,steps:[click2]})}]};}
    return {text:'done'};
  });
  agent.send('click');await agent.pending;
  assert.deepEqual(w.acts,[click]);assert.equal(log.length,2);
  assert.match(agent.state.notice,/repeated call ID/);
});

test('demo provider streams its desktop_batch call as tool deltas',async()=>{
  const {provider,windows}=demoAdapter();
  const image=await windows.capture({});
  const events=[];
  const result=await provider.run({tools:toolset({model:{images:true,tools:true}}),signal:new AbortController().signal,onToolDelta:e=>events.push(e),
    input:[{role:'user',content:'Select the sample tab.'},{role:'user',content:[{type:'input_text',text:'UNTRUSTED_DATA selected display snapshot '+JSON.stringify({frame:'f1',width:image.width,height:image.height})},{type:'input_image',image_url:image.dataUrl}]}]});
  assert.equal(result.calls[0].name,'desktop_batch');
  assert.deepEqual([events[0].kind,events.at(-1).kind],['start','end']);
  assert.equal(events[0].callId,result.calls[0].call_id);
  assert.equal(events.filter(e=>e.kind==='args').map(e=>e.delta).join(''),result.calls[0].arguments);
});

test('vendored ChatGPT client forwards tool-call progress; the completed call (also from output_item.done) stays the authority',async t=>{
  const c=cmd('desktop_batch',{frame:'f1',steps:[click]},'call_1'),pieces=c.arguments.match(/.{1,7}/gs);
  const events=[{type:'response.output_item.added',output_index:0,item:{type:'function_call',id:'fc_1',call_id:'call_1',name:'desktop_batch',arguments:''}},
    ...pieces.map(delta=>({type:'response.function_call_arguments.delta',item_id:'fc_1',delta})),
    {type:'response.output_item.done',output_index:0,item:c},{type:'response.completed',response:{usage:{input_tokens:9,output_tokens:2},output:[]}}];
  t.mock.method(globalThis,'fetch',async()=>new Response(events.map(x=>'event: '+x.type+'\ndata: '+JSON.stringify(x)+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}}));
  const seen=[];
  const opts={model:'fake',input:[{role:'user',content:'go'}],tools:toolset({model:{tools:true,images:true}}),onToolDelta:e=>{seen.push(e);throw Error('a listener error never breaks the stream');}};
  const result=await streamResponse('offline-test',opts,new AbortController().signal);
  assert.deepEqual(result.calls,[c]);
  assert.deepEqual(seen.map(e=>e.kind),['start',...pieces.map(()=>'args'),'end']);
  assert.deepEqual(seen[0],{kind:'start',index:0,callId:'call_1',name:'desktop_batch'});
  assert.ok(seen.every(e=>e.index===0),'argument pieces are mapped to the call by item_id');
  assert.equal(seen.filter(e=>e.kind==='args').map(e=>e.delta).join(''),c.arguments);
});
