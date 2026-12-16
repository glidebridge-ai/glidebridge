import test from 'node:test';
import assert from 'node:assert/strict';
import {setImmediate as tick,setTimeout as pause} from 'node:timers/promises';
import {DeviceCheck} from '../app/device-check.mjs';
import {DESKTOP_CHECK_MESSAGES} from '../app/device-desktop.mjs';

function fixture({desktop,available,voice,noSignalMs=6000,demo=false}={}){
  const events=[],spies={screen:[],mic:[]};
  const d=new DeviceCheck({demo,available,noSignalMs,shortcut:()=>'F9',emit:row=>events.push(row),
    desktop:async settings=>{
      spies.screen.push(settings);
      return desktop?desktop(settings):{state:'pass',ms:50,width:32,height:32,displays:2,dataUrl:'private test pixels',displayId:'private'};
    },
    voice:{async start(opts){
      spies.mic.push(opts);
      if(voice)return voice(opts);
      opts.onReady(opts.culture);
      await new Promise(resolve=>opts.signal.addEventListener('abort',resolve,{once:true}));
    }}});
  return {d,events,spies};
}
test('opening a device check is passive and reports only diagnostic capture metadata',async()=>{
  const {d,spies,events}=fixture();
  const idle=d.snapshot();
  assert.deepEqual(idle,{demo:false,shortcut:'F9',canRun:true,capture:{state:'idle'},mic:{state:'idle'}});
  d.refresh();await tick();
  assert.equal(spies.screen.length+spies.mic.length,0);
  assert.equal(d.screen().capture.state,'checking');
  assert.throws(()=>d.microphone('en'),/Finish or stop/);
  await tick();
  assert.deepEqual(d.snapshot().capture,{state:'pass',ms:50,width:32,height:32,displays:2});
  assert.equal(d.active,false);
  assert.equal(spies.screen[0].signal.aborted,true);
  assert.doesNotMatch(JSON.stringify(events),/private|dataUrl|displayId/);
  const changed=d.snapshot();changed.capture.width=30;
  assert.equal(d.snapshot().capture.width,32);
});
test('a late display result cannot reopen a stopped dialog or replace the next check',async()=>{
  let finish;
  const {d,spies}=fixture({desktop:()=>new Promise(r=>{finish=r;})});
  d.screen();await tick();
  const old=d.stop();
  assert.equal(spies.screen[0].signal.aborted,true);
  d.microphone('fa');await tick();
  finish({state:'pass',ms:1,width:32,height:32,displays:1});await tick();
  assert.deepEqual(d.snapshot().capture,old.capture);
  assert.equal(d.snapshot().mic.state,'listening');
  d.stop();
});
test('friendly screen failures are allowlisted and raw errors cannot escape',async()=>{
  const safe=DESKTOP_CHECK_MESSAGES.find(message=>message.includes('upper-left'));
  const {d}=fixture({desktop:()=>({state:'error',message:safe})});
  d.screen();await tick();
  assert.equal(d.snapshot().capture.message,safe);
  const other=fixture({desktop:()=>{throw Error('path=C:\\Users\\Private, credentials');}}).d;
  other.screen();await tick();
  assert.equal(other.snapshot().capture.state,'error');
  assert.doesNotMatch(other.snapshot().capture.message,/Private|credentials/);
});
test('mic rehearsal shows level and final UTF-8 text; a phrase stops the mic without sending',async()=>{
  const {d,spies,events}=fixture();
  assert.equal(d.microphone('fa').mic.state,'starting');
  await tick();
  const mic=spies.mic[0];
  assert.equal(mic.culture,'fa');
  assert.equal(d.snapshot().mic.state,'listening');
  assert.equal(mic.handsFree,undefined);
  mic.onStatus({status:'audio',level:47,pcm:'private audio'});
  assert.equal(d.snapshot().mic.level,47);
  mic.onStatus({status:'speech'});mic.onStatus({status:'transcribing',warmupMs:400});
  assert.equal(d.snapshot().mic.elapsedMs,400);
  assert.equal(d.snapshot().mic.text,undefined);
  mic.onStatus({status:'recognized',decodeMs:300,afterQuietMs:160});
  mic.onText('سلام \nامروز');
  await tick();
  assert.equal(mic.signal.aborted,true);
  assert.equal(d.active,false);
  assert.deepEqual(d.snapshot().mic,{state:'heard',text:'سلام  امروز',language:'fa',ms:160});
  const count=events.length;
  mic.onText('a late phrase');
  assert.equal(events.length,count);
  assert.doesNotMatch(JSON.stringify(events),/private audio|late phrase|pcm/);
  d.stop();
  assert.equal(d.snapshot().mic.text,undefined);
});
test('Stop before microphone launch, no-signal recovery and expiry all reset cleanly',async()=>{
  const {d,spies}=fixture({noSignalMs:8});
  d.microphone();d.stop();await tick();
  assert.equal(spies.mic.length,0);
  d.microphone('en');await tick();
  const m=spies.mic[0];
  await pause(35);
  assert.equal(d.snapshot().mic.state,'no-signal');
  m.onStatus({status:'audio',level:25});
  assert.equal(d.snapshot().mic.state,'listening');
  m.onStatus({status:'stopped',code:'expired'});
  assert.equal(m.signal.aborted,true);
  assert.equal(d.snapshot().mic.state,'expired');
  assert.equal(d.snapshot().mic.level,undefined);
});
test('rejects invalid starts while app is busy and replaces raw mic failures with useful errors',async()=>{
  let busy=true;
  const {d,spies}=fixture({available:()=>!busy,voice:async()=>{throw Object.assign(Error('raw Windows exception'),{code:'runtime'});}});
  assert.throws(()=>d.screen(),/Finish or stop/);
  assert.throws(()=>d.microphone('evil'),/Choose/);
  assert.equal(spies.mic.length+spies.screen.length,0);
  busy=false;d.microphone('en');await tick();
  assert.equal(d.snapshot().mic.state,'error');
  assert.match(d.snapshot().mic.message,/Visual C\+\+/);
  assert.doesNotMatch(d.snapshot().mic.message,/raw Windows/);
});
