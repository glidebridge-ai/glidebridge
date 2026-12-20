import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,readdirSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Diagnostics} from '../app/diag.mjs';
import {briefTitle} from '../app/sessions.mjs';

test('titles are local, meaningful, bounded and fall back for sensitive lines',()=>{
  assert.equal(briefTitle('Hi, could you summarize these notes?\nMore'), 'Summarize these notes');
  assert.equal(briefTitle('این متن را خلاصه کن'), 'این متن را خلاصه کن');
  assert.ok(Array.from(briefTitle('explain this concept with a real-world architecture example')).length<=50);
  for(const value of [null,'','export API_KEY=some-credential','sk-abc123def456ghi789','mail@example.com','open C:\\Users\\private','https://example.com','Here is my passphrase: something','123456789','\u202eSpoof'])
    assert.equal(briefTitle(value),'New chat');
});
test('rotates twice and cannot serialize unrecognized or extra values',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-diag-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const diag=new Diagnostics({dir,maxBytes:240});
  for(let i=0;i<50;i++)diag.record({stage:'provider-error',code:'timeout',retryable:true,status:503});
  diag.record({stage:'a-secret-value',code:'my-password',status:'token',retryable:{},text:'my-private-message'});
  assert.deepEqual(readdirSync(dir).sort(),['diagnostics.jsonl','diagnostics.previous.jsonl']);
  for(const name of readdirSync(dir)){
    const data=readFileSync(join(dir,name),'utf8');
    assert.ok(Buffer.byteLength(data)<=240);
    assert.doesNotMatch(data,/secret|password|token|message/);
    for(const line of data.trim().split('\n'))assert.ok(JSON.parse(line).at.endsWith('Z'));
  }
  assert.equal(JSON.parse(readFileSync(diag.path,'utf8').trim().split('\n').at(-1)).stage,'unknown');
  assert.doesNotThrow(()=>diag.record({get code(){throw Error('untrusted');}}));
});
test('a failed desktop batch keeps its allowlisted code',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-diag-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const diag=new Diagnostics({dir});
  for(const code of ['failed','user-active','interrupted'])diag.record({stage:'desktop-batch',code});
  const lines=readFileSync(diag.path,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map(l=>[l.stage,l.code]),[['desktop-batch','failed'],['desktop-batch','user-active'],['desktop-batch','interrupted']]);
});
test('blocked or redirected diagnostic storage never alters app state',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-diag-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const target=join(dir,'target');
  writeFileSync(target,'preserve');
  const diag=new Diagnostics({dir:target});
  assert.doesNotThrow(()=>diag.record({stage:'app-start'}));
  assert.equal(readFileSync(target,'utf8'),'preserve');
  const real=new Diagnostics({dir:join(dir,'real')});
  real.record({stage:'app-start'});
  symlinkSync(join(dir,'real'),join(dir,'linked'),'junction');
  const linked=new Diagnostics({dir:join(dir,'linked')});
  const original=readFileSync(real.path,'utf8');
  linked.record({stage:'app-start'});
  assert.equal(readFileSync(real.path,'utf8'),original);
});

test('capture diagnostics keep only bounded image size and encode time',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-capture-diag-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const diag=new Diagnostics({dir});
  diag.record({stage:'desktop-capture',imageBytes:183402,encodeMs:21,dataUrl:'data:image/jpeg;base64,secret'});
  diag.record({stage:'desktop-capture',imageBytes:-1,encodeMs:'21'});
  diag.record({stage:'powershell',imageBytes:5,encodeMs:5});
  const [first,second,third]=readFileSync(diag.path,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(Object.keys(first),['at','stage','imageBytes','encodeMs']);
  assert.equal(first.imageBytes,183402);assert.equal(first.encodeMs,21);
  assert.deepEqual(Object.keys(second),['at','stage']);
  assert.deepEqual(Object.keys(third),['at','stage']);
});
test('provider usage diagnostics contain only allowlisted metadata and field statuses',t=>{
  const dir=mkdtempSync(join(tmpdir(),'gb-usage-diag-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const diag=new Diagnostics({dir});
  diag.record({stage:'provider-usage',route:'siwc-http-v1',requestKind:'summary',
    model:'gpt-6.3-astra',
    usage:{input_tokens:123456,output_tokens:null,input_tokens_details:{cached_tokens:0,
      private:'secret-response'},private:'secret-body'},input:'secret-input',requestId:'secret-id'});
  diag.record({stage:'provider-usage',route:'secret-route',requestKind:'secret-kind',
    model:'gpt-6.3-astra-secret',cacheKeySent:'secret-key',cacheRetentionSent:'secret-retention',
    usage:{input_tokens:'123',input_tokens_details:{cached_tokens:-1,cache_write_tokens:10}}});
  const raw=readFileSync(diag.path,'utf8');
  assert.doesNotMatch(raw,/secret|123456/);
  const [first,second]=raw.trim().split('\n').map(JSON.parse);
  assert.deepEqual(first.fields,{input:'positive',output:'null',cacheRead:'zero',cacheWrite:'missing'});
  assert.equal(first.route,'siwc-http-v1');
  assert.equal(first.requestKind,'summary');
  assert.equal(first.model,'gpt-6.3-astra');
  assert.equal(Object.hasOwn(first,'cacheKeySent'),false);
  assert.deepEqual(Object.keys(second),['at','stage','fields']);
  assert.deepEqual(second.fields,{input:'invalid',output:'missing',cacheRead:'invalid',cacheWrite:'positive'});
});
test('ignored voice turns are counted by outcome only, never with text',t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-diagnostics-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const d=new Diagnostics({dir:root})
  d.record({stage:'voice-turn',phase:'turn-end',ordinal:1,elapsedMs:50,outcome:'ignored',text:'[not-for-me] private talk'})
  const s=readFileSync(d.path,'utf8')
  assert.equal(JSON.parse(s.trim()).outcome,'ignored')
  assert.doesNotMatch(s,/private|not-for-me/)
})
test('MCP rows keep fixed words only, never a key, address, session id or text',t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-diagnostics-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const d=new Diagnostics({dir:root})
  d.record({stage:'mcp',phase:'call',tool:'ask',result:'done',text:'private job',key:'gb_secretkey'})
  d.record({stage:'mcp',phase:'denied',reason:'auth',address:'192.168.1.9',session:'3f1c2b9e-0000-4000-8000-000000000000'})
  d.record({stage:'mcp',phase:'gb_secretkey',reason:'C:\\Users\\private',tool:'rm -rf',result:{}})
  d.record({stage:'mcp',phase:'call',tool:'get_status',result:'idle'})
  d.record({stage:'mcp',phase:'cancel'})
  const s=readFileSync(d.path,'utf8'),lines=s.trim().split('\n').map(l=>JSON.parse(l))
  assert.deepEqual(lines.map(({at,...rest})=>rest),[{stage:'mcp',phase:'call',tool:'ask',result:'done'},{stage:'mcp',phase:'denied',reason:'auth'},{stage:'mcp'},
    {stage:'mcp',phase:'call',tool:'get_status',result:'idle'},{stage:'mcp',phase:'cancel'}])
  assert.doesNotMatch(s,/private|secret|192\.168|3f1c2b9e|rm -rf/)
})
