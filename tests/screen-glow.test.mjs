import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ScreenGlow,glowMode,overlaySupported,windowHandle,overlayOptions} from '../app/overlay.mjs';
import {Windows,overlayHandles} from '../app/windows.mjs';
import {Assistant} from '../app/engine.mjs';
import {demoAdapter} from '../app/demo.mjs';

// Blue screen border (app/overlay.mjs): mode mapping, the preference, the overlay windows (fakes only) and how
// their handles reach the native desktop guards. No real windows, screens or input.
const source=name=>readFileSync(new URL('../'+name,import.meta.url),'utf8').replace(/\r\n/g,'\n');
const make=(root,extra={})=>{const fake=demoAdapter();return new Assistant({root,provider:fake.provider,windows:fake.windows,emit:()=>{},...extra});};
const saved=a=>JSON.parse(readFileSync(a.settingsPath,'utf8'));

test('glowMode: off, listen (Live or hands-free), work (busy or Live thinking/acting), act (a batch runs); the preference wins',()=>{
  assert.equal(glowMode(null),'off');
  assert.equal(glowMode({voice:'off',live:null}),'off');
  assert.equal(glowMode({voice:'dictation',live:null}),'off','dictation alone shows no border');
  assert.equal(glowMode({voice:'handsfree',live:null}),'listen');
  assert.equal(glowMode({voice:'starting',live:{status:'starting'}}),'listen');
  assert.equal(glowMode({voice:'live',live:{status:'listening'}}),'listen');
  assert.equal(glowMode({voice:'live',live:{status:'speaking'}}),'listen');
  assert.equal(glowMode({voice:'live',live:{status:'thinking'}}),'work');
  assert.equal(glowMode({voice:'live',live:{status:'acting'}}),'work');
  assert.equal(glowMode({voice:'handsfree',live:null},true),'work');
  assert.equal(glowMode({voice:'off',live:null},true),'work','a chat turn is work too');
  assert.equal(glowMode({voice:'off',acting:true},true),'act');
  assert.equal(glowMode({voice:'live',live:{status:'acting'},acting:true}),'act');
  assert.equal(glowMode({voice:'handsfree',acting:true,screenGlow:false},true),'off');
});

test('overlays only on Windows 10 2004+ (capture exclusion); handles are positive safe integers',()=>{
  assert.equal(overlaySupported('win32','10.0.19041'),true);
  assert.equal(overlaySupported('win32','10.0.22631'),true);
  assert.equal(overlaySupported('win32','10.0.18363'),false,'older builds would paint the overlay black into screenshots');
  assert.equal(overlaySupported('win32','bad'),false);
  assert.equal(overlaySupported('linux','10.0.22631'),false);
  const b=Buffer.alloc(8);b.writeBigUInt64LE(0x2a0f12n);
  assert.equal(windowHandle(b),0x2a0f12);
  const four=Buffer.alloc(4);four.writeUInt32LE(77);
  assert.equal(windowHandle(four),77);
  assert.equal(windowHandle(Buffer.alloc(8)),null);
  assert.equal(windowHandle(Buffer.alloc(3)),null);
  assert.equal(windowHandle('77'),null);
  const huge=Buffer.alloc(8);huge.writeBigUInt64LE(2n**60n);
  assert.equal(windowHandle(huge),null);
  assert.deepEqual(overlayHandles(()=>[5,'6',0,-1,1.5,2**60,7]),[5,7]);
  assert.deepEqual(overlayHandles(()=>{throw Error('x');}),[]);
  assert.deepEqual(overlayHandles(()=>null),[]);
  assert.equal(overlayHandles(()=>Array.from({length:40},(_,i)=>i+1)).length,16);
});

