import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DiagramRenderer,diagramSource,svgImage} from '../app/diagram.mjs';

const url=new URL('../vendor/mermaid/mermaid.min.js',import.meta.url);

test('vendored Mermaid matches the pinned hash',()=>{
  const pinned=/SHA-256 of `mermaid\.min\.js`: `([0-9A-F]{64})`/.exec(readFileSync(new URL('../vendor/mermaid/SOURCE.md',import.meta.url),'utf8'))[1];
  assert.equal(createHash('sha256').update(readFileSync(url)).digest('hex').toUpperCase(),pinned);
});

test('diagram page is isolated and only it allows inline styles',()=>{
  const html=readFileSync(new URL('../ui/diagram.html',import.meta.url),'utf8');
  assert.match(html,/connect-src 'none'/);
  assert.match(html,/style-src 'self' 'unsafe-inline'/);
  assert.doesNotMatch(readFileSync(new URL('../ui/index.html',import.meta.url),'utf8'),/unsafe-inline/);
});

test('diagram input and output are bounded',()=>{
  for(const bad of [undefined,'','  ','x'.repeat(20001),42])assert.throws(()=>diagramSource(bad),/1 to 20,000/);
  assert.match(svgImage('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),/^data:image\/svg\+xml;base64,/);
  for(const bad of ['<script>alert(1)</script>','<svgx>',null,'<svg>'+'x'.repeat(3000000)])assert.throws(()=>svgImage(bad),/could not be drawn/);
});

function fakeWindow(answer){
  const made=[];
  class BrowserWindow{
    constructor(options){this.options=options;this.destroyed=false;this.calls=[];made.push(this);
      this.webContents={executeJavaScript:async code=>{this.calls.push(code);return answer(code);}};}
    loadFile(){return Promise.resolve();}
    isDestroyed(){return this.destroyed;}
    destroy(){this.destroyed=true;}
  }
  return {BrowserWindow,made};
}

test('renderer reuses one hidden sandboxed window and caches results',async()=>{
  const {BrowserWindow,made}=fakeWindow(()=>({ok:true,svg:'<svg></svg>'}));
  const secured=[];
  const r=new DiagramRenderer({BrowserWindow,page:'diagram.html',secure:w=>secured.push(w)});
  const [a,b]=await Promise.all([r.render('flowchart LR\nA-->B'),r.render('flowchart LR\nA-->B')]);
  assert.equal(a,b);
  await r.render('flowchart LR\nA-->B',true);
  assert.equal(made.length,1);
  assert.equal(made[0].calls.length,2,'same source and theme is drawn once');
  assert.deepEqual(secured,made);
  const prefs=made[0].options.webPreferences;
  assert.equal(made[0].options.show,false);
  assert.equal(prefs.sandbox,true);assert.equal(prefs.contextIsolation,true);assert.equal(prefs.nodeIntegration,false);
  assert.equal(prefs.preload,undefined);
  assert.match(made[0].calls[0],/^renderDiagram\("flowchart LR\\nA-->B",false\)$/,'source is passed as a JSON string');
  r.close();
  assert.equal(made[0].destroyed,true);
});

test('renderer reports Mermaid errors and replaces a stuck window',async()=>{
  let mode='error';
  const {BrowserWindow,made}=fakeWindow(()=>mode==='error'?{ok:false,message:'Parse error on line 2'}:new Promise(()=>{}));
  const r=new DiagramRenderer({BrowserWindow,page:'diagram.html',timeout:20});
  await assert.rejects(r.render('flowchart LR\nA -->'),/Parse error on line 2/);
  mode='hang';
  await assert.rejects(r.render('flowchart LR\nC-->D'),/too long/);
  assert.equal(made[0].destroyed,true);
  mode='error';
  await assert.rejects(r.render('flowchart LR\nA -->'),/Parse error/,'failures are not cached');
  assert.equal(made.length,2);
});
