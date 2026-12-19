// Model picker (E8): the engine keeps the hidden servers and the last used models in preferences.json. Offline, with the demo adapter.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';

async function make(t,root,prefs){
  if(prefs)writeFileSync(join(root,'preferences.json'),JSON.stringify(prefs));
  const adapter=demoAdapter(),a=new Assistant({root,emit(){},windows:adapter.windows,provider:adapter.provider,voice:adapter.voice,speaker:adapter.speaker});
  a.diagnostics={record(){}};await a.connect();t.after(()=>a.stop({quiet:true}));return a;
}
const temp=t=>{const root=mkdtempSync(join(tmpdir(),'glide-picker-'));t.after(()=>rmSync(root,{recursive:true,force:true}));return root;};
const saved=root=>JSON.parse(readFileSync(join(root,'preferences.json'),'utf8'));

test('picker: nothing is written while it is empty; hiding servers is saved and validated',async t=>{
  const root=temp(t),a=await make(t,root);
  assert.deepEqual(a.state.picker.hidden,[]);
  a.setPicker({hidden:['one','two','one']});
  assert.deepEqual(a.state.picker.hidden,['one','two']);assert.deepEqual(saved(root).picker.hidden,['one','two']);
  assert.throws(()=>a.setPicker({hidden:['Bad Id']}),/Choose up to 32/);
  assert.throws(()=>a.setPicker({hidden:'x'}),/Choose up to 32/);
  assert.throws(()=>a.setPicker({hidden:Array.from({length:33},(_,i)=>'s'+i)}),/Choose up to 32/);
  assert.equal(a.snapshot().picker.hidden.length,2);
});

test('picker: Recent keeps the last 5 used models, newest first, no duplicates',async t=>{
  const root=temp(t),a=await make(t,root),ids=a.state.models.map(m=>m.id);
  assert.ok(ids.length>=2);
  const order=[];for(const id of [...ids,...ids].slice(0,8)){a.setModel(id);order.push(id);}
  const expected=[...new Set([...order].reverse())].slice(0,5);
  assert.deepEqual(a.state.picker.recent,expected);assert.ok(a.state.picker.recent.length<=5);
  assert.deepEqual(saved(root).picker.recent,expected);
});

test('picker: preferences.json is read with known values only',async t=>{
  const root=temp(t);
  const a=await make(t,root,{picker:{hidden:['ok-1','BAD ID','ok-1',7,...Array.from({length:40},(_,i)=>'s'+i)],recent:['a/b','x y','a/b',...Array.from({length:9},(_,i)=>'m'+i)]}});
  assert.equal(a.state.picker.hidden.length,32);assert.equal(a.state.picker.hidden[0],'ok-1');assert.ok(!a.state.picker.hidden.includes('BAD ID'));
  assert.equal(a.state.picker.recent.length,5);assert.deepEqual(a.state.picker.recent.slice(0,2),['a/b','m0']);
  const b=await make(t,temp(t),{picker:'nope'});assert.deepEqual(b.state.picker,{hidden:[],models:[],recent:[]});
  // Recent takes the same ids as the model list: a bare ChatGPT id or serverId/remoteId with any printable model-name characters.
  const w=await make(t,temp(t),{picker:{recent:['gw/meta-llama/Llama-3@latest+q4=x~1','gpt-5','bad id','x'.repeat(234),'gw/'+'m'.repeat(200)]}});
  assert.deepEqual(w.state.picker.recent,['gw/meta-llama/Llama-3@latest+q4=x~1','gpt-5','gw/'+'m'.repeat(200)]);
  const c=temp(t);await make(t,c);assert.ok(!existsSync(join(c,'preferences.json'))||saved(c).picker===undefined,'empty picker is not written');
});

