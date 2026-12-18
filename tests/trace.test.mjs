import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,existsSync,linkSync,mkdirSync,symlinkSync,writeFileSync,statSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {RequestTrace} from '../app/trace.mjs';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';

// The request trace is one On/Off switch: On records every chat (redacted text), with no timer, until it is turned off.
const payload={model:'gpt-6.3-astra',stream:true,store:false,instructions:'system-visible',
  input:[{role:'user',content:[{type:'input_text',text:'hello-visible'},
    {type:'input_image',image_url:'data:image/png;base64,private-pixels'}]},
  {type:'function_call',call_id:'internal-id',name:'work',arguments:'{"mode":"public","password":"private-password","path":"private-path"}'},
  {type:'function_call_output',call_id:'internal-id',output:'private-tool-return'}],
  tools:[{type:'namespace',name:'glidebridge',tools:[{name:'work',type:'function',description:'description-visible'}]}],
  unknown:'private-unknown'};
const chat='0b7d1c2e-1111-4222-8333-444455556666', other='9f8e7d6c-aaaa-4bbb-8ccc-ddddeeeeffff';
function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'glide-trace-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let now=0;
  const trace=new RequestTrace({dir:join(root,'trace'),now:()=>now});
  return {trace,root,clock:x=>now=x};
}
const raw=path=>readFileSync(path,'utf8');
const rows=path=>raw(path).trim().split('\n').map(JSON.parse);

test('off records nothing; on records request and completed rows with the chat ID; off ends it and keeps the file',t=>{
  const {trace}=fixture(t);
  assert.equal(trace.status().on,false);
  assert.equal(trace.begin(payload,{sessionId:chat}),undefined);
  assert.equal(existsSync(trace.path),false);
  for(const bad of ['yes',1,null,undefined])assert.throws(()=>trace.set(bad),/Invalid toggle/);
  trace.set(true);
  trace.begin(payload,{sessionId:chat,requestKind:'worker',route:'siwc-http-v1'})({
    input_tokens:123,output_tokens:7,input_tokens_details:{cached_tokens:0,cache_write_tokens:25}});
  const late=trace.begin(payload,{sessionId:other});
  trace.set(false);
  late(null); // Off: nothing more is written, not even a late completion.
  assert.equal(trace.begin(payload,{sessionId:chat}),undefined);
  const r=rows(trace.path);
  assert.deepEqual(r.map(x=>x.event),['trace-start','request','completed','request','trace-end']);
  const [start,request,completed,second]=r;
  assert.match(start.period,/^[0-9a-f]{8}$/);
  assert.ok(r.every(x=>x.period===start.period));
  assert.equal(request.chat,chat);assert.equal(second.chat,other);
  assert.equal(request.call,completed.call);assert.equal(second.call,request.call+1);
  assert.equal(request.route,'siwc-http-v1');assert.equal(request.requestKind,'worker');
  assert.equal(completed.usage.input_tokens_details.cached_tokens,0);
  assert.equal(completed.usage.input_tokens_details.cache_write_tokens,25);
  assert.deepEqual(trace.status(),{on:false,hasFile:true,bytes:statSync(trace.path).size,maxBytes:512*1024,period:start.period,writeFailed:false});
});

test('on records everything with the same redaction: text, tool arguments and schemas; secrets, media, tool output and untrusted data are hidden',t=>{
  const {trace}=fixture(t);
  trace.set(true);
  trace.begin({...payload,input:[...payload.input,{role:'user',content:'open C:\\Users\\me\\private-notes.txt'}]},{sessionId:chat})();
  trace.begin({...payload,input:['chat archive','prior summary','tool shell','user-selected image'].map(x=>({
    role:'user',content:'UNTRUSTED_DATA '+x+' private-flattened'}))},{sessionId:chat,route:'offline'})(null);
  const text=raw(trace.path);
  for(const visible of [/hello-visible/,/description-visible/,/system-visible/,/"mode":"public"/,/\[path omitted\]/])assert.match(text,visible);
  assert.match(text,/"password":"\[redacted\]"/);
  assert.doesNotMatch(text,/private|internal-id/);
  const [,flat]=rows(trace.path).filter(r=>r.event==='request');
  assert.equal(flat.route,'offline');
  assert.ok(flat.input.every(x=>x.content.textOmitted));
});

test('no timer and no event cap: a clock days ahead and many requests still record',t=>{
  const {trace,clock}=fixture(t);
  trace.set(true);
  clock(10*24*3600_000);
  for(let i=0;i<150;i++)trace.begin({...payload,tools:[]},{sessionId:chat})?.(null);
  assert.equal(trace.status().on,true);
  const all=[...(existsSync(trace.previousPath)?rows(trace.previousPath):[]),...rows(trace.path)];
  assert.equal(all.filter(x=>x.event==='completed').length,150);
  assert.equal(all.filter(x=>x.event==='request').at(-1).call,150);
});

