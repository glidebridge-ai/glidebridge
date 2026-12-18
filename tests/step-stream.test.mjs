import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {StepStream} from '../app/step-stream.mjs';
import {batchChecker,validateBatch,runBatch,runSteps,stepFeed} from '../app/batch.mjs';

// #18 part 1: the streamed step reader, the one-step-at-a-time checker and the step source. No engine wiring yet.
const frame={id:'F1',width:800,height:600};
const click={kind:'click',x:12,y:12},click2={kind:'click',x:40,y:40};
const field={kind:'check',guard:'editableFocused'};
const tricky='}{"]\\ \u{1F600} \u00e9 [,\n\t end';
const batch={frame:'F1',steps:[click,{kind:'type',text:tricky},{kind:'key',keys:'CTRL+L'},{kind:'wait',ms:5},{kind:'screenshot',format:'png'}]};
const text=JSON.stringify(batch),pretty=JSON.stringify(batch,null,2);

function run(chunks){
  const stream=new StepStream(),events=[];
  for(const c of chunks)events.push(...stream.push(c));
  events.push(...stream.end());
  return events;
}
const steps=events=>events.filter(e=>e.type==='step').map(e=>e.value);

test('a full parse yields the frame, every step in order and the closing events',()=>{
  const events=run([pretty]);
  assert.deepEqual(events.map(e=>e.type),['field','steps-start','step','step','step','step','step','steps-end','done']);
  assert.deepEqual(events[0],{type:'field',key:'frame',value:'F1',beforeSteps:true});
  assert.deepEqual(steps(events),batch.steps);
  assert.equal(steps(events)[1].text,tricky);
  assert.deepEqual(events.at(-2),{type:'steps-end',count:5});
});
test('splitting at every character boundary and into pairs gives the same events',()=>{
  for(const source of [text,pretty]){
    const whole=run([source]);
    assert.deepEqual(run([...source]),whole);
    for(let i=1;i<source.length;i++)assert.deepEqual(run([source.slice(0,i),source.slice(i)]),whole,'cut at '+i);
  }
});
test('a step is reported when its closing brace arrives, never before',()=>{
  const stream=new StepStream();
  const cut=text.indexOf('{"kind":"type"');
  assert.deepEqual(stream.push(text.slice(0,cut-1)).map(e=>e.type),['field','steps-start','step'],'the first step is complete at its brace');
  const brace=text.indexOf('end"}')+4;
  assert.deepEqual(stream.push(text.slice(cut-1,brace)),[],'half a step reports nothing');
  assert.deepEqual(stream.push(text.slice(brace,brace+1)).map(e=>e.type),['step']);
});
test('braces, quotes, backslashes, escapes and emoji inside strings do not end a step early',()=>{
  const odd=['{"a":"}"}','\\"}"','\\\\','\u0041\\u00e9\\ud83d\\ude00','[[{"x":1}]]'];
  for(const t of odd){
    const raw='{"frame":"F1","steps":[{"kind":"type","text":"'+t.replace(/"/g,'\\"').replace(/\\\\"/g,'\\\\\\"')+'"}]}';
    let expected;try{expected=JSON.parse(raw);}catch{continue;}
    assert.deepEqual(steps(run([...raw])),expected.steps,t);
  }
  const unicode={frame:'F1',steps:[{kind:'type',text:'سلام 😀 \u2028 "q" \\ }'}]};
  assert.deepEqual(steps(run([...JSON.stringify(unicode)])),unicode.steps);
  assert.deepEqual(steps(run([...'{"frame":"F1","steps":[{"kind":"type","text":"\\u00e9\\ud83d\\ude00\\"}\\\\"}]}'])),[{kind:'type',text:'é😀"}\\'}]);
});
test('other top-level fields before and after steps, with nested values, are reported with their position',()=>{
  const source='{"extra":{"a":[1,{"b":"}"}]},"frame":"F1","steps":[{"kind":"wait","ms":5}],"late":true,"n":-1.5e2}';
  const events=run([...source]);
  assert.deepEqual(events.filter(e=>e.type==='field').map(e=>[e.key,e.beforeSteps]),[['extra',true],['frame',true],['late',false],['n',false]]);
  assert.deepEqual(events.find(e=>e.key==='extra').value,{a:[1,{b:'}'}]});
  assert.equal(events.find(e=>e.key==='n').value,-150);
  assert.equal(events.at(-1).type,'done');
  const early=run([...'{"steps":[{"kind":"wait","ms":5}],"frame":"F1"}']);
  assert.equal(early.findIndex(e=>e.type==='steps-start')<early.findIndex(e=>e.key==='frame'),true,'steps open before the frame: the feed refuses this');
});
test('malformed input reports one error and nothing more, and never a partial step',()=>{
  for(const bad of ['[1]','{"frame" "F1"}','{"frame":"F1","steps":{}}','{"frame":"F1","steps":[1,]}','{"frame":"F1","steps":[{"kind":"wait","ms":5}}',
    '{"frame":"F1",}','{"frame":"F1","frame":"F2"}','{"frame":"F1","steps":[{"kind":"wait","ms":5} {"kind":"wait","ms":5}]}','{"frame":tru}','{"frame":"F1"} x',
    '{"frame":"F1","steps":[{"kind":"wait","ms":01}]}']){
    const events=run([...bad]);
    const errors=events.filter(e=>e.type==='error');
    assert.equal(errors.length,1,bad);
    assert.equal(events.at(-1).type,'error',bad);
    assert.ok(errors[0].message.length>0);
  }
  const stream=new StepStream();
  stream.push('{"frame":"F1","steps":[{"kind":"wait","ms":5},{"kind":"wait",');
  assert.deepEqual(stream.push('?'),[],'a bad character inside a step is reported when the step closes, with no partial step');
  assert.deepEqual(stream.push('"ms":5}').map(e=>e.type),['error']);
  assert.deepEqual(stream.push(']}'),[]);
  assert.deepEqual(stream.end(),[]);
});
test('a call that ends early is an error; a finished one is not; too long is refused',()=>{
  const cut=run([text.slice(0,text.length-1)]);
  assert.equal(cut.at(-1).type,'error');assert.match(cut.at(-1).message,/ended before/);
  assert.equal(steps(cut).length,5,'steps that were complete stay reported');
  assert.equal(run([text]).some(e=>e.type==='error'),false);
  assert.equal(run(['']).at(-1).type,'error');
  const small=new StepStream({maxChars:20});
  assert.equal(small.push(text).at(-1).type,'error');
});

