import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {runBatch} from '../app/batch.mjs';
import {Assistant} from '../app/engine.mjs';
import {Diagnostics} from '../app/diag.mjs';
import {demoAdapter} from '../app/demo.mjs';

// Proof guards are hints; safety guards still stop. Native checks (cursor slack, window/focus split) are in tests/windows-native.cs.
const frame={id:'F1',width:800,height:600,foreground:'w1/f1',pointedTarget:''};
const click={kind:'click',x:12,y:12},drag={kind:'drag',x:20,y:20,toX:60,toY:20};
const key={kind:'key',keys:'CTRL+A'},type={kind:'type',text:'hello'},field={kind:'check',guard:'editableFocused'};
function fake({inspect,act}={}){
  const w={acts:[],views:[],
    async inspect(o){return inspect?inspect(o):{editableFocused:true};},
    async act(o){w.acts.push(o.action.kind);if(act)return act(o,w);
      // A click or drag re-anchors; focus moved to another control inside the same window.
      return {message:o.action.kind+' sent to Windows.',frame:{...o.frame,foreground:'w1/f'+w.acts.length,pointedTarget:'w1'}};}};
  return w;
}
const run=(steps,w,extra={})=>runBatch({args:{frame:'F1',steps},frame,windows:w,signal:new AbortController().signal,delay:async()=>{},
  observe:async(...a)=>{w.views.push(a);return {frame:'view-'+w.views.length};},...extra});

test('a click or a drag in one window anchors keys and typing, also after focus moved inside that window',async()=>{
  for(const steps of [[click,key,type],[click,drag,key],[drag,type]]){
    const w=fake(),r=await run(steps,w);
    assert.equal(r.status,'complete',JSON.stringify(steps));assert.deepEqual(w.acts,steps.map(s=>s.kind));
    assert.ok(r.results.every(s=>s.dispatch==='sent'));assert.equal(w.views.length,1,'one automatic view');
  }
});
test('a drag that ends in another window, or a step refused before sending, sends no keys and reports effect none',async()=>{
  const w=fake({act:o=>({message:'drag sent to Windows.',frame:{...o.frame,pointedTarget:''}})});
  const r=await run([drag,type],w);
  assert.equal(r.status,'failed');assert.deepEqual(w.acts,['drag']);
  assert.equal(r.results[1].effect,'none');assert.match(r.results[1].message,/Click or drag in the intended window/);
  const alone=fake(),refused=await run([key],alone);
  assert.equal(refused.status,'failed');assert.deepEqual(alone.acts,[]);assert.equal(refused.results[0].effect,'none');
  assert.equal(refused.shot,null,'nothing was sent, so no view');assert.equal(refused.afterStop,undefined);
});
test('editableFocused false or unreadable is a hint: the batch types on; wait_until times out without stopping',async()=>{
  for(const [answer,value,text] of [[{editableFocused:true},true,/Windows shows a writable text field/],
    [{editableFocused:false},false,/does not report a writable text field here \(canvas or custom text boxes often do not\)/],
    [null,null,/Could not read the field/]]){
    const w=fake({inspect:()=>{if(!answer)throw Error('Accessibility unavailable.');return answer;}});
    const r=await run([click,field,type],w);
    assert.equal(r.status,'complete');assert.deepEqual(w.acts,['click','type']);
    assert.equal(r.results[1].ok,true);assert.equal(r.results[1].value,value);assert.match(r.results[1].message,text);
  }
  const w=fake({inspect:()=>({editableFocused:false})});
  const r=await run([click,{kind:'wait_until',guard:'editableFocused',timeoutMs:100},type],w,{delay:undefined});
  assert.equal(r.status,'complete');assert.equal(r.results[1].value,false);assert.deepEqual(w.acts,['click','type']);
});
test('other guards still stop the batch, with separate false and unknown messages',async()=>{
  for(const [answer,text,expected] of [[{cursorStable:false},/^Check failed: cursorStable is false, expected true\.$/],[{cursorStable:true},/^Check failed: cursorStable is true, expected false\.$/,false],
    [{},/Guard unknown: cursorStable could not be read/]]){
    const w=fake({inspect:()=>answer}),r=await run([{kind:'check',guard:'cursorStable',...(expected===undefined?{}:{expected})},click],w);
    assert.equal(r.status,'failed');assert.deepEqual(w.acts,[]);assert.match(r.results[0].message,text);assert.equal(r.results[0].effect,'none');
  }
});
test('after a lost anchor only waits and the final view run; a later input step stops with one passive view',async()=>{
  const lost=()=>fake({act:()=>({message:'click sent to Windows. Capture again before any more input.',frame:null})});
  let w=lost(),r=await run([click,{kind:'wait',ms:5}],w);
  assert.equal(r.status,'complete');assert.equal(r.completed,2);assert.equal(w.views.length,1);assert.equal(w.views[0][4],null);
  w=lost();r=await run([click,{kind:'wait',ms:5},click],w);
  assert.equal(r.status,'failed');assert.deepEqual(w.acts,['click']);assert.equal(r.unstarted,2);
  assert.equal(r.shot.frame,'view-1');assert.match(r.afterStop.message,/never send them again\. Replan from this image\./);
});

