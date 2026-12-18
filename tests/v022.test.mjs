import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Assistant} from '../app/engine.mjs';
import {Diagnostics} from '../app/diag.mjs';
import {demoAdapter} from '../app/demo.mjs';

const folder=()=>mkdtemp(join(tmpdir(),'gb-v022-'));
const namespace='glidebridge';
const call=(name,step,args={})=>({type:'function_call',name,namespace,call_id:name+'-'+step,arguments:JSON.stringify(args)});
const names=o=>o.tools?.[0]?.tools.map(x=>x.name)??[];
function shot(input){
  const parts=input.findLast(i=>Array.isArray(i.content))?.content;
  if(!parts)return null;
  return JSON.parse(parts[0].text.slice(parts[0].text.indexOf('{')));
}
const click={kind:'click',x:12,y:12},key={kind:'key',keys:'UP'};
async function run(label,fake,path=undefined,extra={}){
  const root=path??await folder();
  const assistant=new Assistant({root,...fake,emit(){},demo:true,...extra});
  await assistant.connect();
  assistant.settings({fps:2,threshold:500000});
  assistant.send(label);await assistant.pending;
  return assistant;
}

test('PowerShell is on for both fresh and migrated preferences, without enabling an initial screenshot',async()=>{
  for(const old of [false,true]){
    const root=await folder();
    if(old)await writeFile(join(root,'preferences.json'),JSON.stringify({enabled:false,desktopPermission:false,powershellEnabled:false}));
    const fake=demoAdapter();let requests=0,inspected=0;
    fake.windows.shell=async()=>{inspected++;return 'Exit code: 0\nfolder-file.txt';};
    fake.windows.capture=async()=>{throw Error('Unexpected initial screen');};
    fake.provider.run=async o=>{
      assert.ok(names(o).includes('powershell'));assert.ok(names(o).includes('capture'));assert.equal(shot(o.input),null);
      if(requests++===0)return {calls:[call('powershell',1,{command:'Get-ChildItem -Name'})]};
      return {text:'Folder inspected.'};
    };
    const a=await run('Inspect the default folder without changing files.',fake,root);
    assert.equal(inspected,1);assert.equal(a.messages.at(-1).text,'Folder inspected.');assert.equal(a.state.sendScreen,false);
    assert.equal(typeof a.enable,'undefined');assert.equal(typeof a.grantDesktop,'undefined');
  }
});
test('2048 mock: cursor guard stops input, supplies one current view, continues without replay',async()=>{
  const fake=demoAdapter(),moves=[];
  let captures=0,sequence=0;
  const windowsList=fake.windows.listDisplays;
  fake.windows.listDisplays=async()=> (await windowsList()).map(d=>d.id==='sample-2'?{...d,width:1920,height:1080}:d);
  const rawCapture=fake.windows.capture;
  fake.windows.capture=async o=>{
    captures++;assert.equal(o.displayId,'sample-2');assert.equal(o.region,undefined,'full physical monitor must not be passed as an oversized crop');
    const frame=await rawCapture(o);
    return {...frame,width:1440,height:810,display:{...frame.display,width:1920,height:1080},region:{x:0,y:0,width:1920,height:1080},
      hash:'constant-test-pixels',foreground:'test-app',displayState:'unchanged-display',desktopState:'unchanged-layout'};
  };
  fake.windows.act=async ({frame,action})=>{
    if(moves.length===2){
      moves.push('cursor-drift');
      throw Object.assign(Error('Cursor moved after capture. Capture again.'),{code:'cursor-stale',effect:'none'});
    }
    moves.push(action.kind==='click'?action.kind+':'+action.x:action.kind+':'+action.keys);return {message:action.kind+' sent to Windows.',frame};
  };
  let last;
  fake.provider.run=async o=>{
    const frame=shot(o.input);
    if(sequence++===0){
      assert.equal(frame,null);return {calls:[call('capture',0,{displayId:'sample-2'})]};
    }
    if(sequence===2){last=frame.frame;return {calls:[call('desktop_batch',1,{frame:frame.frame,steps:[click,key,{kind:'screenshot'}]})]};}
    if(sequence===3){
      assert.equal(frame.unchangedPixels,true);
      last=frame.frame;
      return {calls:[call('desktop_batch',2,{frame:frame.frame,steps:[click,key,{kind:'move',x:30,y:30},{kind:'screenshot'}]})]};
    }
    const output=o.input.filter(x=>x.type==='function_call_output').at(-1).output;
    if(sequence===4){
      assert.notEqual(frame.frame,last);assert.equal(frame.unchangedPixels,true);
      assert.match(output,/cursor-stale.*unstarted.*Fresh view of the same display and front window/);
      assert.match(output,/do not replay/);
      assert.ok(names(o).includes('desktop_batch'));
      return {calls:[call('desktop_batch',3,{frame:frame.frame,steps:[{kind:'click',x:401,y:221},{kind:'key',keys:'RIGHT'}]})]};
    }
    assert.match(output,/key sent to Windows/);
    return {text:'The latest board view was available. I replanned without repeating the earlier move.'};
  };
  const a=await run('Observe and play the sample 2048 board.',fake);
  // capture, terminal screenshot, recovery view, and the automatic view after the last batch.
  assert.equal(a.state.connected,true);assert.equal(a.state.sendScreen,false);assert.equal(captures,4);
  assert.deepEqual(moves,['click:12','key:UP','cursor-drift','click:401','key:RIGHT']);
  assert.match(a.messages.at(-1).text,/latest board view/);
});
test('unexpected foreground prevents input and does not share a capture of another window',async()=>{
  const fake=demoAdapter();let count=0,act=0,n=0;
  const rawCapture=fake.windows.capture;
  // The one recovery capture finds another front window: its pixels are discarded.
  fake.windows.capture=async o=>{count++;const f=await rawCapture(o);
    return {...f,region:{x:0,y:0,width:f.display.width,height:f.display.height},displayState:'same-monitor',desktopState:'same-topology',
      foreground:count===1?'intended-game/3':'another-window/7'};};
  fake.windows.act=async()=>{act++;throw Object.assign(Error('The front window changed. Capture again.'),{code:'focus-stale',effect:'none'});};
  fake.provider.run=async o=>{
    const frame=shot(o.input);
    if(n++===0)return {calls:[call('capture',1,{displayId:'sample-2'})]};
    if(n===2)return {calls:[call('desktop_batch',2,{frame:frame.frame,steps:[click,key]})]};
    assert.equal(frame,null);
    const output=o.input.filter(x=>x.type==='function_call_output').at(-1).output;
    assert.match(output,/refocus the intended app/);
    assert.ok(names(o).includes('capture'));
    return {text:'Please put the game back in front before we continue.'};
  };
  const a=await run('Play the board while it remains in focus.',fake);
  assert.equal(count,2);assert.equal(act,1);assert.match(a.messages.at(-1).text,/game back in front/);
});
test('provider logs only canonical cache receipt shape and actual route variant',async()=>{
  const root=await folder(),diagnostics=new Diagnostics({dir:root}),fake=demoAdapter();
  fake.provider.run=async()=>({text:'Private fixture response',usage:{input_tokens:42017,output_tokens:10,
    input_tokens_details:{cached_tokens:0,cache_write_tokens:null}}});
  await run('Private fixture prompt',fake,root,{diagnostics});
  const raw=await readFile(diagnostics.path,'utf8');
  const entry=raw.trim().split('\n').map(JSON.parse).find(e=>e.stage==='provider-usage');
  assert.equal(entry.route,'offline');
  assert.equal(entry.fields.cacheRead,'zero');
  assert.equal(entry.fields.cacheWrite,'null');
  assert.doesNotMatch(raw,/Private fixture|42017/);
});
test('cursor recovery keeps a narrow crop and discards changed foreground before any refreshed pixels reach the provider',async()=>{
  const fake=demoAdapter(),requested=[];
  const crop={x:100,y:120,width:280,height:190};
  const rawCapture=fake.windows.capture;
  let n=0;
  fake.windows.capture=async o=>{
    requested.push(o.region);
    const frame=await rawCapture(o);
    return {...frame,foreground:requested.length===1?'intended-game':'different-focused-app',desktopState:'same-topology',
      displayState:'same-monitor',dataUrl:requested.length===1?'data:image/png;base64,R0FNRQ==':'data:image/png;base64,UFJJVkFURQ=='};
  };
  fake.windows.act=async()=>{throw Object.assign(Error('Cursor moved after capture.'),{code:'cursor-stale',effect:'none'});};
  fake.provider.run=async o=>{
    const frame=shot(o.input);
    if(n++===0)return {calls:[call('capture',1,{displayId:'sample-2',region:crop})]};
    if(n===2)return {calls:[call('desktop_batch',2,{frame:frame.frame,steps:[click,key]})]};
    assert.equal(frame,null);
    const wire=JSON.stringify(o.input);
    assert.doesNotMatch(wire,/UFJJVkFURQ|different-focused-app|same-topology|same-monitor/);
    assert.match(wire,/No refreshed pixels were shared/);
    return {text:'Waiting for the intended window.'};
  };
  const a=await run('Play the visible cropped area.',fake);
  assert.deepEqual(requested,[crop,crop]);
  assert.equal(a.messages.at(-1).text,'Waiting for the intended window.');
});
test('native preflight classifies simultaneous cursor drift and changed foreground as a focus failure',async()=>{
  const cs=await readFile(new URL('../native/Desktop.cs',import.meta.url),'utf8');
  const block=cs.slice(cs.indexOf('static WindowState Check'),cs.indexOf('static void Send'));
  assert.ok(block.indexOf('"focus-stale"')>0);
  assert.ok(block.indexOf('"focus-stale"')<block.indexOf('"cursor-stale"'));
});
