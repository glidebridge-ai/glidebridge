import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';

// "Allow screenshots of Glidebridge" (Preferences → General): a preference in the engine; main turns window content protection off or on.
const make=(root,extra={})=>{const fake=demoAdapter();return new Assistant({root,provider:fake.provider,windows:fake.windows,emit:()=>{},...extra});};
const saved=a=>JSON.parse(readFileSync(a.settingsPath,'utf8'));

test('allowCapture is off by default, a boolean only, stored only when on, read back, and calls onAllowCapture',t=>{
  const root=mkdtempSync(join(tmpdir(),'gb-capture-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  const calls=[],a=make(root,{onAllowCapture:on=>calls.push(on)});
  assert.equal(a.snapshot().allowCapture,false);
  for(const bad of ['yes',1,null,undefined])assert.throws(()=>a.setAllowCapture(bad),/Invalid toggle/);
  assert.deepEqual(calls,[]);
  a.setAllowCapture(true);
  assert.equal(saved(a).allowCapture,true);assert.equal(a.snapshot().allowCapture,true);
  assert.equal(make(root).state.allowCapture,true);
  a.setAllowCapture(false);
  assert.equal('allowCapture' in saved(a),false);
  assert.deepEqual(calls,[true,false]);
  // Only exactly true turns it on.
  a.setAllowCapture(true);
  writeFileSync(a.settingsPath,JSON.stringify({...saved(a),allowCapture:'true'}));
  assert.equal(make(root).state.allowCapture,false);
});

test('main applies the choice to the main window and the widget, at start and on change; the widget cannot change it',()=>{
  const main=readFileSync(new URL('../app/main.mjs',import.meta.url),'utf8').replace(/\r\n/g,'\n');
  assert.match(main,/function protectWindows\(\)\{\n\s*for\(const w of \[windowRef,widgetRef\]\)[^\n]*w\.setContentProtection\(!captureAllowed\(\)\)/);
  assert.match(main,/function secureWindow\(w,always=false\)\{\n\s*if\(process\.platform==='win32'\)w\.setContentProtection\(always\|\|!captureAllowed\(\)\)/);
  assert.match(main,/onAllowCapture:\(\)=>\{if\(next===assistant\)protectWindows\(\);\}/);
  assert.match(main,/assistant=newAssistant\(\);\n(?:\s*\/\/[^\n]*\n)*\s*protectWindows\(\);/);
  assert.match(main,/case 'setAllowCapture':return assistant\.setAllowCapture\(p\.on\);/);
  assert.match(main,/secure:w=>secureWindow\(w,true\)/,'the hidden diagram window stays protected');
  const widget=main.slice(main.indexOf('if(fromWidget){'),main.indexOf('if(ev.sender!==w.webContents'));
  assert.doesNotMatch(widget,/setAllowCapture/);
});