// The checker must say yes and no exactly like validateBatch.
const shot={kind:'screenshot'},wide={...frame,region:{x:0,y:0,width:800,height:600},display:{width:800,height:600}};
const cases=[
  [[click]],[[field]],[[click,field]],[[click,{...field,expected:false}]],[[click,{...click,kind:'move'},field]],
  [[click,{kind:'wait_until',guard:'editableFocused',timeoutMs:3000},{...shot,delayMs:2100}]],
  [[click,{...shot,region:{x:0,y:0,width:640,height:480}}]],[[click,{...shot,waitForChangeMs:99}]],[[click,{...shot,waitForChangeMs:2501}]],
  [[click,shot,field]],[[click,{...field,kind:'wait_until',timeoutMs:3000},{...shot,delayMs:2000}]],[[click,{...shot,waitForChangeMs:2500}]],
  [[{kind:'click',x:800,y:1}]],[[{kind:'click',x:1,y:600}]],[[{kind:'drag',x:1,y:1,toX:900,toY:1}]],[[{kind:'scroll',x:1,y:1,delta:0}]],[[{kind:'scroll',x:1,y:1,delta:3}]],
  [[click,{kind:'key',keys:'CTRL+L!'}]],[[click,{kind:'key',keys:'CTRL+L'}]],[[{kind:'wait',ms:2500},{kind:'wait',ms:2500},{kind:'wait',ms:1501}]],
  [[{kind:'wait',ms:2500},{kind:'wait',ms:2500},{kind:'wait',ms:1500}]],[[]],[[click,{kind:'jump'}]],[[click,{kind:'type',text:''}]],
  [Array.from({length:12},()=>click)],[Array.from({length:13},()=>click)],[[click,shot],{display:true}],[[click,{...shot,region:{x:700,y:0,width:200,height:100}}],{display:true}]
];
test('checker parity: stepping through a batch accepts and refuses exactly like validateBatch',()=>{
  for(const [list,opt] of cases){
    const f=opt?.display?wide:frame;
    let full,streamed;
    try{validateBatch({frame:'F1',steps:list},f);full='ok';}catch(e){full=e.message;}
    try{const c=batchChecker(f);c.header({frame:'F1'});for(const s of list)c.step(s);c.end();streamed='ok';}catch(e){streamed=e.message;}
    assert.equal(streamed,full,JSON.stringify(list).slice(0,120));
  }
});
test('checker: a screenshot is held and any later step is refused; stale frame and extra header fields refused',()=>{
  const c=batchChecker(frame);
  c.step(click);c.step(shot);
  assert.throws(()=>c.step(click2),/only once/);
  assert.throws(()=>batchChecker(frame).header({frame:'old'}),{code:'frame-stale',effect:'none'});
  assert.throws(()=>batchChecker(null).header({frame:'F1'}),/Stale/);
  assert.throws(()=>batchChecker(frame).header({frame:'F1',extra:1}),/schema/);
  assert.throws(()=>batchChecker(frame).header({}),/schema/);
  const waits=batchChecker(frame);
  waits.step({kind:'wait',ms:2500});waits.step({kind:'wait',ms:2500});
  assert.throws(()=>waits.step({kind:'wait',ms:1501}),/6.5 seconds/,'streamed: refused at the step that crosses the budget');
  assert.throws(()=>batchChecker(frame).end(),/schema/);
});