test('rolls at 512 KiB to the previous file, replaces the old previous file, and pairs a completion across a roll',t=>{
  const {trace}=fixture(t);
  trace.set(true);
  const words='word '.repeat(1600);
  const send=()=>trace.begin({...payload,instructions:words},{sessionId:chat});
  const open=send();
  let n=0;
  while(!existsSync(trace.previousPath)&&n++<500)send()?.(null);
  assert.ok(existsSync(trace.previousPath),'rolled');
  assert.equal(rows(trace.previousPath)[0].event,'trace-start');
  open(null);
  assert.ok(rows(trace.previousPath).some(r=>r.event==='request'&&r.call===1));
  assert.ok(rows(trace.path).some(r=>r.event==='completed'&&r.call===1),'the completion lands in the new file');
  while(rows(trace.previousPath)[0].event==='trace-start'&&n++<1000)send()?.(null);
  const replaced=rows(trace.previousPath)[0];
  assert.ok(n<1000&&replaced.event==='request'&&replaced.call>1,'the old previous file was replaced');
  for(const path of [trace.path,trace.previousPath])assert.ok(statSync(path).size<=512*1024);
  const calls=[...rows(trace.previousPath),...rows(trace.path)].filter(r=>r.event==='request').map(r=>r.call);
  assert.ok(calls.every((c,i)=>!i||c===calls[i-1]+1),'call numbers keep counting across rolls');
  assert.equal(trace.status().on,true);
});

test('clear deletes both files; while on, recording goes on in a new file',t=>{
  const {trace}=fixture(t);
  trace.set(true);
  writeFileSync(trace.previousPath,'{"old":true}\n');
  trace.begin(payload,{sessionId:chat})(null);
  assert.equal(trace.status().hasFile,true);
  trace.clear();
  assert.equal(existsSync(trace.previousPath),false);
  assert.deepEqual(rows(trace.path).map(r=>r.event),['trace-start']);
  trace.set(false);trace.clear();
  assert.equal(existsSync(trace.path),false);
  assert.equal(trace.status().hasFile,false);
  assert.equal(trace.file(),null);
});

test('files stay across app runs; each run is a new key period, so digests compare only within one period',t=>{
  const {trace,root}=fixture(t);
  trace.set(true);
  trace.begin(payload,{sessionId:chat})();
  trace.begin(payload,{sessionId:chat})();
  const next=new RequestTrace({dir:join(root,'trace')});
  assert.equal(existsSync(trace.path),true,'a new run does not delete the trace');
  next.set(true);
  next.begin(payload,{sessionId:chat})();
  const r=rows(trace.path).filter(x=>x.event==='request');
  assert.equal(r[0].input[0].digest,r[1].input[0].digest,'same period: same digest');
  assert.notEqual(r[2].period,r[0].period);
  assert.notEqual(r[2].input[0].digest,r[0].input[0].digest,'new period: new key');
  assert.equal(rows(trace.path).filter(x=>x.event==='trace-start').length,2);
  assert.doesNotMatch(raw(trace.path),new RegExp(trace.key.toString('hex')),'the key is never written');
});

test('prefix compares main requests per chat, separates schema changes and marks hidden gaps',t=>{
  const {trace}=fixture(t),route='siwc-http-v1';
  trace.set(true);
  const send=(value,requestKind='chat',sessionId=chat)=>trace.begin(value,{sessionId,route,requestKind})();
  send(payload);
  send({...payload,input:[]},'worker');
  send({...payload,input:[{role:'user',content:'another chat'}]},'chat',other);
  send({...payload,input:[...payload.input,{role:'user',content:'one more'}]},'follow-up');
  send({...payload,tools:[],input:[payload.input[0],{role:'user',content:'change'}]});
  const input=Array.from({length:600},(_,index)=>({role:'user',content:'sample '+index}));
  send({...payload,input});send({...payload,input});
  const requests=rows(trace.path).filter(r=>r.event==='request');
  assert.equal(requests[1].prefix,undefined);
  assert.equal(requests[2].prefix,undefined,'another chat has its own baseline');
  assert.deepEqual(requests[3].prefix,{previousCall:1,sharedItems:3,change:'appended',
    modelMatches:true,routeMatches:true,toolsMatch:true,instructionsMatch:true});
  assert.equal(requests[4].prefix.change,'changed');
  assert.equal(requests[4].prefix.firstDifferentIndex,1);
  assert.equal(requests[4].prefix.toolsMatch,false);
  assert.equal(requests[6].prefix.change,'incomplete');
  assert.equal(requests[6].prefix.sharedItems,256);
});

