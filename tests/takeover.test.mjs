import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runBatch,takeoverText} from '../app/batch.mjs';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {instructions} from '../app/tools.mjs';

// #11 user takeover. The adapter seam: a windows object with watchUser/userActive/userIdle/
// unwatchUser fakes user activity; no hooks, no input. Real hooks: tests/desktop-host.test.mjs.
const frame={id:'visible-frame',width:800,height:600};
const click={kind:'click',x:12,y:12},click2={kind:'click',x:40,y:40},type={kind:'type',text:'hello'};
function watcher({active=false,idle=true,armed=true,act,...rest}={}){
  const w={acts:[],views:[],calls:[],active,
    async watchUser(){w.calls.push('watch');return armed;},
    userActive(){return w.active;},
    async userIdle(){w.calls.push('idle');if(typeof idle==='function')return idle();w.active=!idle;return idle;},
    async unwatchUser(){w.calls.push('unwatch');},
    async inspect(){return {windowStable:true,focusOutsideAssistant:true};},
    async act(o){w.acts.push(o.action);if(act)return act(o,w);return {message:o.action.kind+' sent to Windows.',frame:o.frame};},
    ...rest};
  return w;
}
const options=(steps,windows,override={})=>({args:{frame:frame.id,steps},windows,frame,signal:new AbortController().signal,
  observe:async(...a)=>{windows.views.push(a);return {frame:'fresh-'+windows.views.length};},...override});

test('user input before any step: nothing is sent, paused-by-user, idle wait, one passive fresh view',async()=>{
  const w=watcher({active:true});
  const r=await runBatch(options([click,type],w));
  assert.equal(w.acts.length,0);
  assert.equal(r.status,'paused-by-user');
  assert.deepEqual(r.results,[{index:1,kind:'click',ok:false,message:'You are using the mouse or keyboard. Glidebridge paused and sent nothing for this step.',effect:'none',code:'user-active'}]);
  assert.equal(r.unstarted,1);assert.equal(r.completed,0);
  assert.deepEqual(w.calls,['watch','idle','unwatch']);
  assert.equal(w.views.length,1);assert.equal(w.views[0][4],null,'passive view: never compared with the old frame');
  assert.deepEqual(r.shot,{frame:'fresh-1'});
  assert.deepEqual(r.takeover,{resumed:true,message:takeoverText.resumed});
});

test('takeover after a sent step: the sent step stays sent, the rest is not sent and never replayed',async()=>{
  const w=watcher({act(o,w){w.active=true;return {message:'click sent to Windows.',frame:o.frame};}});
  const steps=[];
  const r=await runBatch(options([click,click2,{kind:'screenshot'}],w,{onStep:s=>steps.push(s)}));
  assert.deepEqual(w.acts,[click],'one input, no replay');
  assert.equal(r.status,'paused-by-user');
  assert.equal(r.results[0].dispatch,'sent');assert.equal(r.results[0].ok,true);
  assert.equal(r.results[1].code,'user-active');assert.equal(r.results[1].effect,'none');
  assert.equal(r.unstarted,1);assert.equal(r.completed,1);
  assert.equal(steps.length,2);
  assert.equal(w.views.length,1,'only the fresh view after the pause, not the screenshot step');
  assert.equal(r.autoView,undefined);
});

test('native user-active (effect none) and an unverified dispatch during takeover both pause; effects stay honest',async()=>{
  const native=watcher({act(){throw Object.assign(Error('You are using the mouse or keyboard. Glidebridge paused and sent nothing for this step.'),{code:'user-active',effect:'none'});}});
  const a=await runBatch(options([click,click2],native));
  assert.equal(a.status,'paused-by-user');
  assert.equal(a.results[0].code,'user-active');assert.equal(a.results[0].effect,'none');
  assert.ok(a.takeover.resumed);
  const partly=watcher({act(o,w){w.active=true;throw Object.assign(Error('Windows input may have partly taken effect.'),{code:'dispatch-unverified',effect:'unverified'});}});
  const b=await runBatch(options([click,type],partly));
  assert.equal(b.status,'paused-by-user');
  assert.match(b.results[0].effect,/^unverified/);assert.equal(b.results[0].code,undefined);
  assert.equal(partly.acts.length,1,'never retried');
});