// The feed: checked steps only, and a stop on the first problem.
const take=async feed=>{const got=[];for(;;){const n=await feed.next();if(n.done)return got;got.push(n.value);}};
test('feed hands out steps only after they pass, and ends when the array closes',async()=>{
  const feed=stepFeed({frame});
  feed.write('{"frame":"F1","steps":[{"kind":"click","x":1,"y":1},{"kind":"wa');
  assert.equal(feed.ready,true);
  assert.deepEqual(await feed.next(),{done:false,value:{kind:'click',x:1,y:1}});
  let second=false;const pending=feed.next().then(r=>{second=true;return r;});
  await tick();assert.equal(second,false,'a half step is not handed out');
  feed.write('it","ms":5}]}');
  assert.deepEqual((await pending).value,{kind:'wait',ms:5});
  assert.deepEqual(await feed.next(),{done:true});
  assert.equal(feed.closed,true);assert.equal(feed.total,2);assert.equal(feed.error,null);
  feed.end();assert.equal(feed.error,null);
});
test('feed refuses the frame after steps, a stale frame and a bad step, and drops what was not taken',async()=>{
  const lateFrame=stepFeed({frame});lateFrame.write('{"steps":[{"kind":"wait","ms":5}],"frame":"F1"}');
  assert.match(lateFrame.error.message,/frame ID must come before/);await assert.rejects(lateFrame.next(),/frame ID/);
  const stale=stepFeed({frame});stale.write('{"frame":"old","steps":[{"kind":"wait","ms":5}]}');
  assert.equal(stale.error.code,'frame-stale');await assert.rejects(stale.next(),{code:'frame-stale'});
  const bad=stepFeed({frame});bad.write('{"frame":"F1","steps":[{"kind":"wait","ms":5},{"kind":"click","x":9999,"y":1},{"kind":"wait","ms":5}]}');
  assert.match(bad.error.message,/outside/);
  assert.deepEqual(bad.accepted,[{kind:'wait',ms:5}]);
  await assert.rejects(bad.next(),/outside/,'the step that passed earlier is dropped once the stream is bad');
  await assert.rejects(bad.rest(),/outside/);
  const extra=stepFeed({frame});extra.write('{"frame":"F1","steps":[{"kind":"wait","ms":5}],"more":1}');
  assert.match(extra.error.message,/after "steps"/);
});
test('feed: an early end, a broken stream and Stop are errors; rest() waits for the close',async()=>{
  const early=stepFeed({frame});early.write('{"frame":"F1","steps":[{"kind":"wait","ms":5}');
  early.end();assert.match(early.error.message,/ended before/);
  const broken=stepFeed({frame});broken.write('{"frame":"F1","steps":[{"kind":"wait","ms":5}]');
  broken.fail(Error('socket closed'));await assert.rejects(broken.rest(),/socket closed/);
  const stop=new AbortController(),stopped=stepFeed({frame,signal:stop.signal});
  const waiting=stopped.next();stop.abort();await assert.rejects(waiting,{code:'aborted'});
  const feed=stepFeed({frame});feed.write('{"frame":"F1","steps":[{"kind":"wait","ms":5},{"kind":"wait","ms":6}');
  let rest;const p=feed.rest().then(r=>rest=r);
  await tick();assert.equal(rest,undefined);
  feed.write(']}');await p;
  assert.deepEqual(rest,[{kind:'wait',ms:5},{kind:'wait',ms:6}],'steps not taken yet, not consumed');
  assert.equal((await feed.next()).value.ms,5);
});