test('long requests retain indexed tail and distinguish a tail-only change',t=>{
  const {trace}=fixture(t);
  trace.set(true);
  const input=Array.from({length:225},(_,i)=>({role:'user',content:'item-'+i}));
  trace.begin({...payload,input},{sessionId:chat})?.(null);
  input[224]={role:'user',content:'itemChanged'};
  trace.begin({...payload,input},{sessionId:chat})?.(null);
  const [a,b]=rows(trace.path).filter(r=>r.event==='request');
  assert.equal(a.inputOmitted,65);
  assert.equal(a.fingerprintOmitted,0);
  assert.equal(a.input.at(-1).index,224);
  assert.deepEqual(a.inputFingerprints.slice(0,224),b.inputFingerprints.slice(0,224));
  assert.notEqual(a.inputFingerprints[224].digest,b.inputFingerprints[224].digest);
});

test('trace never writes through a link or a redirected folder; a deleted file is started again',t=>{
  const {trace,root}=fixture(t);
  trace.set(true);
  rmSync(trace.path);
  trace.begin(payload,{sessionId:chat})(null);
  assert.deepEqual(rows(trace.path).map(r=>r.event),['request','completed']);
  trace.set(false);trace.clear();
  const target=join(root,'target');
  writeFileSync(target,'preserve');
  // Test safe redirects without requiring Windows Developer Mode.
  if(process.platform==='win32')linkSync(target,trace.path);
  else symlinkSync(target,trace.path,'file');
  trace.set(true);
  assert.equal(trace.begin(payload,{sessionId:chat}),undefined);
  assert.equal(trace.status().writeFailed,true);
  assert.equal(trace.status().hasFile,false,'an unsafe file is not offered');
  assert.equal(readFileSync(target,'utf8'),'preserve');
  const foreign=join(root,'foreign'),alias=join(root,'alias');
  mkdirSync(foreign);
  writeFileSync(join(foreign,'request-trace.jsonl'),'do not overwrite');
  symlinkSync(foreign,alias,process.platform==='win32'?'junction':'dir');
  const redirected=new RequestTrace({dir:alias});
  assert.throws(()=>redirected.set(true));
  assert.equal(redirected.begin(payload,{sessionId:chat}),undefined);
  assert.equal(readFileSync(join(foreign,'request-trace.jsonl'),'utf8'),'do not overwrite');
});

test('requestTrace preference: off by default, a boolean only, stored only when on, read back',t=>{
  const root=mkdtempSync(join(tmpdir(),'gb-trace-pref-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const make=()=>{const fake=demoAdapter();return new Assistant({root,provider:fake.provider,windows:fake.windows,emit:()=>{}});};
  const saved=a=>JSON.parse(readFileSync(a.settingsPath,'utf8'));
  const a=make();
  assert.equal(a.snapshot().requestTrace,false);
  for(const bad of ['yes',1,null,undefined])assert.throws(()=>a.setRequestTrace(bad),/Invalid toggle/);
  a.setRequestTrace(true);
  assert.equal(saved(a).requestTrace,true);
  assert.equal(make().state.requestTrace,true);
  a.setRequestTrace(false);
  assert.equal('requestTrace' in saved(a),false);
  writeFileSync(a.settingsPath,JSON.stringify({...saved(a),requestTrace:'true'}));
  assert.equal(make().state.requestTrace,false,'only exactly true turns it on');
});

test('main: one traceSet switch, applied at start, no delete on chat change or quit, not for the widget',()=>{
  const main=readFileSync(new URL('../app/main.mjs',import.meta.url),'utf8').replace(/\r\n/g,'\n');
  assert.match(main,/case 'traceSet':\{\n(?:\s*\/\/[^\n]*\n)*\s*if\(typeof p\.on!=='boolean'\)throw Error\('Invalid toggle\.'\);\n\s*trace\.set\(p\.on\);assistant\.setRequestTrace\(p\.on\);return trace\.status\(\);/);
  assert.match(main,/assistant=newAssistant\(\);\n(?:\s*\/\/[^\n]*\n)*\s*protectWindows\(\);\n(?:\s*\/\/[^\n]*\n)*\s*try\{trace\.set\(assistant\.state\.requestTrace\);\}/);
  assert.match(main,/case 'traceClear':\{\n\s*if\(p\.confirmed!==true\)throw Error/);
  assert.doesNotMatch(main,/trace\??\.(clear|stop|start)\('|traceStart|traceStop/);
  const widget=main.slice(main.indexOf('if(fromWidget){'),main.indexOf('if(ev.sender!==w.webContents'));
  assert.doesNotMatch(widget,/trace/);
  assert.doesNotMatch(main.match(/const deviceAllowedWhileChecking=[^\n]*/)[0],/trace/);
});
