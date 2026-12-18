import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick} from 'node:timers/promises';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {decode,toolset,modeNote} from '../app/tools.mjs';
import {demoAdapter} from '../app/demo.mjs';
import {History} from '../app/history.mjs';

let calls=0;
const call=(name,args)=>({type:'function_call',namespace:'glidebridge',call_id:'c'+(++calls),name,arguments:JSON.stringify(args)});
const email={question:'Send the email?',options:['Yes','No'],multi:false};
const colors={question:'Which colors?',options:['A','B','C'],multi:true};
async function until(check,what){
  for(let i=0;i<2000;i++){if(check())return;await tick();}
  throw Error('Timed out: '+what);
}
// script(request, index) returns the provider result. Timers for hands-free questions are recorded, never real.
async function fixture(t,script){
  const root=mkdtempSync(join(tmpdir(),'glide-ask-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const adapter=demoAdapter(),requests=[],timers=[],logs=[];
  let voice;
  const a=new Assistant({root,emit:()=>{},windows:adapter.windows,
    provider:{...adapter.provider,run:async o=>{requests.push(o);return script(o,requests.length-1);}},
    voice:{async start(o){voice=o;o.onReady(o.culture);await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}));}},
    askTimer:(fn,ms)=>{const timer={fn,ms,cancelled:false};timers.push(timer);return ()=>{timer.cancelled=true;};}});
  a.diagnostics={record:e=>logs.push(e)};
  await a.connect();
  t.after(()=>a.stop({quiet:true}));
  return {a,root,requests,timers,logs,get voice(){return voice;}};
}
const tools=a=>a.history.recent().filter(e=>e.role==='tool');
const result=e=>JSON.parse(e.text.split('\n').slice(1).join('\n'));
const handsFree=async f=>{f.a.microphone('handsfree',{firstScreenshot:true});await tick();};
const phrases=logs=>logs.filter(e=>e.stage==='voice-turn').map(e=>e.phase);

test('ask and ask_close: strict schema, main assistant only',()=>{
  const main=toolset({worker:null,model:{images:false}}),worker=toolset({worker:{},model:{images:true}});
  assert.ok(['ask','ask_close'].every(n=>main[0].tools.some(t=>t.name===n)));
  assert.ok(main[0].tools.find(t=>t.name==='ask').description.includes('Never ask in plain text'));
  assert.deepEqual(decode(call('ask',email),main),email);
  assert.deepEqual(decode(call('ask_close',{id:'q3'}),main),{id:'q3'});
  for(const bad of [{...email,options:['Only']},{...email,options:['1','2','3','4','5','6','7']},{...email,options:['Yes','x'.repeat(61)]},
    {...email,options:['Yes','']},{...email,question:'x'.repeat(201)},{question:'Q?',options:['a','b']},{...email,multi:'yes'},{...email,extra:1},{...email,options:'Yes,No'}])
    assert.throws(()=>decode(call('ask',bad),main),/Invalid tool arguments/);
  assert.throws(()=>decode(call('ask_close',{id:'q'.repeat(21)}),main),/Invalid tool arguments/);
  for(const name of ['ask','ask_close'])assert.throws(()=>decode(call(name,name==='ask'?email:{id:'q1'}),worker),/Unavailable/);
});

test('chat mode: the turn waits; a click answers inside the same turn after strict index checks',async t=>{
  const f=await fixture(t,(_,i)=>i===0?{calls:[call('ask',email)]}:{text:'Sent.'});
  f.a.send('Write to Sam.');
  await until(()=>f.a.state.ask,'question shown');
  const {id}=f.a.state.ask;
  assert.deepEqual(f.a.snapshot().ask,{id,question:'Send the email?',options:['Yes','No'],multi:false});
  assert.equal(f.a.state.ask.expiresAt,undefined);assert.equal(f.timers.length,0,'chat mode has no timeout');
  for(const choices of [[],[0,1],[2],[-1],[0.5],['0'],'0',undefined])
    assert.throws(()=>f.a.answerAsk({id,choices}),/exactly one/);
  assert.throws(()=>f.a.answerAsk({id:'q99',choices:[0]}),/no longer open/);
  assert.throws(()=>f.a.answerAsk({id,choices:[0]},{widget:true}),/no longer open/,'the widget cannot answer a chat question');
  assert.deepEqual(f.a.answerAsk({id,choices:[1]}),{answered:true});
  await f.a.pending;
  assert.deepEqual(result(tools(f.a)[0]),{status:'answered',choices:['No'],via:'click'});
  assert.ok(tools(f.a)[0].text.startsWith('Question\n'));
  assert.equal(f.requests.length,2);assert.equal(f.a.state.ask,null);
  assert.equal(f.a.messages.at(-1).text,'Sent.');assert.equal(f.a.snapshot().timing.status,'completed');
  assert.throws(()=>f.a.answerAsk({id,choices:[0]}),/no longer open/);
});