// Running. The fake windows object follows tests/takeover.test.mjs.
function windows({act,...rest}={}){
  const w={acts:[],views:[],calls:[],active:false,
    async watchUser(){w.calls.push('watch');return true;},userActive(){return w.active;},async userIdle(){w.calls.push('idle');return true;},async unwatchUser(){w.calls.push('unwatch');},
    async inspect(){return {windowStable:true,focusOutsideAssistant:true,editableFocused:true};},
    async act(o){w.acts.push(o.action);if(act)return act(o,w);return {message:o.action.kind+' sent to Windows.',frame:o.frame};},...rest};
  return w;
}
const options=(w,extra)=>({windows:w,frame,signal:new AbortController().signal,observe:async(...a)=>{w.views.push(a);return {frame:'fresh-'+w.views.length};},...extra});
const strip=r=>JSON.parse(JSON.stringify(r));

test('runBatch with a whole batch and runSteps with the same steps as a source give the same report',async()=>{
  const list=[click,{kind:'wait',ms:1},click2,{kind:'screenshot'}];
  const a=windows(),b=windows(),c=windows();
  const whole=await runBatch(options(a,{args:{frame:'F1',steps:list}}));
  const viaSource=await runBatch(options(b,{source:list}));
  const viaIterator=await runSteps({...options(c,{source:(async function*(){yield* list;})()}),source:{i:0,next(){return Promise.resolve(this.i<list.length?{done:false,value:list[this.i++]}:{done:true});},rest(){return Promise.resolve(list.slice(this.i));},total:list.length}});
  assert.deepEqual(strip(viaSource),strip(whole));
  assert.deepEqual(strip(viaIterator),strip(whole));
  assert.equal(whole.status,'complete');assert.equal(whole.completed,4);assert.equal(whole.unstarted,0);
  assert.deepEqual(a.calls,['watch','unwatch']);assert.deepEqual(b.calls,['watch','unwatch']);
  assert.deepEqual(a.acts,[click,click2]);
});
test('runBatch still refuses a bad whole batch before anything is sent',async()=>{
  const w=windows();
  await assert.rejects(runBatch(options(w,{args:{frame:'old',steps:[click]}})),/Stale/);
  assert.deepEqual(w.acts,[]);assert.deepEqual(w.calls,[]);
});
test('streamed run: step 1 is sent before the call is complete; the watch is armed when it is ready',async()=>{
  const w=windows(),feed=stepFeed({frame});
  const done=runBatch(options(w,{source:feed}));
  await tick();assert.deepEqual(w.calls,[],'nothing is armed or sent before a step is ready');
  feed.write('{"frame":"F1","steps":[{"kind":"click","x":1,"y":1},{"kind":"click","x":2,"y":');
  await tick();await tick();
  assert.deepEqual(w.acts.map(a=>a.x),[1]);assert.deepEqual(w.calls,['watch']);
  feed.write('2}]}');feed.end();
  const r=await done;
  assert.equal(r.status,'complete');assert.deepEqual(w.acts.map(a=>a.x),[1,2]);assert.equal(r.completed,2);assert.equal(r.unstarted,0);
  assert.deepEqual(w.calls,['watch','unwatch']);
});
test('streamed run: an invalid later step stops the run; steps already sent stay sent and are reported once',async()=>{
  const w=windows(),feed=stepFeed({frame}),seen=[];
  const done=runBatch(options(w,{source:feed,onStep:s=>seen.push(s)}));
  feed.write('{"frame":"F1","steps":[{"kind":"click","x":1,"y":1}');
  await tick();await tick();
  feed.write(',{"kind":"click","x":9999,"y":1}');
  const r=await done;
  assert.equal(r.status,'failed');assert.match(r.sourceError,/outside/);
  assert.deepEqual(w.acts.map(a=>a.x),[1],'the bad step never ran and the first one ran once');
  assert.equal(r.results.length,1);assert.equal(r.results[0].dispatch,'sent');assert.equal(r.completed,1);assert.equal(r.unstarted,0);
  assert.equal(seen.length,1);assert.equal(r.autoView,undefined,'a failed batch gets no automatic view');
  assert.equal(r.shot.frame,'fresh-1','a failed batch that sent input gets one passive view');assert.equal(w.views[0][4],null,'never compared');
  assert.match(r.afterStop.message,/Steps marked sent did happen; never send them again\. Replan from this image\./);
  assert.deepEqual(w.calls,['watch','unwatch']);
});
test('streamed run: a call that ends early or a broken stream stops with the sent steps reported',async()=>{
  for(const how of ['end','fail']){
    const w=windows(),feed=stepFeed({frame});
    const done=runBatch(options(w,{source:feed}));
    feed.write('{"frame":"F1","steps":[{"kind":"click","x":1,"y":1},{"kind":"click","x":2,"y":2}');
    await tick();await tick();
    if(how==='end')feed.end();else feed.fail(Error('network lost'));
    const r=await done;
    assert.equal(r.status,'failed',how);assert.ok(r.sourceError,how);
    assert.deepEqual(w.acts.map(a=>a.x),[1,2],'both steps were complete and valid, so both ran once');assert.equal(r.results.length,2);
  }
});
test('streamed run: every step, once each, with the local guards per step (user takeover pauses the next step)',async()=>{
  const w=windows({act(o,self){self.active=true;return {message:'click sent to Windows.',frame:o.frame};}}),feed=stepFeed({frame});
  const done=runBatch(options(w,{source:feed}));
  feed.write('{"frame":"F1","steps":[{"kind":"click","x":1,"y":1},{"kind":"click","x":2,"y":2},{"kind":"click","x":3,"y":3}]}');
  const r=await done;
  assert.equal(r.status,'paused-by-user');assert.deepEqual(w.acts.map(a=>a.x),[1]);
  assert.equal(r.results[1].code,'user-active');assert.equal(r.unstarted,1);
  assert.ok(r.takeover);assert.deepEqual(w.calls.slice(-1),['unwatch']);
});
test('streamed run: Stop while waiting for the next step ends as interrupted with no input',async()=>{
  const w=windows(),stop=new AbortController(),feed=stepFeed({frame,signal:stop.signal});
  const done=runBatch(options(w,{source:feed,signal:stop.signal}));
  feed.write('{"frame":"F1","steps":[{"kind":"click","x":1,"y":1}');
  await tick();await tick();stop.abort();
  const r=await done;
  assert.equal(r.status,'interrupted');assert.equal(r.sourceError,undefined);
});
test('streamed run: the lost-anchor rule waits for the array to close without sending anything',async()=>{
  for(const tail of [',{"kind":"wait","ms":1},{"kind":"screenshot"}]}',',{"kind":"click","x":3,"y":3}]}']){
    const w=windows({act(o){return {message:'click sent to Windows.'};}}),feed=stepFeed({frame});
    const done=runBatch(options(w,{source:feed}));
    feed.write('{"frame":"F1","steps":[{"kind":"click","x":1,"y":1}');
    await tick();await tick();
    assert.equal(w.acts.length,1);
    feed.write(tail);
    const r=await done;
    assert.equal(r.status,tail.includes('screenshot')?'complete':'failed');
    assert.equal(w.acts.length,1,'no input against an unknown anchor');
  }
});