const folder=()=>mkdtemp(join(tmpdir(),'gb-guards-'));
const call=(name,step,args={})=>({type:'function_call',name,namespace:'glidebridge',call_id:name+'-'+step,arguments:JSON.stringify(args)});
function shot(input){
  const parts=input.findLast(i=>Array.isArray(i.content))?.content;
  return parts?JSON.parse(parts[0].text.slice(parts[0].text.indexOf('{'))):null;
}
async function chat(fake,root){
  const diagnostics=new Diagnostics({dir:root});
  const a=new Assistant({root,...fake,emit(){},demo:true,diagnostics});
  await a.connect();a.settings({fps:2,threshold:500000});
  a.send('Use the sample window.');await a.pending;
  return {a,diag:(await readFile(diagnostics.path,'utf8')).trim().split('\n').map(JSON.parse)};
}
test('a whole batch refused as stale gets one fresh view of the same display and front window',async()=>{
  const fake=demoAdapter();let captures=0,n=0;
  const rawCapture=fake.windows.capture;
  // Focus moved to another control of the same window ("/f2"): the front window part still matches.
  fake.windows.capture=async o=>{captures++;const f=await rawCapture(o);
    return {...f,region:{x:0,y:0,width:f.display.width,height:f.display.height},displayState:'same-monitor',desktopState:'same-topology',
      foreground:'sample-window/f'+captures};};
  fake.provider.run=async o=>{
    const seen=shot(o.input);
    if(n++===0)return {calls:[call('capture',1,{displayId:'sample-2'})]};
    if(n===2)return {calls:[call('desktop_batch',2,{frame:'old-frame-id',steps:[click]})]};
    const output=o.input.filter(x=>x.type==='function_call_output').at(-1).output;
    assert.match(output,/Stale or missing frame.*Fresh view of the same display and front window for replan/s);
    assert.ok(seen?.frame,'the fresh view is a usable frame');
    return {text:'Replanned from the fresh view.'};
  };
  const {a}=await chat(fake,await folder());
  assert.equal(captures,2);assert.equal(a.messages.at(-1).text,'Replanned from the fresh view.');
});
test('a failed batch that sent input keeps its passive view as the next frame and logs the code failed',async()=>{
  const fake=demoAdapter();let n=0,acts=0;
  fake.windows.inspect=async()=>({cursorStable:false});
  const rawAct=fake.windows.act;
  fake.windows.act=async o=>{acts++;return rawAct(o);};
  fake.provider.run=async o=>{
    const seen=shot(o.input);
    if(n++===0)return {calls:[call('capture',1,{displayId:'sample-2'})]};
    if(n===2)return {calls:[call('desktop_batch',2,{frame:seen.frame,steps:[click,{kind:'check',guard:'cursorStable'},click]})]};
    const output=o.input.filter(x=>x.type==='function_call_output').at(-1).output;
    assert.match(output,/"status":"failed".*"afterStop".*Replan from this image/s);
    assert.doesNotMatch(output,/No input is authorized from a stale frame/);
    assert.ok(seen?.frame,'the after-stop view is the newest frame');
    return {text:'Replanned.'};
  };
  const {diag}=await chat(fake,await folder());
  assert.equal(acts,1);
  assert.ok(diag.some(e=>e.stage==='desktop-batch'&&e.code==='failed'));
});