test('user still busy: no resume, busy message, still one fresh view; a failed view is reported',async()=>{
  const w=watcher({active:true,idle:false});
  const r=await runBatch(options([click],w));
  assert.equal(r.status,'paused-by-user');assert.equal(r.takeover.resumed,false);
  assert.equal(r.takeover.message,takeoverText.busy);
  const v=watcher({active:true});
  const failed=await runBatch(options([click],v,{observe:async()=>{throw Error('Display is unavailable.');}}));
  assert.equal(failed.shot,null);assert.match(failed.takeover.message,/Fresh view failed: Display is unavailable/);
});

test('no watch (spawn fallback, failed arming, plain adapters): userActive is never consulted',async()=>{
  for(const w of [watcher({armed:false,active:true}),watcher({active:true,watchUser:async()=>{throw Error('no hooks');}})]){
    const r=await runBatch(options([click],w));
    assert.equal(r.status,'complete');assert.equal(w.acts.length,1);
    assert.ok(!w.calls.includes('unwatch'),'nothing to disarm');
  }
  const plain={async act({frame}){return {message:'sent',frame};}};
  assert.equal((await runBatch({args:{frame:frame.id,steps:[click]},windows:plain,frame,signal:new AbortController().signal,observe:async()=>({frame:'x'})})).status,'complete');
});

test('Stop while waiting for the user to finish: interrupted, no takeover view, still disarmed',async()=>{
  const stop=new AbortController();
  const w=watcher({active:true,idle(){stop.abort();throw Object.assign(Error('Stopped.'),{name:'AbortError'});}});
  const r=await runBatch(options([click],w,{signal:stop.signal}));
  assert.equal(r.status,'interrupted');assert.equal(r.takeover,undefined);assert.equal(r.shot,null);
  assert.equal(w.views.length,0);assert.equal(w.calls.at(-1),'unwatch');
});

test('an invalid batch never arms the watch',async()=>{
  const w=watcher();
  await assert.rejects(runBatch(options([{kind:'screenshot'},click],w)));
  assert.deepEqual(w.calls,[]);
});

test('engine: paused-by-user is not a failure; the model is told to re-observe, the fresh frame authorizes the next batch',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'glidebridge-takeover-'));
  const fake=demoAdapter();
  let acts=0,captures=0,active=false,seen;
  const windows={...fake.windows,
    async capture(){captures++;return {width:800,height:600,hash:'h'+captures,dataUrl:'data:image/png;base64,QUJD'};},
    async watchUser(){return true;},userActive(){return active;},async userIdle(){active=false;return true;},async unwatchUser(){},
    async act({frame}){acts++;if(acts===1)active=true;return {message:'click sent to Windows.',frame};}};
  let i=0;
  fake.provider.run=async({input})=>{
    const n=i++;
    const cmd=(name,args,id)=>({calls:[{type:'function_call',namespace:'glidebridge',call_id:id,name,arguments:JSON.stringify(args)}]});
    if(n===0){const s=input.at(-1).content[0].text;return cmd('desktop_batch',{frame:JSON.parse(s.slice(s.indexOf('{'))).frame,steps:[click,click2]},'b1');}
    if(n===1){
      const raw=JSON.parse(input.findLast(x=>x.type==='function_call_output').output).untrusted_result;
      seen=raw;
      const out=JSON.parse(raw.split('\n')[1]);
      assert.equal(out.status,'paused-by-user');
      return cmd('desktop_batch',{frame:out.shot.frame,steps:[click]},'b2');
    }
    return {text:'ok'};
  };
  const agent=new Assistant({root:dir,provider:fake.provider,windows,emit:()=>{}});
  await agent.connect();
  agent.screenOnSend(true);agent.settings({threshold:500000,fps:2});agent.send('click two things');await agent.pending;
  assert.equal(acts,2,'first batch sent one click; the second batch used the fresh frame');
  assert.match(seen,/The user took over the mouse or keyboard/);
  assert.match(seen,/never send them again/);
  assert.equal(agent.messages.at(-1).text,'ok');
  assert.match(agent.state.notice,/^Paused: you used the mouse or keyboard/);assert.equal(agent.state.noticeKind,'info');
});

test('system prompt explains paused-by-user',()=>{
  const text=instructions();
  assert.match(text,/status paused-by-user means the user used the mouse or keyboard during the batch/);
  assert.match(text,/Steps marked sent did happen; never send them again/);
});