test('chat mode multi: one or more distinct indexes, returned in option order',async t=>{
  const f=await fixture(t,(_,i)=>i===0?{calls:[call('ask',colors)]}:{text:'Ok.'});
  f.a.send('Pick colors.');
  await until(()=>f.a.state.ask,'question shown');
  const {id}=f.a.state.ask;
  for(const choices of [[],[0,0],[3],[0,1,2,0]])assert.throws(()=>f.a.answerAsk({id,choices}),/one or more/);
  f.a.answerAsk({id,choices:[2,0]});await f.a.pending;
  assert.deepEqual(result(tools(f.a)[0]).choices,['A','C']);
});

test('chat mode: typed text answers without steering, and the old frame cannot be used after the answer',async t=>{
  let frame;
  const f=await fixture(t,(o,i)=>{
    if(i===0)return {calls:[call('capture',{})]};
    if(i===1){frame=result(tools(f.a)[0]).frame;return {calls:[call('ask',email)]};}
    if(i===2)return {calls:[call('desktop_batch',{frame,steps:[{kind:'click',x:1,y:1}]})]};
    return {text:'Done.'};
  });
  f.a.send('Click it, then send.');
  await until(()=>f.a.state.ask,'question shown');
  const job=f.a.main;
  assert.deepEqual(f.a.send('  only the first one  '),{accepted:true,answered:true});
  assert.equal(f.a.queue.length,0);assert.equal(job.steered,false);assert.equal(job.control.signal.aborted,false);
  await f.a.pending;
  const [, asked, batch]=tools(f.a);
  assert.deepEqual(result(asked),{status:'answered',text:'only the first one',via:'text'});
  assert.match(batch.text,/Stale or missing frame/,'a fresh view is needed after the answer');
  assert.ok(!f.a.history.recent().some(e=>e.role==='user'&&e.text.includes('first one')),'the answer is not a new user message');
  assert.ok(f.requests[2].input.some(i=>i.type==='function_call_output'&&i.output.includes('only the first one')));
});

test('chat mode: Stop while waiting closes the question as interrupted',async t=>{
  const f=await fixture(t,()=>({calls:[call('ask',email)]}));
  f.a.send('Write to Sam.');
  await until(()=>f.a.state.ask,'question shown');
  f.a.stop();await f.a.pending;
  assert.equal(f.a.state.ask,null);assert.equal(f.a.main,null);assert.equal(f.requests.length,1);
  assert.equal(tools(f.a)[0].text,'Question\nInterrupted. The question was closed with no answer.');
});

test('a question must run alone in a response',async t=>{
  for(const extra of [call('powershell',{command:'Get-Date'}),call('ask_close',{id:'q1'})]){
    const f=await fixture(t,()=>({calls:[call('ask',email),extra]}));
    f.a.send('Write to Sam.');await f.a.pending;
    assert.match(f.a.state.notice,/A question must run on its own/);
    assert.equal(f.a.state.ask,null);assert.equal(tools(f.a).length,0);
  }
});

test('hands-free: ask returns at once; a widget click becomes a new hands-free message',async t=>{
  const f=await fixture(t,(_,i)=>i===0?{calls:[call('ask',email)]}:{text:i===1?'Send the email?':'Sent.'});
  await handsFree(f);
  f.voice.onText('Glide, write to Sam.');await f.a.pending;
  assert.deepEqual(result(tools(f.a)[0]),{status:'shown',id:'q1',openForSec:60});
  assert.equal(f.a.main,null,'the turn ended');
  assert.equal(f.a.state.ask.id,'q1');assert.ok(f.a.state.ask.expiresAt>Date.now());
  assert.equal(f.timers.length,1);assert.equal(f.timers[0].ms,60000);
  assert.ok(phrases(f.logs).includes('ask-shown'));
  assert.throws(()=>f.a.answerAsk({id:'q1',choices:[0,1]},{widget:true}),/exactly one/);
  f.a.answerAsk({id:'q1',choices:[0]},{widget:true});
  assert.equal(f.a.state.ask,null);assert.equal(f.timers[0].cancelled,true);
  await f.a.pending;
  const answer=f.a.history.recent().filter(e=>e.role==='user').at(-1);
  assert.equal(answer.text,'Answer to q1 ("Send the email?"): Yes');
  assert.equal(answer.origin,'hands-free');assert.equal(answer.via,'click');
  const input=f.requests[2].input;
  assert.ok(input.some(i=>i.role==='user'&&i.content==='[Glidebridge: hands-free answer the user clicked in the widget.]\n'+answer.text));
  assert.ok(input.some(i=>i.role==='developer'&&i.content===modeNote(true)));
  assert.ok(phrases(f.logs).includes('ask-answered'));
  assert.equal(f.a.messages.at(-1).text,'Sent.');
});

