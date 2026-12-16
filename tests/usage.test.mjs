import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {UsageLedger} from '../app/usage.mjs';

const usage={input_tokens:12,output_tokens:0,input_tokens_details:{cached_tokens:3}};
function record(ledger,requestId,raw=usage,sessionId='chat'){
  return ledger.record({sessionId,requestId,usage:raw});
}
test('only observed fields, zero vs unknown, mixed coverage, scoped hour',()=>{
  const l=new UsageLedger();
  record(l,'one');
  const first=l.snapshot('chat').session;
  assert.equal(first.input,12);
  assert.equal(first.output,0);
  assert.equal(first.cacheRead,3);
  assert.equal(first.cacheWrite,null);
  record(l,'two',{input_tokens:5,input_tokens_details:{cache_write_tokens:4}});
  record(l,'three',null);
  record(l,'four',{input_tokens:-1,output_tokens:'9',total_tokens:9});
  record(l,'one',usage,'elsewhere');
  const {hour,session}=l.snapshot('chat');
  assert.deepEqual(hour,session);
  assert.deepEqual(session,{requests:4,input:17,output:0,cacheRead:3,cacheWrite:4,
    reported:{input:2,output:1,cacheRead:1,cacheWrite:1},partial:true,incomplete:false});
});
test('restart, replay, privacy, legacy and exact hour boundary',t=>{
  const dir=mkdtempSync(join(tmpdir(),'usage-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let clock=0;
  const file=join(dir,'usage.json'),opts={file,now:()=>clock};
  const l=new UsageLedger(opts);
  const full={...usage,input_tokens_details:{cached_tokens:3,cache_write_tokens:2},content:'private-content'};
  l.markPreexisting('private-chat');
  record(l,'private-summary',full,'private-chat');
  assert.doesNotMatch(readFileSync(file,'utf8'),/private/);
  const next=new UsageLedger(opts);
  assert.equal(record(next,'private-summary',full,'private-chat'),false);
  assert.equal(next.snapshot('private-chat').hour.incomplete,true);
  clock=1;
  next.markPreexisting('private-chat');
  record(next,'second',full,'private-chat');
  clock=3600000;
  const {session,hour}=next.snapshot('private-chat');
  assert.equal(hour.partial,false);
  assert.equal(hour.requests,1);
  assert.equal(session.requests,2);
  assert.equal(session.incomplete,true);
  assert.equal(record(next,'private-summary',full,'private-chat'),false);
});
test('saturation preserves lifetime totals and exposes rolling truncation',()=>{
  let clock=0;
  const l=new UsageLedger({now:()=>clock});
  for(let i=0;i<4100;i++) record(l,String(i));
  assert.equal(record(l,'4099'),false);
  const {session,hour}=l.snapshot('chat');
  assert.equal(session.input,4100*12);
  assert.equal(session.incomplete,false);
  assert.equal(hour.requests,4096);
  assert.equal(hour.incomplete,true);
  clock=3600000;
  assert.equal(l.snapshot('chat').hour.incomplete,false);
});

test('message scopes persist and late workers stay on originating turns',t=>{
  const dir=mkdtempSync(join(tmpdir(),'usage-message-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const opts={file:join(dir,'usage.json')};
  const paid={...usage,input_tokens_details:{cached_tokens:0,cache_write_tokens:0}};
  const l=new UsageLedger(opts);
  const put=(ledger,requestId,messageId,raw=paid)=>ledger.record({sessionId:'chat',requestId,messageId,usage:raw});
  put(l,'parent','old');
  put(l,'steered','latest');
  put(l,'unattributed');
  const next=new UsageLedger(opts);
  put(next,'late-worker','old',usage);
  assert.equal(put(next,'late-worker','latest'),false);
  const latest=next.snapshot('chat',{messageId:'latest'});
  assert.equal(latest.message.requests,1);
  assert.equal(latest.message.cacheRead,0);
  assert.equal(latest.message.cacheWrite,0);
  assert.equal(latest.message.partial,false);
  assert.equal(latest.session.requests,4);
  assert.equal(latest.hour.requests,4);
  const old=next.snapshot('chat',{messageId:'old'}).message;
  assert.equal(old.requests,2);
  assert.equal(old.cacheWrite,0);
  assert.equal(old.reported.cacheWrite,1);
  assert.equal(old.partial,true);
  assert.equal(next.snapshot('chat',{messageId:'historical',messagePreexisting:true}).message.incomplete,true);
  assert.equal(next.snapshot('chat').message.input,null);
});

test('message aggregates are bounded and a late receipt cannot erase uncertainty',()=>{
  const l=new UsageLedger();
  for(let i=0;i<257;i++) l.record({sessionId:'chat',requestId:'a'+i,messageId:'m'+i,usage});
  assert.equal(l.snapshot('chat',{messageId:'m0'}).message.incomplete,true);
  l.record({sessionId:'chat',requestId:'late',messageId:'m0',usage});
  const old=l.snapshot('chat',{messageId:'m0'}).message;
  assert.equal(old.requests,1);
  assert.equal(old.incomplete,true);
  assert.equal(l.snapshot('chat',{messageId:'m256'}).message.requests,1);
});
