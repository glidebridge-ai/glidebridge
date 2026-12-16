import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,existsSync,linkSync,mkdirSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RequestTrace} from '../app/trace.mjs';

const payload={model:'gpt-6.3-astra',stream:true,store:false,instructions:'system-visible',
  input:[{role:'user',content:[{type:'input_text',text:'hello-visible'},
    {type:'input_image',image_url:'data:image/png;base64,private-pixels'}]},
  {type:'function_call',call_id:'internal-id',name:'work',arguments:'{"mode":"public","password":"private-password","path":"private-path"}'},
  {type:'function_call_output',call_id:'internal-id',output:'private-tool-return'}],
  tools:[{type:'namespace',name:'glidebridge',tools:[{name:'work',type:'function',description:'description-visible'}]}],
  unknown:'private-unknown'};
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'glide-trace-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let now=0;
  const opts={dir:join(root,'trace'),now:()=>now};
  const trace=new RequestTrace(opts);
  t.after(()=>trace.clear());
  return {trace,root,opts,clock:x=>now=x};
}
const raw=t=>readFileSync(t.path,'utf8');
const rows=t=>raw(t).trim().split('\n').map(JSON.parse);
test('prefix diagnostic compares only main requests, separates schema changes and marks hidden gaps',t=>{
  const {trace}=fixture(t),sessionId='current',route='siwc-http-v1';
  trace.start({sessionId});
  const send=(value,requestKind='chat')=>trace.begin(value,{sessionId,route,requestKind})();
  send(payload);
  send({...payload,input:[]},'worker');
  send({...payload,input:[...payload.input,{role:'user',content:'one more'}]},'follow-up');
  send({...payload,tools:[],input:[payload.input[0],{role:'user',content:'change'}]});
  const input=Array.from({length:600},(_,index)=>({role:'user',content:'sample '+index}));
  send({...payload,input});send({...payload,input});
  const requests=rows(trace).filter(r=>r.event==='request');
  assert.equal(requests[1].prefix,undefined);
  assert.deepEqual(requests[2].prefix,{previousCall:1,sharedItems:3,change:'appended',
    modelMatches:true,routeMatches:true,toolsMatch:true,instructionsMatch:true});
  assert.equal(requests[3].prefix.change,'changed');
  assert.equal(requests[3].prefix.firstDifferentIndex,1);
  assert.equal(requests[3].prefix.toolsMatch,false);
  assert.equal(requests[5].prefix.change,'incomplete');
  assert.equal(requests[5].prefix.sharedItems,256);
  assert.doesNotMatch(raw(trace),/one more|private|sample 20/);
});

test('local trace off by default, session scoped and paired; metadata never contains visible text',t=>{
  const {trace}=fixture(t);
  assert.equal(trace.begin(payload,{sessionId:'current'}),undefined);
  assert.equal(existsSync(trace.path),false);
  trace.start({sessionId:'current'});
  assert.equal(trace.begin(payload,{sessionId:'other'}),undefined);
  trace.begin(payload,{sessionId:'current',requestKind:'worker'})({
    input_tokens:123,output_tokens:7,input_tokens_details:{cached_tokens:0,cache_write_tokens:25}});
  const [request,response]=rows(trace);
  assert.equal(request.call,response.call);
  assert.equal(response.usage.input_tokens_details.cached_tokens,0);
  assert.equal(response.usage.input_tokens_details.cache_write_tokens,25);
  assert.deepEqual(request.input.map(x=>x.type??x.role),['user','function_call','function_call_output']);
  assert.doesNotMatch(raw(trace),/visible|private|internal-id|current/);
});
test('detailed capture redacts payload and stable item digests change between traces',t=>{
  const {trace,opts,clock}=fixture(t);
  trace.start({sessionId:'current',mode:'detailed'});
  trace.begin(payload,{sessionId:'current'})();
  trace.begin(payload,{sessionId:'current'})();
  const r=rows(trace);
  assert.equal(r[0].input[0].digest,r[2].input[0].digest);
  assert.match(raw(trace),/hello-visible|description-visible/);
  assert.match(raw(trace),/"password":"\[redacted\]"/);
  assert.doesNotMatch(raw(trace),/private|internal-id/);
  trace.stop();
  assert.ok(trace.status().hasFile);
  trace.start({sessionId:'current'});
  trace.begin(payload,{sessionId:'current'})();
  assert.notEqual(rows(trace)[0].input[0].digest,r[0].input[0].digest);
  trace.stop();
  clock(600001);
  assert.equal(trace.status().hasFile,false);
  trace.start({sessionId:'current'});
  new RequestTrace(opts);
  assert.equal(existsSync(trace.path),false);
});
test('trace never follows redirected files or exceeds event limit',t=>{
  const {trace,root}=fixture(t);
  trace.start({sessionId:'current'});
  for(let i=0;i<110;i++)trace.begin(payload,{sessionId:'current'})?.();
  assert.equal(trace.stop().capped,true);
  assert.equal(rows(trace).length,199);
  assert.ok(Buffer.byteLength(raw(trace))<=trace.status().maxBytes);
  trace.clear();
  const target=join(root,'target');
  writeFileSync(target,'preserve');
  // Test safe redirects without requiring Windows Developer Mode.
  if(process.platform==='win32')linkSync(target,trace.path);
  else symlinkSync(target,trace.path,'file');
  assert.throws(()=>trace.start({sessionId:'current'}));
  assert.equal(readFileSync(target,'utf8'),'preserve');
  const foreign=join(root,'foreign'),alias=join(root,'alias');
  mkdirSync(foreign);
  writeFileSync(join(foreign,'request-trace.jsonl'),'do not overwrite');
  symlinkSync(foreign,alias,process.platform==='win32'?'junction':'dir');
  const redirected=new RequestTrace({dir:alias});
  assert.throws(()=>redirected.start({sessionId:'current'}));
  assert.equal(readFileSync(join(foreign,'request-trace.jsonl'),'utf8'),'do not overwrite');
});

