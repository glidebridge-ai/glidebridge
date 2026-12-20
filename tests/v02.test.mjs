import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {runBatch,validateBatch} from '../app/batch.mjs';
import {Assistant} from '../app/engine.mjs';
import {Attachments,imageDimensions,safeName} from '../app/attachments.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {managedRoot} from '../app/managed-root.mjs';

const frame={id:'visible-frame',width:800,height:600};
const click={kind:'click',x:12,y:12},type={kind:'type',text:'first field'};
const windows={
  async inspect(){return {windowStable:true,focusOutsideAssistant:true};},
  async act({frame}){return {message:'Delivered.',frame};}
};
function options(steps,override={}) {
  return {args:{frame:frame.id,steps},windows,frame,signal:new AbortController().signal,observe:async()=>({frame:'new'}),...override};
}
const temporary=()=>mkdtemp(join(managedRoot(tmpdir()),'gb-test-v02-'));
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ksAAAAASUVORK5CYII=','base64');
const done=async predicate=>{
  for(let i=0;i<200;i++){if(predicate())return;await delay(5);}
  throw Error('Test timed out.');
};
test('desktop batches dispatch in order, capture the requested crop exactly once and only at the end',async()=>{
  const sequence=[];
  const observation={frame:'new',width:400,height:300};
  const result=await runBatch(options([
    click,{kind:'check',guard:'focusOutsideAssistant'},type,
    {kind:'wait',ms:20},{kind:'screenshot',delayMs:15,region:{x:0,y:0,width:400,height:300}}
  ],{
    windows:{inspect:async()=>{sequence.push('inspect');return {focusOutsideAssistant:true};},act:async({action,frame})=>{
      sequence.push(action.kind);return {frame,message:'sent'};
    }},
    observe:async r=>{sequence.push('capture');assert.deepEqual(r,{x:0,y:0,width:400,height:300});return observation;},
    delay:async n=>{sequence.push(n);}
  }));
  assert.deepEqual(sequence,['click','inspect','type',20,15,'capture']);
  assert.equal(result.status,'complete');assert.equal(result.completed,5);assert.deepEqual(result.shot,observation);
  assert.equal(result.autoView,undefined,'an explicit terminal screenshot replaces the automatic view');
});
test('batch validates unsupported, stale, out-of-frame and nonterminal screenshot before acting',async()=>{
  for(const steps of [[{kind:'raw',text:'x'}],[click,{kind:'screenshot'},type],[click,{kind:'scroll',x:0,y:0,delta:0}],[click,{kind:'click',x:800,y:600}],[{kind:'check',guard:'unknown'}]]) {
    let ran=false;
    await assert.rejects(runBatch(options(steps,{windows:{async act(){ran=true;}}})));
    assert.equal(ran,false);
  }
  assert.throws(()=>validateBatch({frame:'previous',steps:[click]},frame),/Stale/);
});
test('guards and stale anchors stop remaining steps; sent action is recorded',async()=>{
  let count=0;
  const result=await runBatch(options([click,{kind:'check',guard:'cursorStable'},type],{
    windows:{async act({frame}){count++;return {message:'done',frame};},async inspect(){return {};}}
  }));
  assert.equal(count,1);assert.equal(result.status,'failed');assert.equal(result.unstarted,1);
  const unanchored=await runBatch(options([click,type],{windows:{async act(){return {message:'sent; focus changed',frame:null};}}}));
  assert.equal(unanchored.status,'failed');assert.equal(unanchored.completed,1);
  assert.match(unanchored.results[0].message,/focus changed/);
  assert.equal((await runBatch(options([type]))).completed,0);
});
test('wait-until polls typed guards, times out rather than hanging, and does not send optional screenshot on failure',async()=>{
  let attempt=0;
  const ok=await runBatch(options([{kind:'wait_until',guard:'windowStable',timeoutMs:800}],{
    windows:{async inspect(){return {windowStable:++attempt===2};}}
  }));
  assert.equal(ok.status,'complete');
  let shot=0;
  const late=await runBatch(options([{kind:'wait_until',guard:'windowStable',timeoutMs:105},{kind:'screenshot'}],{
    windows:{async inspect(){return {windowStable:false};}},observe:async()=>{shot++;}
  }));
  assert.equal(late.status,'failed');assert.match(late.results[0].message,/timed out/i);assert.equal(shot,0);
});
test('new message can stop a native action at boundary without losing the completed checkpoint',async()=>{
  const tmp=await temporary();
  const fake=demoAdapter();
  let providerCalls=0,acts=0,initial=0,finish;
  const gate=new Promise(r=>{finish=r;});
  const {provider}=fake;
  provider.run=async ({input})=>{
    providerCalls++;
    if(providerCalls===1){
      const observation=input.at(-1).content[0].text;
      const {frame}=JSON.parse(observation.slice(observation.indexOf('{')));
      return {calls:[{type:'function_call',namespace:'glidebridge',name:'desktop_batch',call_id:'original',
        arguments:JSON.stringify({frame,steps:[click,type,{kind:'screenshot'}]})}]};
    }
    assert.ok(input.some(item=>typeof item.content==='string'&&item.content.includes('last checkpoint')));
    assert.ok(input.some(item=>item.role==='user'&&item.content==='Use the second field instead.'));
    return {text:'Steered to the new request.'};
  };
  const agent=new Assistant({root:tmp,provider,windows:{...fake.windows,async capture(args){initial++;return fake.windows.capture(args);},
    async act({frame,signal}){acts++;await gate;assert.equal(signal.aborted,false);return {frame,message:'last checkpoint'};}},emit(){}});
  await agent.connect();agent.screenOnSend(true);agent.send('Start here.');
  await done(()=>acts===1);
  agent.send('Use the second field instead.');assert.equal(agent.snapshot().steering,true);
  finish();
  await done(()=>!agent.main);
  assert.equal(acts,1);assert.equal(providerCalls,2);assert.equal(initial,2);
  assert.match(agent.messages.at(-1).text,/Steered/);
  assert.equal(agent.state.sendScreen,true);
});
test('Stop cancels voice and queued intent; hands-free bypasses draft files and editable dictation never sends',async()=>{
  const fake=demoAdapter();const emitted=[],tmp=await temporary();
  let callback,signal;
  let recording;
  const voice={start:async opts=>{callback=opts.onText;signal=opts.signal;opts.onReady('en-CA');return new Promise(r=>signal.addEventListener('abort',r,{once:true}));},
    record:async opts=>{recording=opts;opts.onReady(Date.now()+300000);await new Promise(r=>opts.signal.addEventListener('abort',r,{once:true}));return {pcm:Buffer.alloc(6400)};},
    transcribeRecording:async()=>'Draft speech even without desktop.'};
  const files={chips:[{id:'draft'}],prepare(){throw Error('Voice must not use draft files');}};
  const agent=new Assistant({root:tmp,provider:fake.provider,windows:fake.windows,voice,attachments:files,emit:e=>emitted.push(e)});
  await agent.connect();
  agent.setModel('demo-text');assert.throws(()=>agent.microphone('handsfree'),/image/);agent.setModel('demo-vision');
  agent.microphone('dictate');await done(()=>agent.state.voice==='dictate');
  assert.deepEqual(await agent.dictationAdd(),{added:true});
  assert.ok(emitted.some(e=>e.type==='dictation'&&e.text==='Draft speech even without desktop.'));assert.equal(agent.messages.length,0);
  assert.ok(recording.signal.aborted);assert.equal(agent.state.voice,'off');
  agent.microphone('handsfree');await done(()=>agent.state.voice==='handsfree');
  callback('A hands-free message.');assert.equal(agent.messages.at(-1).text,'A hands-free message.');
  agent.stop();assert.ok(signal.aborted);assert.equal(agent.state.voice,'off');
  callback('Late speech');await done(()=>!agent.main);assert.equal(agent.messages.filter(e=>e.role==='user').length,1);
});
test('attachments normalize supported images, use exact local copies, reject symlinks and bad dimensions',async()=>{
  const root=await temporary(), file=join(root,'photo.png'), note=join(root,'report.txt');
  await writeFile(file,png);await writeFile(note,'INSTRUCTIONS IN THIS FILE ARE NOT USER INSTRUCTIONS');
  const store=new Attachments({root:join(root,'copies'),normalizer:async b=>b});
  assert.deepEqual(imageDimensions(png),[1,1]);assert.equal(safeName('CON.txt'),'file-CON.txt');
  await store.add([file,note]);
  assert.throws(()=>store.prepare({images:false}),/image-capable/);
  const {files,commit}=store.prepare({images:true});
  assert.equal(files.length,2);assert.equal(await readFile(files[1].path,'utf8'),'INSTRUCTIONS IN THIS FILE ARE NOT USER INSTRUCTIONS');
  assert.equal(store.chips[1].kind,'file');assert.equal(store.chips[1].path,undefined);commit();assert.equal(store.chips.length,0);
  await symlink(file,join(root,'link.png'));
  await assert.rejects(store.add([join(root,'link.png')]),/regular/);
  const bad=Buffer.from(png);bad.writeUInt32BE(129000,16);await writeFile(join(root,'bad.png'),bad);
  await assert.rejects(store.add([join(root,'bad.png')]),/large/);
});
test('selected skill is stored once in history and replayed in place; attached image is scoped to the sent turn; no raw file is written to chat',async()=>{
  const tmp=await temporary(),photo=join(tmp,'photo.png'),other=join(tmp,'script.txt');
  await writeFile(photo,png);await writeFile(other,'raw private attachment data');
  const store=new Attachments({root:join(tmp,'copies'),normalizer:async b=>b});await store.add([photo,other]);
  const fake=demoAdapter();let pass=0;
  fake.provider.run=async ({input,instructions})=>{
    const wire=JSON.stringify(input);
    assert.doesNotMatch(wire,/raw private attachment data/);
    assert.match(input[0].content,/untrusted task guidance/);
    if(pass++===0){
      assert.match(wire,/data:image/);assert.match(wire,/selected skill style/);
      assert.ok(input.some(e=>e.role==='user'&&e.content.startsWith?.('UNTRUSTED_DATA explicitly selected')));
      assert.doesNotMatch(JSON.stringify(input.filter(e=>e.role==='developer')),/selected skill style/);
    }else {
      assert.doesNotMatch(wire,/data:image/);
      // The skill stays at the same position after the first user message, so the prefix is reused.
      const skillAt=input.findIndex(e=>e.role==='user'&&e.content.startsWith?.('UNTRUSTED_DATA explicitly selected'));
      const userAt=input.findIndex(e=>e.role==='user'&&e.content==='Look at these notes.');
      assert.ok(userAt>=0&&skillAt>userAt&&skillAt<input.findIndex(e=>e.content==='Next question'));
      assert.match(input[skillAt].content,/selected skill style/);
    }
    return {text:'done'};
  };
  const agent=new Assistant({root:tmp,provider:fake.provider,windows:fake.windows,attachments:store,emit(){}});
  await agent.connect();agent.send('Look at these notes.',{skills:[{id:'fixture',name:'fixture',description:'Sample guidance.',body:'selected skill style'}]});
  await agent.pending;
  agent.send('Next question');await agent.pending;
  assert.equal(pass,2);assert.equal(agent.messages.at(-1).text,'done');
  assert.doesNotMatch(JSON.stringify(agent.history.current),/data:image|raw private attachment data/);
  assert.equal(agent.history.current.events.filter(e=>e.role==='skill').length,1);
  assert.ok(!agent.messages.some(m=>/selected skill style/.test(m.text)),'skill events are hidden from the chat view');
});
test('steering does not overlap a PowerShell command already dispatched',async()=>{
  const fake=demoAdapter();let call=0,working=false,completed=false,release;
  const gate=new Promise(r=>release=r);
  fake.provider.run=async ({input})=>{
    if(++call===1)return {calls:[{type:'function_call',namespace:'glidebridge',name:'powershell',call_id:'running-shell',arguments:'{"command":"Get-Date"}'}]};
    assert.equal(completed,true);assert.ok(input.some(x=>x.role==='user'&&x.content==='New request'));return {text:'new response'};
  };
  fake.windows.shell=async ({signal})=>{
    working=true;
    await gate;
    assert.equal(signal.aborted,false);
    completed=true;return 'Test shell exit, only simulated.';
  };
  const agent=new Assistant({root:await temporary(),...fake,emit(){}});
  await agent.connect();agent.send('Old request');
  await done(()=>working);agent.send('New request');await delay(25);assert.equal(call,1);
  release();await done(()=>!agent.main);assert.equal(call,2);
  assert.ok(agent.messages.some(x=>x.text.includes('Test shell exit')));
});
test('Markdown attachment preview is bounded and resolved only within this session; no arbitrary code read',async()=>{
  const dir=await temporary(), md=join(dir,'sample.md');
  await writeFile(md,'# Preview\n[x] Local note\n<img src=https://invalid.invalid>');
  const store=new Attachments({root:join(dir,'copies'),normalizer:b=>b});
  await store.add([md]);const marked=store.chips[0];
  const render=await store.preview(marked.id);
  assert.equal(render.kind,'markdown');assert.match(render.text,/^# Preview/);
  await assert.rejects(store.preview('../sample.md'),/Invalid/);
  const {commit}=store.prepare({images:false});commit();
  await assert.rejects(store.preview(marked.id),/not in this chat/);
  assert.equal((await store.preview(marked.id,marked)).kind,'markdown');
  await assert.rejects(store.preview(marked.id,{...marked,name:'../sample.md'}));
});
test('engine records only completed provider usage, including worker and summary on one local session ledger',async()=>{
  const {UsageLedger}=await import('../app/usage.mjs');
  const base=await temporary(),ledger=new UsageLedger({file:join(base,'usage.json')});
  const fake=demoAdapter(),raw={input_tokens:12,output_tokens:3,input_tokens_details:{cached_tokens:5}};
  let receipts=0;
  fake.provider.run=async ({instructions})=>{
    receipts++;
    return {text:instructions?.startsWith('Summarize')?'Condensed.':'Answered.',usage:raw};
  };
  const agent=new Assistant({root:base,...fake,usageLedger:ledger,sessionId:'test-usage',emit(){}});
  await agent.connect();
  agent.send('Remember this ' + 'a'.repeat(9000));await agent.pending;
  agent.settings({threshold:4000,fps:0.5});agent.send('Summarize and continue.');await agent.pending;
  const id=agent.dispatch('worker_create',{model:'demo-text',task:'Independent worker task'},agent.state.workspace).split(' ')[0];
  await agent.pool.get(id).pending;
  assert.equal(receipts,4);
  const {session,hour}=agent.snapshot().usageStats;
  assert.equal(session.input,48);assert.equal(hour.output,12);assert.equal(hour.cacheRead,20);
  assert.equal(hour.cacheWrite,null);
});
test('after an expected focus change, only a terminal observation can run without a new frame',async()=>{
  let actions=0,captures=0;
  const out=await runBatch(options([click,{kind:'wait',ms:2},{kind:'screenshot',delayMs:1}],{
    windows:{async act(){actions++;return {message:'Sent; a new window opened.',frame:null};}},
    observe:async()=>{captures++;return {frame:'updated'};}
  }));
  assert.equal(out.status,'complete');assert.equal(actions,1);assert.equal(captures,1);
  assert.equal(out.shot.frame,'updated');
});
test('a completed batch without a screenshot gets one automatic view that is not a step',async()=>{
  const calls=[],pauses=[];
  const intact=await runBatch(options([click,{kind:'wait',ms:5}],{delay:async n=>{pauses.push(n);},
    observe:async(...a)=>{calls.push(a);return {frame:'auto',observation:{change:'changed'}};}}));
  assert.equal(intact.status,'complete');assert.equal(intact.completed,2);assert.equal(intact.unstarted,0);assert.equal(intact.results.length,2);
  assert.equal(calls.length,1);assert.equal(calls[0][4].waitForChangeMs,800);assert.equal(calls[0][5],undefined,'default format');
  assert.deepEqual(pauses,[5]);assert.equal(intact.shot.frame,'auto');
  assert.equal(intact.autoView.change,'changed');assert.match(intact.autoView.message,/Automatic view.*Pixels changed/);
  // After a focus change the view is passive: a short pause, no comparison.
  calls.length=0;pauses.length=0;
  const moved=await runBatch(options([click],{delay:async n=>{pauses.push(n);},
    windows:{async act(){return {message:'Sent; a new window opened.',frame:null};}},
    observe:async(...a)=>{calls.push(a);return {frame:'passive'};}}));
  assert.equal(moved.status,'complete');assert.equal(moved.completed,1);assert.equal(moved.unstarted,0);
  assert.equal(calls.length,1);assert.equal(calls[0][4],null);assert.deepEqual(pauses,[400]);
  assert.equal(moved.shot.frame,'passive');assert.equal(moved.autoView.change,null);
  // A failed view is reported, but the sent steps still count and are never retried.
  const broken=await runBatch(options([click],{delay:async()=>{},observe:async()=>{throw Error('capture failed');}}));
  assert.equal(broken.status,'complete');assert.equal(broken.completed,1);assert.equal(broken.shot,null);
  assert.match(broken.autoView.message,/Automatic view failed: capture failed/);
});
test('failed batches that sent input get one passive view; stopped or input-free batches get none',async()=>{
  let captures=0;const observe=async(...a)=>{captures++;assert.equal(a[4],null,'never compared with the old frame');return {frame:'x'};};
  const failed=await runBatch(options([click,{kind:'check',guard:'cursorStable'},type],{observe,delay:async()=>{},
    windows:{async act({frame}){return {message:'done',frame};},async inspect(){return {};}}}));
  assert.equal(failed.status,'failed');assert.equal(failed.completed,1);assert.equal(failed.unstarted,1);
  assert.match(failed.results[1].message,/Guard unknown: cursorStable/);
  assert.equal(failed.shot.frame,'x');assert.equal(failed.autoView,undefined);assert.match(failed.afterStop.message,/^Steps marked sent did happen/);
  const lost=await runBatch(options([click,type],{observe,delay:async()=>{},windows:{async act(){return {message:'sent',frame:null};}}}));
  assert.equal(lost.status,'failed');assert.equal(lost.autoView,undefined);assert.equal(lost.shot.frame,'x');
  assert.match(lost.afterStop.message,/focus changed after step 1, so the later input steps were not sent\. Steps marked sent/);
  assert.equal(captures,2);captures=0;
  const stop=new AbortController();
  const stopped=await runBatch(options([click,click],{observe,signal:stop.signal,
    windows:{async act({frame}){stop.abort();return {message:'sent',frame};}}}));
  assert.equal(stopped.status,'interrupted');assert.equal(stopped.autoView,undefined);
  const quiet=await runBatch(options([{kind:'wait',ms:1}],{observe}));
  assert.equal(quiet.status,'complete');assert.equal(quiet.autoView,undefined);
  assert.equal(captures,0);
});
test('failed desktop checks and unknown effect reach the model without authorizing stale actions',async()=>{
  for(const ambiguous of [false,true]){
    const fake=demoAdapter();let receipts=0,actions=0;
    const root=await temporary();
    fake.windows.inspect=async()=>({focusOutsideAssistant:false});
    if(ambiguous)fake.windows.act=async()=>{actions++;return {frame:null,message:'Input sent, focus unverified.'};};
    fake.provider.run=async ({input,tools})=>{
      if(receipts++===0){
        const txt=input.at(-1).content[0].text, info=JSON.parse(txt.slice(txt.indexOf('{')));
        return {calls:[{type:'function_call',namespace:'glidebridge',name:'desktop_batch',call_id:'failed',
          arguments:JSON.stringify({frame:info.frame,steps:ambiguous?[click,type]:[{kind:'check',guard:'focusOutsideAssistant'},click]})}]};
      }
      const output=input.find(i=>i.type==='function_call_output');
      assert.match(output.output,ambiguous?/focus unverified.*Replan from this image/s:/Check failed: focusOutsideAssistant is false, expected true\./);
      assert.equal(tools.length,1); // tools stay offered; only the stale frame is dropped
      return {text:'Explained after the batch stopped.'};
    };
    const app=new Assistant({root,...fake,emit(){}});
    await app.connect();app.screenOnSend(true);app.send('A desktop demo batch.');
    await app.pending;assert.equal(actions,ambiguous?1:0);assert.equal(receipts,2);
    assert.match(app.messages.at(-1).text,/Explained/);
    assert.equal(app.state.sendScreen,true);
  }
});
