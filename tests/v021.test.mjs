import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setTimeout as delay} from 'node:timers/promises';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {UsageLedger} from '../app/usage.mjs';
import {Diagnostics} from '../app/diag.mjs';
import {briefTitle} from '../app/sessions.mjs';

const temporary=()=>mkdtemp(join(tmpdir(),'glidebridge-v021-'));
const call=(name,args={})=>({type:'function_call',name,namespace:'glidebridge',call_id:name,arguments:JSON.stringify(args)});
const names=opts=>opts.tools?.[0]?.tools.map(x=>x.name)??[];
const hasImage=input=>input.some(x=>Array.isArray(x.content)&&x.content.some(p=>p.type==='input_image'));
const wait=async fn=>{for(let i=0;i<250;i++){if(fn())return;await delay(4);}throw Error('timed out');};
async function setup(fake,extra={}){
  const root=await temporary(),emitted=[];
  const agent=new Assistant({root,...fake,emit:e=>emitted.push(e),...extra});
  await agent.connect();
  return {agent,emitted,root};
}

test('PowerShell is available in normal chat without Desktop tools on a text-only model, no screenshot',async()=>{
  const fake=demoAdapter();
  let requests=0,captures=0,shell=0;
  fake.windows.capture=async()=>{captures++;};
  fake.windows.shell=async()=>{shell++;return 'Exit code: 0';};
  fake.provider.run=async opts=>{
    assert.ok(names(opts).includes('powershell'));
    assert.ok(!names(opts).includes('capture'));
    assert.ok(!hasImage(opts.input));
    return requests++===0?{calls:[call('powershell',{command:'Get-Date'})]}:{text:'Checked.'};
  };
  const {agent}=await setup(fake);agent.setModel('demo-text');agent.send('Check today’s date on my computer.');await agent.pending;
  assert.equal(captures,0);assert.equal(shell,1);assert.equal(agent.state.notice,'');
});
test('a compatible model has explicit monitor discovery and capture without an initial screenshot',async()=>{
  const fake=demoAdapter(),captures=[];
  let requests=0,list=0;
  const real=fake.windows.capture,displays=fake.windows.listDisplays;
  fake.windows.listDisplays=async()=>{list++;return displays();};
  fake.windows.capture=async options=>{captures.push(options.displayId);return real(options);};
  fake.provider.run=async opts=>{
    assert.ok(names(opts).includes('powershell'));
    assert.ok(names(opts).includes('desktop_displays'));
    if(requests++===0){
      assert.ok(!hasImage(opts.input));return {calls:[call('desktop_displays')]};
    }
    if(requests===2){
      assert.ok(!hasImage(opts.input));return {calls:[call('capture',{displayId:'sample-2'})]};
    }
    assert.ok(hasImage(opts.input));return {text:'Second monitor observed.'};
  };
  const {agent}=await setup(fake);agent.send('Look at the second monitor.');await agent.pending;
  assert.equal(agent.state.sendScreen,false);
  assert.deepEqual(captures,['sample-2']);assert.equal(list,2);
});
test('initial screenshot activates only on submit, and Stop leaves next-message setting unchanged',async()=>{
  const fake=demoAdapter();
  let captures=0;
  const original=fake.windows.capture;
  fake.windows.capture=async o=>{captures++;return original(o);};
  fake.provider.run=async opts=>({text:hasImage(opts.input)?'Screenshot was included.':'Text only.'});
  const {agent}=await setup(fake);
  agent.setModel('demo-text');assert.throws(()=>agent.screenOnSend(true),/capable/);agent.setModel('demo-vision');
  agent.screenOnSend(true);
  await delay(25);assert.equal(captures,0);
  agent.send('Observe the screen.');await agent.pending;
  assert.equal(captures,1);
  agent.stop();assert.equal(agent.state.sendScreen,true);
  agent.screenOnSend(false);assert.equal(agent.state.sendScreen,false);
  agent.send('Now just text.');await agent.pending;
  assert.equal(agent.messages.at(-1).text,'Text only.');assert.equal(captures,1);
});
test('stable developer prefix leads every normal request and first title is persisted before provider failure',async()=>{
  const fake=demoAdapter(),calls=[],titles=[];
  fake.provider.run=async o=>{calls.push(o);if(calls.length===1)throw Object.assign(Error('Provider timeout.'),{code:'timeout',retryable:true,status:504});return {text:'Done.'};};
  const {agent}=await setup(fake,{onFirstMessage:t=>titles.push(briefTitle(t))});
  agent.send('Plan a small test project');assert.deepEqual(titles,['Plan a small test project']);await agent.pending;
  assert.match(agent.state.noticeDetails,/timeout.*504/);
  agent.send('Continue planning.');await agent.pending;
  assert.equal(calls[0].instructions,undefined);
  assert.equal(calls[0].input[0].role,'developer');
  assert.deepEqual(calls[1].input.slice(0,2),calls[0].input.slice(0,2));
  assert.equal(titles.length,1);
});
test('latest message usage excludes a late worker from an earlier message, canonical cache write is explicit',async()=>{
  const fake=demoAdapter(),root=await temporary(),ledger=new UsageLedger({file:join(root,'usage.json')});
  let run=0,waiting=false,finishWorker;
  const gate=new Promise(r=>finishWorker=r);
  fake.provider.run=async ({input})=>{
    const worker=input[0]?.content?.includes('delegated worker');
    if(worker){waiting=true;await gate;return {text:'Worker done',usage:{input_tokens:100,output_tokens:20,input_tokens_details:{cached_tokens:40}}};}
    return {text:'OK',...(run++===0?{calls:[call('worker_create',{model:'demo-text',task:'Check plan.'})]}:{}),
      usage:{input_tokens:12,output_tokens:3,input_tokens_details:{cached_tokens:1,cache_write_tokens:0}}};
  };
  const {agent}=await setup(fake,{usageLedger:ledger,sessionId:'demo-receipt'});
  agent.send('Delegate a plan check.');await agent.pending;
  const first=agent.latestMessageId;
  await wait(()=>waiting);
  agent.send('Summarize it briefly.');await agent.pending;
  const second=agent.latestMessageId;
  finishWorker();await Promise.all([...agent.pool.values()].map(w=>w.pending));
  const both=agent.snapshot().usageStats;
  assert.equal(both.message.input,12);assert.equal(both.message.cacheWrite,0);
  assert.equal(both.session.input,136);assert.equal(both.session.cacheRead,43);
  assert.equal(ledger.snapshot('demo-receipt',{messageId:first}).message.input,124);
  assert.equal(ledger.snapshot('demo-receipt',{messageId:second}).message.requests,1);
});
test('ephemeral audio levels are distinct from words and are never written to the log or chat',async()=>{
  const tmp=await temporary(),diagnostics=new Diagnostics({dir:tmp}),fake=demoAdapter();
  let own;
  fake.voice={record:options=>{own=options;options.onReady(Date.now()+300000);
    return new Promise(r=>options.signal.addEventListener('abort',()=>r({pcm:Buffer.alloc(3200)}),{once:true}));},
    transcribeRecording:async()=>'private dictation text'};
  const {agent,emitted}=await setup(fake,{diagnostics});
  agent.microphone('dictate');await wait(()=>agent.state.voice==='dictate');
  own.onStatus({status:'audio',level:42});
  own.onStatus({status:'speech'});
  assert.equal(agent.state.voiceDetail.status,'recording');assert.equal(agent.state.voiceDetail.level,42);
  assert.ok(emitted.some(e=>e.type==='voice'&&e.detail.level===42&&e.detail.dictation===true));
  await agent.dictationAdd();
  assert.ok(emitted.some(e=>e.type==='dictation'));
  assert.doesNotMatch(await readFile(diagnostics.path,'utf8'),/private|level|audio/);
  assert.equal(agent.messages.length,0);
  agent.stop();
});
test('queued steering does not inherit a later screen opt-in',async()=>{
  const fake=demoAdapter(),captures=[];
  let proceed;
  const gate=new Promise(r=>proceed=r);
  fake.windows.shell=async()=>{await gate;return 'Exit code: 0';};
  fake.windows.capture=async o=>{captures.push(o);return demoAdapter().windows.capture(o);};
  let requests=0,started=false;
  fake.provider.run=async opts=>{
    if(requests++===0){
      assert.ok(!hasImage(opts.input));return {calls:[call('powershell',{command:'Get-Date'})]};
    }
    assert.ok(!hasImage(opts.input));return {text:'No screen.'};
  };
  const shell=fake.windows.shell;
  fake.windows.shell=async o=>{started=true;return shell(o);};
  const {agent}=await setup(fake);
  agent.send('Check date.');await wait(()=>started);
  agent.send('Steer without a screenshot.');
  agent.screenOnSend(true);proceed();await wait(()=>!agent.main);
  assert.equal(requests,2);assert.equal(captures.length,0);assert.equal(agent.state.sendScreen,true);
});
test('turning off include screen cancels an initial screenshot awaiting upload even if enabled again',async()=>{
  const fake=demoAdapter();let proceed,reading=false;
  const gate=new Promise(r=>proceed=r),capture=fake.windows.capture;
  fake.windows.capture=async o=>{reading=true;await gate;return capture(o);};
  fake.provider.run=async opts=>{assert.ok(!hasImage(opts.input));return {text:'No initial pixels uploaded.'};};
  const {agent}=await setup(fake);agent.screenOnSend(true);
  agent.send('Use the initial image when enabled.');await wait(()=>reading);
  agent.screenOnSend(false);agent.screenOnSend(true);proceed();await agent.pending;
  assert.equal(agent.messages.at(-1).text,'No initial pixels uploaded.');
  
});
