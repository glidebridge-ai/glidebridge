import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {streamResponse} from '../vendor/siwc/responses.js';

const call=(name,args,id)=>({type:'function_call',namespace:'glidebridge',name,call_id:id,arguments:JSON.stringify(args)});
async function fixture(t,steps,sends){
  const root=mkdtempSync(join(tmpdir(),'glidebridge-prefix-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {provider,windows}=demoAdapter();
  const requests=[];
  let shellCount=0;
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    assert.equal(new URL(url).origin,'https://api.openai.com');
    const output=steps[requests.length];
    requests.push(JSON.parse(options.body));
    assert.ok(output,'Unexpected synthetic request');
    const events=typeof output==='string'?[{type:'response.output_text.delta',delta:output},
      {type:'response.completed',response:{output:[]}}]:[{type:'response.completed',response:{output:[output]}}];
    return new Response(events.map(e=>'event: '+e.type+'\ndata: '+JSON.stringify(e)+'\n\n').join(''),
      {headers:{'Content-Type':'text/event-stream'}});
  });
  windows.shell=async()=>{shellCount++;return 'report.txt';};
  const agent=new Assistant({root,provider:{...provider,run:o=>streamResponse('synthetic-only',o,o.signal)},windows,emit:()=>{}});
  await agent.connect();
  for(const line of sends){agent.send(line);await agent.pending;}
  return {agent,requests,shellCount};
}
function exactPrefix(earlier,later){
  assert.equal(JSON.stringify(later.input.slice(0,earlier.input.length)),JSON.stringify(earlier.input));
  assert.equal(JSON.stringify(later.tools),JSON.stringify(earlier.tools));
  assert.equal(later.store,false);
  assert.equal(later.stream,true);
  assert.match(later.prompt_cache_key,/^gb-[a-f0-9]{40}$/);
  assert.equal(later.prompt_cache_key,earlier.prompt_cache_key);
  for(const k of ['prompt_cache_retention','prompt_cache_options'])assert.equal(Object.hasOwn(later,k),false);
}
test('actual assembled SIWC body: text-only and closed PowerShell pairs are append-only across adjacent requests',async t=>{
  const {requests,shellCount}=await fixture(t,['Hi.',call('powershell',{command:'Get-ChildItem -Name'},'shell1'),'report.txt','Finished.'],
    ['Hello.','Inspect names in the demo folder.','Thank you.']);
  assert.equal(requests.length,4);assert.equal(shellCount,1);
  for(let i=1;i<requests.length;i++)exactPrefix(requests[i-1],requests[i]);
  assert.equal(requests.at(-1).input.find(i=>i.type==='function_call').call_id,'shell1');
  assert.match(requests.at(-1).input.find(i=>i.type==='function_call_output').output,/untrusted_result/);
});
test('image observation is still one-use: text/tool prefix survives and no historical media are replayed',async t=>{
  const {requests,agent}=await fixture(t,[call('capture',{},'capture1'),'One screenshot received.','No new screenshot.'],
    ['Observe the current demo display.','How was the earlier observation?']);
  assert.equal(requests.length,3);
  exactPrefix(requests[0],requests[1]);
  const i=requests[1].input.findIndex(x=>Array.isArray(x.content));
  assert.ok(i>0);
  assert.deepEqual(requests[2].input.slice(0,i),requests[1].input.slice(0,i));
  assert.ok(!requests[2].input.some(x=>Array.isArray(x.content)));
  assert.doesNotMatch(JSON.stringify(agent.history.current),/data:image|ZmFrZQ/);
});
test('historical action call IDs are not eligible to run again',async t=>{
  const shell=call('powershell',{command:'Get-ChildItem -Name'},'already-completed');
  const {agent,shellCount}=await fixture(t,[shell,'report.txt',shell],
    ['Inspect names in the demo folder.','Follow up.']);
  assert.equal(shellCount,1);
  assert.match(agent.state.notice,/Repeated call ID/i);
});
test('attempt IDs survive compaction and restart even without a tool result',async t=>{
  const {History,event}=await import('../app/history.mjs');
  const workspace=mkdtempSync(join(tmpdir(),'glide-id-recovery-'));
  t.after(()=>rmSync(workspace,{recursive:true,force:true}));
  const directory=join(workspace,'history'), history=new History(directory);
  history.append(event('user','Inspect this local fixture.'));
  history.noteToolIds(['already-attempted-before-crash']);
  history.seal('Only the user request is in the archive.',0);
  const recovered=new History(directory);
  assert.deepEqual(recovered.recentToolIds(),['already-attempted-before-crash']);
  assert.equal(recovered.current.events.length,0);
  const {provider,windows}=demoAdapter();
  let count=0;
  windows.shell=async()=>{count++;return 'never';};
  const agent=new Assistant({root:workspace,provider:{...provider,run:async()=>({calls:[
    call('powershell',{command:'Get-ChildItem -Name'},'already-attempted-before-crash')
  ]})},windows,emit:()=>{}});
  await agent.connect();agent.send('Read-only follow-up.');await agent.pending;
  assert.equal(count,0);
  assert.match(agent.state.notice,/Repeated call ID/i);
});
test('local dictation can add an unsent draft before connecting an account',async t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-offline-voice-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const {provider,windows}=demoAdapter();
  let providerCalls=0;
  const events=[];
  const agent=new Assistant({root,provider:{...provider,run:async()=>{providerCalls++;}},windows,emit:e=>events.push(e),
    voice:{async start({onReady,onText,culture}){assert.equal(culture,'auto');onReady('auto');onText('An unpublished transcript.');}}
  });
  assert.throws(()=>agent.microphone('handsfree'),/Connect/);
  agent.microphone('dictate');
  await new Promise(r=>setImmediate(r));
  assert.equal(providerCalls,0);
  assert.ok(events.some(e=>e.type==='dictation'&&e.text==='An unpublished transcript.'));
  assert.equal(agent.history.current.events.length,0);
});