test('hands-free: a spoken option number answers on this PC, marked via voice, and survives a reload',async t=>{
  const f=await fixture(t,(_,i)=>i===0?{calls:[call('ask',email)]}:{text:i===1?'Send the email?':'Sent.'});
  await handsFree(f);
  f.voice.onText('Glide, write to Sam.');await f.a.pending;
  assert.equal(f.a.state.ask.id,'q1');
  f.voice.onText('Two.');
  assert.equal(f.a.state.ask,null);assert.equal(f.timers[0].cancelled,true);
  await f.a.pending;
  const answer=f.a.history.recent().filter(e=>e.role==='user').at(-1);
  assert.equal(answer.text,'Answer to q1 ("Send the email?"): No');
  assert.equal(answer.origin,'hands-free');assert.equal(answer.via,'voice');
  assert.ok(f.requests[2].input.some(i=>i.role==='user'&&i.content===
    '[Glidebridge: hands-free answer the user said as an option number or name; matched on this PC from unreviewed speech.]\n'+answer.text));
  assert.ok(phrases(f.logs).includes('ask-answered'));
  const reloaded=new History(join(f.root,'history')).recent().find(e=>e.id===answer.id);
  assert.equal(reloaded.via,'voice','history keeps via after a reload');
});

test('hands-free: other speech, or a number after the question closed, goes to the model as words',async t=>{
  const f=await fixture(t,(_,i)=>i===0?{calls:[call('ask',email)]}:{text:'Ok.'});
  await handsFree(f);
  f.voice.onText('Glide, write to Sam.');await f.a.pending;
  f.voice.onText('Two more please');await f.a.pending;
  const said=()=>f.a.history.recent().filter(e=>e.role==='user').at(-1);
  assert.equal(said().text,'Two more please');assert.equal(said().via,undefined);
  assert.equal(f.a.state.ask.id,'q1','the question stays open');assert.equal(f.timers[0].cancelled,false);
  f.timers[0].fn();
  assert.equal(f.a.state.ask,null);
  f.voice.onText('two');await f.a.pending;
  assert.equal(said().text,'two');assert.equal(said().via,undefined);
});

test('hands-free multi: "one and three" answers with both options',async t=>{
  const f=await fixture(t,(_,i)=>i===0?{calls:[call('ask',colors)]}:{text:'Ok.'});
  await handsFree(f);
  f.voice.onText('Glide, pick colors.');await f.a.pending;
  f.voice.onText('one and three');await f.a.pending;
  const answer=f.a.history.recent().filter(e=>e.role==='user').at(-1);
  assert.equal(answer.text,'Answer to q1 ("Which colors?"): A, C');assert.equal(answer.via,'voice');
  assert.equal(f.a.state.ask,null);
});

test('hands-free: ask_close, replacement by a new ask, 60 s expiry and Stop all close the question',async t=>{
  const plan=[{calls:[call('ask',email)]},{text:'Send it?'},
    {calls:[call('ask_close',{id:'q1'})]},{calls:[call('ask_close',{id:'q1'})]},{text:'Sent.'},
    {calls:[call('ask',email)]},{text:'Send it?'},{calls:[call('ask',colors)]},{text:'Which colors?'},
    {text:'Ok.'},{calls:[call('ask',email)]},{text:'Send it?'}];
  const f=await fixture(t,(_,i)=>plan[i]??{text:'Ok.'});
  await handsFree(f);
  f.voice.onText('Glide, write to Sam.');await f.a.pending;
  f.voice.onText('Yes, send it.');await f.a.pending;
  const closes=tools(f.a).filter(e=>e.text.startsWith('Close question\n')).map(result);
  assert.deepEqual(closes,[{closed:true},{closed:false,reason:'not-open'}]);
  assert.equal(f.a.state.ask,null);assert.equal(f.timers[0].cancelled,true);
  // A new ask replaces the open one.
  f.voice.onText('Glide, write to Ann.');await f.a.pending;
  f.voice.onText('Glide, and pick colors.');await f.a.pending;
  assert.equal(f.a.state.ask.id,'q3');assert.equal(f.a.state.ask.multi,true);
  assert.equal(f.timers[1].cancelled,true);assert.equal(f.timers[2].cancelled,false);
  f.timers[1].fn();
  assert.equal(f.a.state.ask.id,'q3','an old timer never closes a newer question');
  // 60 s pass: closed, with a hidden event the model sees next turn.
  f.timers[2].fn();
  assert.equal(f.a.state.ask,null);
  const expired=f.a.history.recent().at(-1);
  assert.deepEqual([expired.role,expired.text,expired.hidden],['system','Question q3 closed with no answer.',true]);
  assert.ok(!f.a.messages.some(m=>m.text.includes('closed with no answer')));
  f.voice.onText('Glide, what now?');await f.a.pending;
  assert.ok(JSON.stringify(f.requests.at(-1).input).includes('Question q3 closed with no answer.'));
  // Stop (end of hands-free) closes an open question.
  const before=f.timers.length;
  f.voice.onText('Glide, one more.');await f.a.pending;
  assert.equal(f.a.state.ask.id,'q4');
  f.a.stop();
  assert.equal(f.a.state.ask,null);assert.equal(f.timers[before].cancelled,true);
  assert.throws(()=>f.a.answerAsk({id:'q4',choices:[0]},{widget:true}),/no longer open/);
});