test('screenGlow is on by default, a boolean only, saved only when off; acting is never saved and pushes only on change',t=>{
  const root=mkdtempSync(join(tmpdir(),'gb-glow-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
  let pushes=0;
  const a=make(root,{emit:e=>{if(e.type==='state')pushes++;}});
  assert.equal(a.snapshot().screenGlow,true);assert.equal(a.snapshot().acting,false);
  for(const bad of ['no',0,null,undefined])assert.throws(()=>a.setScreenGlow(bad),/Invalid toggle/);
  a.setScreenGlow(false);
  assert.equal(saved(a).screenGlow,false);assert.equal(make(root).state.screenGlow,false);
  a.setScreenGlow(true);
  assert.equal('screenGlow' in saved(a),false);assert.equal(make(root).state.screenGlow,true);
  // Only exactly false turns it off.
  writeFileSync(a.settingsPath,JSON.stringify({...saved(a),screenGlow:'false'}));
  assert.equal(make(root).state.screenGlow,true);
  const before=pushes;
  a.setActing(true);a.setActing(true);
  assert.equal(pushes,before+1);assert.equal(a.state.acting,true);
  a.restoreCursor();
  assert.equal(a.state.acting,false);assert.equal(pushes,before+2);
  a.persist();
  assert.equal('acting' in saved(a),false);
});

test('every batch site marks acting before input and restoreCursor clears it',()=>{
  const engine=source('app/engine.mjs');
  assert.match(engine,/restoreCursor\(\)\{\n\s*this\.setActing\(false\);/);
  assert.equal((engine.match(/let outcome;\n\s*this\.setActing\(true\);\n\s*try\{/g)??[]).length,2,'Live and chat desktop_batch');
  assert.match(engine,/claim:\(\)=>\{history\.noteToolIds\(\[id\]\);[^\n]*this\.setActing\(true\);\}/,'a streamed batch');
  assert.match(engine,/this\.main=null;[^\n]*this\.state\.acting=false;/);
});

function fakeElectron(){
  const made=[];
  class FakeWindow extends EventEmitter{
    constructor(options){
      super();
      Object.assign(this,{options,calls:[],visible:false,destroyed:false,bounds:{x:options.x,y:options.y,width:options.width,height:options.height}});
      const sent=this.sent=[];
      this.webContents={send:(channel,mode)=>sent.push([channel,mode]),isDestroyed:()=>this.destroyed};
      made.push(this);
    }
    setContentProtection(v){this.calls.push(['protect',v]);}
    setIgnoreMouseEvents(v){this.calls.push(['ignore',v]);}
    setAlwaysOnTop(v,level){this.calls.push(['top',v,level]);}
    getNativeWindowHandle(){const b=Buffer.alloc(8);b.writeBigUInt64LE(BigInt(1000+made.indexOf(this)));return b;}
    loadFile(page){this.page=page;return Promise.resolve();}
    showInactive(){this.visible=true;this.calls.push(['showInactive']);}
    show(){throw Error('an overlay must never take focus');}
    focus(){throw Error('an overlay must never take focus');}
    hide(){this.visible=false;this.calls.push(['hide']);}
    isVisible(){return this.visible;}
    isDestroyed(){return this.destroyed;}
    destroy(){this.destroyed=true;this.emit('closed');}
    getBounds(){return {...this.bounds};}
    setBounds(b){this.bounds={...b};this.calls.push(['bounds',b]);}
  }
  const screen=Object.assign(new EventEmitter(),{displays:[{id:1,bounds:{x:0,y:0,width:1920,height:1080}},{id:2,bounds:{x:-1280,y:0,width:1280,height:1024}}]});
  screen.getAllDisplays=()=>screen.displays;
  return {FakeWindow,screen,made};
}
const settle=()=>new Promise(r=>setImmediate(r));

test('ScreenGlow: one hidden, click-through, protected, never-focused window per display; modes never move them',async()=>{
  const {FakeWindow,screen,made}=fakeElectron(),secured=[];
  const glow=new ScreenGlow({BrowserWindow:FakeWindow,screen,page:'overlay.html',preload:'overlay-preload.cjs',secure:w=>secured.push(w)});
  assert.equal(made.length,0,'nothing is made before the first mode');
  glow.set('listen');await settle();
  assert.equal(made.length,2);assert.equal(secured.length,2);
  for(const w of made){
    const o=w.options;
    for(const [k,v] of Object.entries({show:false,frame:false,transparent:true,focusable:false,skipTaskbar:true,alwaysOnTop:true,resizable:false,movable:false}))assert.equal(o[k],v,k);
    assert.deepEqual(Object.fromEntries(['sandbox','contextIsolation','nodeIntegration','webviewTag','webSecurity','devTools'].map(k=>[k,o.webPreferences[k]])),
      {sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,webSecurity:true,devTools:false});
    assert.equal(o.webPreferences.preload,'overlay-preload.cjs');
    assert.deepEqual(w.calls.slice(0,3),[['protect',true],['ignore',true],['top',true,'screen-saver']]);
    assert.equal(w.visible,true);assert.deepEqual(w.sent.at(-1),['gb:glow','listen']);
  }
  assert.deepEqual(made.map(w=>w.bounds),screen.displays.map(d=>d.bounds));
  assert.deepEqual(glow.handles(),[1000,1001]);
  const moves=()=>made.flatMap(w=>w.calls.filter(c=>c[0]==='bounds'));
  for(const mode of ['work','act','listen','off','act']){glow.set(mode);assert.deepEqual(made.at(0).sent.at(-1),['gb:glow',mode]);}
  assert.equal(moves().length,0,'a mode change never moves or resizes an overlay');
  glow.set('off');
  assert.equal(made.every(w=>!w.visible&&!w.destroyed),true,'off hides; the handles stay the same');
  assert.deepEqual(glow.handles(),[1000,1001]);
  // A display change moves only that overlay; a removed display loses its overlay; a new one gets one.
  screen.displays=[{id:1,bounds:{x:0,y:0,width:2560,height:1440}},{id:3,bounds:{x:2560,y:0,width:1920,height:1080}}];
  screen.emit('display-metrics-changed');await settle();
  assert.deepEqual(made[0].bounds,{x:0,y:0,width:2560,height:1440});
  assert.equal(made[1].destroyed,true);assert.equal(made.length,3);
  assert.deepEqual(glow.handles(),[1000,1002]);
  // The preference off: no overlay windows at all, and no display listeners.
  glow.set('act',false);
  assert.equal(made.every(w=>w.destroyed),true);assert.deepEqual(glow.handles(),[]);assert.equal(glow.mode,'off');
  assert.equal(screen.listenerCount('display-added')+screen.listenerCount('display-removed')+screen.listenerCount('display-metrics-changed'),0);
  glow.set('nonsense');assert.equal(glow.mode,'off');
});

test('ScreenGlow without real windows (smoke, older Windows) tracks the mode only',()=>{
  const {FakeWindow,screen,made}=fakeElectron();
  const glow=new ScreenGlow({BrowserWindow:FakeWindow,screen,page:'p',preload:'q',real:false});
  glow.set('work');assert.equal(glow.mode,'work');glow.set('act');assert.equal(glow.mode,'act');
  assert.equal(made.length,0);assert.deepEqual(glow.handles(),[]);
  assert.equal(overlayOptions({x:1,y:2,width:3,height:4}).focusable,false);
});

test('every desktop request names the overlay handles (resident helper and one-shot script)',async()=>{
  const jobs=[];
  const spawnImpl=()=>{
    const child=Object.assign(new EventEmitter(),{input:'',stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){}});
    child.stdin.on('data',b=>{child.input+=b.toString('utf8');});
    child.stdin.once('finish',()=>{child.stdout.write(JSON.stringify({error:'stop'}));child.exitCode=1;child.emit('close',1);});
    jobs.push(child);return child;
  };
  const oneShot=new Windows({nativeDir:'C:\\App\\native',spawnImpl,platform:'win32',overlays:()=>[11,'x',22]});
  await assert.rejects(oneShot.capture());
  assert.deepEqual(JSON.parse(jobs[0].input).overlays,[11,22]);
  const requests=[];
  const host={usable:true,request:async q=>{requests.push(q);return {ok:false,error:'stop'};}};
  const resident=new Windows({nativeDir:'C:\\App\\native',spawnImpl,platform:'win32',host,overlays:()=>[33,{op:'act'}]});
  await assert.rejects(resident.capture());
  assert.deepEqual(requests[0].overlays,[33]);
  assert.equal(requests[0].ownPid,process.pid);
  const plain=new Windows({nativeDir:'C:\\App\\native',spawnImpl,platform:'win32',host});
  await assert.rejects(plain.capture());
  assert.deepEqual(requests[1].overlays,[]);
  // The native side reads them into the context and the capture calls.
  const script=source('app/windows.mjs'),hostCs=source('native/Host.cs'),desktop=source('native/Desktop.cs');
  assert.match(script,/\$context\.Overlays = \[long\[\]\]\$q\.overlays/);
  assert.equal((script.match(/\$q\.ownPid, \[long\[\]\]\$q\.overlays,/g)??[]).length,3);
  assert.match(hostCs,/long\[\] overlays = Longs\(q,"overlays"\);/);
  assert.match(hostCs,/context\.Overlays = overlays;/);
  assert.match(desktop,/!IsAssistantWindow\(hwnd,ownPid\) \|\| IsOverlay\(hwnd,ownPid,overlays\)\) return true;/,'OwnClips skips the overlays');
  assert.equal((desktop.match(/WindowFromPoint\(new Point/g)??[]).length,1,'only PointWindow calls WindowFromPoint');
  assert.equal((desktop.match(/= PointWindow\(c,/g)??[]).length,2,'Hit and ValidateFieldPoint look through the overlays');
});

test('main: overlays are wired to state, the preference, quit and the desktop guards; no new requests for other pages',()=>{
  const main=source('app/main.mjs');
  assert.match(main,/if\(event\.type==='state'\)updateGlow\(\);/);
  // The window chat, or an MCP background chat while it acts; the preference is the window's.
  assert.match(main,/const a=hub\?\.assistants\(\)\.find\(b=>b\.state\.acting\)\?\?assistant;\n\s*glow\.set\(glowMode\(a\.state,!!a\.main\),assistant\.state\.screenGlow!==false\)/);
  assert.match(main,/case 'setScreenGlow':return assistant\.setScreenGlow\(p\.on\);/);
  assert.match(main,/new Windows\(\{nativeDir,cursorMarker,host:desktopHost,overlays:glowHandles,lock:desktopLock\}\)/);
  assert.match(main,/new Windows\(\{nativeDir,overlays:glowHandles\}\)/,'the device check probe too');
  assert.match(main,/secure:o=>secureWindow\(o,true\),real:!smoke&&overlaySupported\(process\.platform,release\(\)\)/);
  assert.match(main,/quitting=true;stop\(\{restore:false\}\);\n\s*glow\?\.close\(\);/);
  const widget=main.slice(main.indexOf('if(fromWidget){'),main.indexOf('if(ev.sender!==w.webContents'));
  assert.doesNotMatch(widget,/ScreenGlow|glow/i);
  assert.doesNotMatch(main.match(/const deviceAllowedWhileChecking=[^\n]*/)[0],/ScreenGlow/);
  // Only the main page may call gb:request; the overlay page is not a caller.
  assert.match(main,/if\(ev\.sender!==w\.webContents\|\|ev\.senderFrame!==w\.webContents\.mainFrame\|\|ev\.senderFrame\.url!==pathToFileURL\(page\)\.href\)/);
});

test('overlay page: a strict CSP, no inline code, and a preload with only the mode listener',()=>{
  const html=source('ui/overlay.html'),preload=source('app/overlay-preload.cjs'),js=source('ui/overlay.js'),css=source('ui/overlay.css');
  assert.match(html,/content="default-src 'none'; script-src 'self'; style-src 'self';/);
  assert.doesNotMatch(html,/<script>|<style>|\son\w+=/);
  assert.match(preload,/exposeInMainWorld\('glow',\{\n\s*onMode\(listener\)/);
  assert.doesNotMatch(preload,/invoke|gb:request|ipcRenderer\.send|sendSync|gb:event/);
  assert.equal((preload.match(/ipcRenderer\.\w+/g)??[]).join(),'ipcRenderer.on');
  assert.doesNotMatch(source('app/preload.cjs'),/gb:glow/);
  assert.doesNotMatch(js,/innerHTML|bridge\./);
  assert.match(css,/prefers-reduced-motion: reduce\) \{#edge \{animation:none/);
  assert.match(css,/rgba\(59,130,246,\.95\)/);
  assert.match(css,/inset 0 0 0 3px #93c5fd, inset 0 0 40px rgba\(59,130,246,\.55\)/);
});