test('detailed text omits all flattened untrusted inputs',t=>{
  const {trace}=fixture(t);
  trace.start({sessionId:'current',mode:'detailed'});
  trace.begin({...payload,input:['chat archive','prior summary','tool shell','user-selected image'].map(x=>({
    role:'user',content:'UNTRUSTED_DATA '+x+' private-flattened'}))},
  {sessionId:'current',route:'offline'})(null);
  const [req,res]=rows(trace);
  assert.equal(req.route,'offline');
  assert.ok(req.input.every(x=>x.content.textOmitted));
  assert.equal(res.usage,null);
  assert.doesNotMatch(raw(trace),/private-flattened/);
});

test('an active capture does not write to a replacement file or recreate an unlinked path',t=>{
  const {trace}=fixture(t);
  trace.start({sessionId:'current'});
  const finish=trace.begin(payload,{sessionId:'current'});
  rmSync(trace.path);
  finish(null);
  assert.equal(existsSync(trace.path),false);
  writeFileSync(trace.path,'replacement');
  assert.equal(trace.begin(payload,{sessionId:'current'}),undefined);
  assert.equal(raw(trace),'replacement');
  trace.stop();
  assert.equal(raw(trace),'replacement');
});

test('capture reserves completion events for admitted requests at cap',t=>{
  const {trace}=fixture(t);
  trace.start({sessionId:'current'});
  const finish=[];
  for(let i=0;i<110;i++){
    const complete=trace.begin(payload,{sessionId:'current'});
    if(complete)finish.push(complete);
  }
  assert.equal(finish.length,99);
  assert.equal(trace.status().capped,true);
  for(const complete of finish.reverse()){complete(null);complete(null);}
  assert.equal(rows(trace).length,199);
  assert.equal(rows(trace).filter(r=>r.event==='completed').length,99);
});

test('long requests retain indexed tail and distinguish a tail-only change',t=>{
  const {trace,clock}=fixture(t);
  trace.start({sessionId:'current'});
  const input=Array.from({length:225},(_,i)=>({role:'user',content:'private-'+i}));
  trace.begin({...payload,input},{sessionId:'current'})?.(null);
  input[224]={role:'user',content:'privateChanged'};
  trace.begin({...payload,input},{sessionId:'current'})?.(null);
  const [a,,b]=rows(trace);
  assert.equal(a.inputOmitted,65);
  assert.equal(a.fingerprintOmitted,0);
  assert.equal(a.input.at(-1).index,224);
  assert.deepEqual(a.inputFingerprints.slice(0,224),b.inputFingerprints.slice(0,224));
  assert.notEqual(a.inputFingerprints[224].digest,b.inputFingerprints[224].digest);
  assert.doesNotMatch(raw(trace),/private/);
  clock(42);
  assert.equal(trace.stop().endedAt,42);
  assert.equal(rows(trace).at(-1).reason,'user-stop');
  clock(600001);
  assert.equal(trace.status().endReason,'timeout');
  assert.equal(trace.status().hasFile,false);
});