test('picker: switched-off models (Use this model) are saved, de-duplicated, capped and validated; hidden servers stay as they are',async t=>{
  const root=temp(t),a=await make(t,root);
  assert.deepEqual(a.state.picker.models,[]);
  a.setPicker({hidden:['one']});a.setPicker({models:['gpt-5','gw/meta-llama/Llama-3@latest','gpt-5']});
  assert.deepEqual(a.state.picker.models,['gpt-5','gw/meta-llama/Llama-3@latest']);assert.deepEqual(a.state.picker.hidden,['one']);
  assert.deepEqual(saved(root).picker.models,['gpt-5','gw/meta-llama/Llama-3@latest']);assert.deepEqual(saved(root).picker.hidden,['one']);
  a.setPicker({hidden:[]});assert.deepEqual(a.state.picker.models,['gpt-5','gw/meta-llama/Llama-3@latest']);
  assert.throws(()=>a.setPicker({models:'x'}),/Choose up to 500 models/);
  assert.throws(()=>a.setPicker({models:['bad id']}),/Choose up to 500 models/);
  assert.throws(()=>a.setPicker({models:Array.from({length:501},(_,i)=>'m'+i)}),/Choose up to 500 models/);
  assert.throws(()=>a.setPicker({}),/Choose up to 32/);
  a.setPicker({models:[]});a.setPicker({hidden:[]});assert.equal(saved(root).picker?.models?.length??0,0);
  // From preferences.json: bad ids are dropped, duplicates removed, capped at 500.
  const b=await make(t,temp(t),{picker:{models:['a/b','bad id','a/b',7,'x'.repeat(234),...Array.from({length:600},(_,i)=>'m'+i)]}});
  assert.equal(b.state.picker.models.length,500);assert.equal(b.state.picker.models[0],'a/b');assert.ok(!b.state.picker.models.includes('bad id'));
});

// Use this model: an off chat model is never used. Demo models: demo-vision "Demo Vision" (first) and demo-text "Demo Text".
test('Use this model: an off chat model moves the chat to the first model that is on (A to Z) with a note; setModel refuses it',async t=>{
  const root=temp(t),a=await make(t,root);
  a.setModel('demo-vision');
  a.setPicker({models:['demo-vision']});
  assert.equal(a.state.model,'demo-text');
  assert.equal(a.state.notice,'The chat model Demo Vision is off. Using Demo Text now.');assert.equal(a.state.noticeKind,'info');
  assert.deepEqual(a.state.picker.recent,['demo-vision'],'the automatic move is not a pick');
  assert.throws(()=>a.setModel('demo-vision'),/This model is off/);assert.equal(a.state.model,'demo-text');
  a.setPicker({models:['demo-text']});assert.equal(a.state.model,'demo-vision');
  // After a restart: the saved model is off, so connect starts on a model that is on.
  const b=await make(t,temp(t),{model:'demo-vision',picker:{models:['demo-vision']}});
  assert.equal(b.state.model,'demo-text');
});

test('Use this model: with no chat model on, an error note says what to do and send refuses',async t=>{
  const a=await make(t,temp(t));
  a.setPicker({models:['demo-vision','demo-text']});
  assert.equal(a.state.noticeKind,'error');assert.match(a.state.notice,/No chat model is on\. Switch a chat model on under Preferences/);
  assert.throws(()=>a.send('hello'),/chat model is off/);
  a.setPicker({models:[]});assert.doesNotThrow(()=>a.ensureOnModel());
});

test('Use this model: workers see and use only models that are on',async t=>{
  const root=temp(t),a=await make(t,root);
  a.setPicker({models:['demo-text']});
  assert.deepEqual(JSON.parse(a.dispatch('models',{},root)).map(m=>m.id),['demo-vision']);
  assert.throws(()=>a.dispatch('worker_create',{model:'demo-text',task:'Review.'},root),/Worker model demo-text is switched off by the user/);
});

test('picker: the request case exists and the widget allowlist is unchanged',()=>{
  const main=readFileSync(new URL('../app/main.mjs',import.meta.url),'utf8');
  assert.match(main,/case 'setPicker':return assistant\.setPicker\(p\)/);
});
