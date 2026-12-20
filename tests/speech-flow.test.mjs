import test from 'node:test'
import assert from 'node:assert/strict'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {setImmediate as tick} from 'node:timers/promises'
import {mkdtempSync,rmSync,readFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Voice,segmenter} from '../app/voice.mjs'
import {openDecoder} from '../app/voice-worker.mjs'
import {Assistant} from '../app/engine.mjs'
import {Diagnostics} from '../app/diag.mjs'
import {demoAdapter} from '../app/demo.mjs'

const block = rms => {
  const frame=Buffer.alloc(3200)
  for(let i=0;i<3200;i+=2) frame.writeInt16LE(i%4?rms:-rms,i)
  return frame
}
function child(){
  return Object.assign(new EventEmitter(),{
    stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true}
  })
}
const packet = text=>{
  const bytes=Buffer.from(text), header=Buffer.alloc(4)
  header.writeUInt32LE(bytes.length)
  return Buffer.concat([header,bytes])
}
test('resident protocol: split UTF-8 result, empty VAD, single flight and hard abort',async()=>{
  const c=child(),ctrl=new AbortController(),faults=[]
  const opening=openDecoder({signal:ctrl.signal,launch:()=>c,onFailure:e=>faults.push(e)})
  c.stdout.write(Buffer.from('GBST'));c.stdout.write(Buffer.from('T01\n'))
  const worker=await opening
  const one=worker.decode(block(1000))
  assert.equal(c.stdin.read().readUInt32LE(),3200)
  await assert.rejects(worker.decode(block(600)),{code:'helper'})
  for(const x of packet('سلام دنیا'))c.stdout.write(Buffer.from([x]))
  assert.equal(await one,'سلام دنیا')
  const two=worker.decode(block(0));c.stdout.write(packet(''))
  assert.equal(await two,'')
  const late=worker.decode(block(2));ctrl.abort();c.stdout.write(packet('Late'))
  await assert.rejects(late,{code:'aborted'})
  assert.ok(c.killed)
  assert.deepEqual(faults,[])
})
test('resident helper fails closed on invalid frame, unexpected output or bad startup',async()=>{
  for(const mode of ['corrupt','unsolicited','wrong-abi','failed-stdin']){
    const c=child(),ctrl=new AbortController(),errors=[]
    const opening=openDecoder({signal:ctrl.signal,launch:()=>c,onFailure:e=>errors.push(e)})
    c.stdout.write(Buffer.from(mode==='wrong-abi'?'BADSTT00':'GBSTT01\n'))
    if(mode==='wrong-abi')await assert.rejects(opening,{code:'helper'})
    else{
      const worker=await opening
      if(mode==='unsolicited'){
        c.stdout.write(packet('unexpected'))
        assert.equal(errors[0].code,'helper')
      }else{
        const result=worker.decode(block(1))
        if(mode==='failed-stdin')c.stdin.emit('error',Error('test pipe'))
        else c.stdout.write(Buffer.from([255,255,255,255]))
        await assert.rejects(result,{code:'helper'})
      }
    }
    assert.ok(c.killed)
  }
})

test('Stop aborts speech asset verification before a helper or mic can launch',async()=>{
  const started=Promise.withResolvers(),ctrl=new AbortController();
  const events=[];
  let launched=0,postVerificationChecks=0;
  const voice=new Voice({nativeDir:'/fixture',
    verify:(_dir,signal)=>new Promise((_,reject)=>{
      started.resolve(signal);
      signal?.addEventListener('abort',()=>reject(signal.reason),{once:true});
    }),
    check:async()=>{postVerificationChecks++;},
    launch:()=>{launched++;throw Error('must not launch after Stop');}
  });
  const done=voice.start({signal:ctrl.signal,onStatus:e=>events.push(e.status)});
  const verifying=await started.promise;
  assert.ok(verifying instanceof AbortSignal);
  ctrl.abort();
  await done;
  assert.equal(verifying.aborted,true);
  assert.equal(launched,0);
  assert.equal(postVerificationChecks,0);
  assert.deepEqual(events,['starting']);
});

async function active(t,decode,{handsFree=false,...extra}={}){
  const c=child(),ctrl=new AbortController(),heard=[],events=[]
  const v=new Voice({nativeDir:'/fixture',launch:()=>c,verify:async()=>{},check:async()=>{},
    resident:async()=>({decode}),...extra})
  const done=v.start({signal:ctrl.signal,handsFree,onStatus:e=>events.push(e),onText:s=>heard.push(s)})
  t.after(async()=>{ctrl.abort();await done.catch(()=>{})})
  await tick()
  c.stdout.write(Buffer.from('GBMIC01\n'))
  const write=(rms,n=1)=>{for(let i=0;i<n;i++)c.stdout.write(block(rms))}
  const phrase=()=>{write(1200,8);write(0,8)}
  return {heard,events,write,phrase,ctrl,c,done}
}
test('never dispatch during a tentative pause: correction invalidates the earlier candidate',async t=>{
  const sizes=[]
  const s=await active(t,async pcm=>{sizes.push(pcm.length);return sizes.length===1?'First':'Actually second'})
  s.write(1350,9);s.write(0,6);await tick()
  assert.equal(sizes.length,1)
  assert.deepEqual(s.heard,[])
  s.write(1560,7);s.write(0,8);await tick()
  assert.ok(sizes[1]>sizes[0])
  assert.deepEqual(s.heard,['Actually second'])
  assert.equal(s.events.find(e=>e.status==='recognized').overlapped,false)
})
test('a completed local draft is reused once after the full quiet boundary, not before',async t=>{
  let calls=0
  const s=await active(t,async()=>{calls++;return 'Local'})
  s.write(1300,8);s.write(0,7);await tick()
  assert.equal(calls,1);assert.deepEqual(s.heard,[])
  s.write(0,1);await tick()
  assert.deepEqual(s.heard,['Local'])
  assert.equal(calls,1)
  const final=s.events.find(e=>e.status==='recognized')
  assert.equal(final.backend,'resident');assert.equal(final.overlapped,true)
  assert.equal(final.depth,0)
})
test('a recognized phrase reports time since the end of speech, including the fixed quiet wait',async t=>{
  const s=await active(t,async()=>'Measured')
  s.phrase();await tick()
  const final=s.events.find(e=>e.status==='recognized')
  assert.ok(Number.isSafeInteger(final.afterQuietMs))
  assert.equal(final.afterSpeechMs,final.afterQuietMs+800)
})
test('quiet late correction below normal speech threshold discards the candidate, even above a fan',async t=>{
  for (const baseline of [0,245]) {
    const s=await active(t,async()=>'Unwanted prefix',{handsFree:true})
    s.write(1400,8)
    // Let a steady fan establish its own, elevated silence threshold.
    s.write(baseline,baseline?10:5)
    await tick()
    assert.deepEqual(s.heard,[])
    for(const rms of [80,115,82])s.write(baseline+rms)
    s.write(baseline,9);await tick()
    assert.deepEqual(s.heard,[])
    assert.ok(s.events.some(e=>e.status==='rejected'&&e.code==='soft-tail'))
    s.ctrl.abort()
  }
})
test('reviewable dictation re-decodes a low-energy trailing word with the full audio',async t=>{
  const frames=[]
  const s=await active(t,async pcm=>{frames.push(pcm.length/3200);return 'Draft '+frames.length})
  s.write(1400,8);s.write(0,5);await tick()
  for(const rms of [80,115,82])s.write(rms)
  s.write(0,8);await tick()
  assert.deepEqual(frames,[12,24])
  assert.deepEqual(s.heard,['Draft 2'])
})
test('busy decoder does not drop two subsequent finalized utterances; no stale partial after Stop',async t=>{
  const completions=[],audio=[]
  const s=await active(t,pcm=>{audio.push(pcm);return new Promise(r=>completions.push(r))})
  s.phrase();s.phrase();s.phrase()
  assert.equal(completions.length,1)
  assert.ok(s.events.some(e=>e.status==='queued'&&e.depth===3))
  completions[0]('One');await tick();completions[1]('Two');await tick();completions[2]('Three');await tick()
  assert.deepEqual(s.heard,['One','Two','Three'])
  s.phrase();s.phrase();s.ctrl.abort();completions[3]('Late');await s.done
  assert.deepEqual(s.heard,['One','Two','Three'])
  assert.ok(audio.every(b=>b.every(x=>x===0)))
})
test('backpressure stops and explicitly reports pending audio; never act on a late decoder reply',async t=>{
  let finish
  const s=await active(t,()=>new Promise(r=>{finish=r}))
  for(let i=0;i<4;i++)s.phrase()
  await s.done
  finish('Too late');await tick()
  assert.equal(s.events.at(-1).code,'queue-full')
  assert.deepEqual(s.heard,[])
  assert.ok(s.c.killed)
})
test('timer expires visibly with no automatic restart or late text',async t=>{
  let finish
  const s=await active(t,()=>new Promise(r=>{finish=r}),{duration:50})
  s.phrase();await s.done;finish('Late');await tick()
  assert.ok(s.c.killed)
  assert.equal(s.events.at(-1).code,'expired')
  assert.deepEqual(s.heard,[])
})
test('pre-mic fallback uses only local CLI; a mid-decode fault never retries an utterance',async t=>{
  let cli=0
  const first=await active(t,null,{resident:async()=>{throw Error('unavailable')},recognize:async()=>{cli++;return 'Local fallback'}})
  first.phrase();await tick()
  assert.deepEqual(first.heard,['Local fallback'])
  assert.equal(first.events.find(e=>e.status==='recognized').backend,'cli')
  const second=await active(t,async()=>{throw Error('broken pipe')},{recognize:async()=>{cli++}})
  second.phrase()
  await assert.rejects(second.done,{code:'helper'})
  assert.equal(cli,1);assert.deepEqual(second.heard,[])
})
test('relative end detection tolerates a low steady fan; a single spike is never a phrase',()=>{
  const jobs=[]
  const accept=segmenter({onAudio(){},onSpeech(){},onUtterance:pcm=>jobs.push(pcm)})
  for(let i=0;i<8;i++)accept(block(1600+(i%3)*80))
  for(let i=0;i<18;i++)accept(block(250+(i%4)))
  assert.equal(jobs.length,1)
  accept(block(2300))
  for(let i=0;i<20;i++)accept(block(0))
  assert.equal(jobs.length,1)
})

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'glide-voice-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  let voice,runs=0,captures=0
  const adapter=demoAdapter(),events=[]
  const a=new Assistant({root,emit:e=>events.push(e),voice:{async start(o){
    voice=o;o.onReady(o.culture)
    await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}))
  },async record(o){o.onReady(Date.now()+300000);await new Promise(r=>o.signal.addEventListener('abort',r,{once:true}));return {pcm:Buffer.alloc(3200)}},
  async transcribeRecording(){return 'Stop.'}},provider:{...adapter.provider,run:async()=>{runs++;return {text:'Test'}}},
    windows:{...adapter.windows,async capture(o){captures++;return adapter.windows.capture(o)}}})
  return {a,events,get voice(){return voice},get runs(){return runs},get captures(){return captures}}
}
test('standalone local Stop consumes no model calls or screenshots; dictation and ordinary phrases stay literal',async t=>{
  const f=fixture(t),a=f.a
  await a.connect()
  for(const phrase of ['Stop.', 'Stop Glidebridge!', 'توقف']){
    a.microphone('handsfree',{firstScreenshot:true});await tick()
    f.voice.onText(phrase)
    assert.ok(f.voice.signal.aborted);assert.equal(a.state.voice,'off')
  }
  assert.equal(f.runs,0);assert.equal(f.captures,0)
  a.microphone('dictate');await tick();await a.dictationAdd()
  assert.ok(f.events.some(e=>e.type==='dictation'&&e.text==='Stop.'));assert.equal(f.runs,0)
  a.microphone('handsfree',{firstScreenshot:true});await tick()
  f.voice.onText('Do not stop.');await a.pending
  assert.equal(f.runs,1);assert.equal(f.captures,1)
  a.stop()
})
test('only timing and known fields from voice diagnostics; reject unknown fields and raw transcripts',t=>{
  const root=mkdtempSync(join(tmpdir(),'glide-diagnostics-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const d=new Diagnostics({dir:root})
  d.record({stage:'voice',backend:'resident',status:'recognized',decodeMs:140,queueMs:0,depth:2,afterQuietMs:20,afterSpeechMs:820,overlapped:true,
    warmupMs:-100,raw:'private contents',text:'transcript',pcm:'audio'})
  d.record({stage:'voice',backend:'arbitrary',status:'arbitrary',decodeMs:'exfil',depth:10})
  d.record({stage:'voice-turn',phase:'first-text',ordinal:2,elapsedMs:543,body:'private'})
  d.record({stage:'voice-turn',phase:'arbitrary',ordinal:10,elapsedMs:10})
  d.record({stage:'voice-turn',phase:'turn-end',ordinal:2,elapsedMs:900,afterSpeechMs:1800,outcome:'completed'})
  d.record({stage:'voice-turn',phase:'turn-end',ordinal:3,elapsedMs:900,afterSpeechMs:100,outcome:'private'})
  const s=readFileSync(d.path,'utf8'),lines=s.trim().split('\n').map(l=>JSON.parse(l))
  assert.doesNotMatch(s,/arbitrary|private|transcript|audio|exfil|warmup/)
  assert.equal(lines[0].decodeMs,140)
  assert.equal(lines[0].afterSpeechMs,820)
  assert.equal(lines[2].phase,'first-text')
  assert.equal(lines[4].afterSpeechMs,1800);assert.equal(lines[4].outcome,'completed')
  assert.equal(Object.hasOwn(lines[5],'afterSpeechMs'),false);assert.equal(Object.hasOwn(lines[5],'outcome'),false)
})
test('a voice turn records local timing milestones without injecting them into the request',async t=>{
  const f=fixture(t),a=f.a,logs=[],prompt=[]
  a.diagnostics={record:e=>logs.push(e)}
  const original=a.provider.run
  a.provider.run=async req=>{prompt.push(req.input);req.onDelta('First');return original(req)}
  await a.connect()
  a.microphone('handsfree',{firstScreenshot:true});await tick()
  assert.equal(f.voice.handsFree,true)
  f.voice.onStatus({status:'recognized',decodeMs:300,afterQuietMs:200,afterSpeechMs:1000})
  f.voice.onText('An example request.');await a.pending;await tick()
  const records=logs.filter(e=>e.stage==='voice-turn')
  assert.deepEqual(records.map(e=>e.phase),['accepted','request','first-text','turn-end'])
  assert.ok(records.every(e=>e.ordinal===1&&Number.isSafeInteger(e.elapsedMs)&&e.elapsedMs>=0))
  assert.ok(records.every(e=>e.afterSpeechMs===e.elapsedMs+1000))
  assert.equal(records.at(-1).outcome,'completed')
  assert.equal(a.snapshot().timing.speechToSubmitMs,1000)
  assert.equal(a.snapshot().timing.speechToEndMs,a.snapshot().timing.elapsedMs+1000)
  assert.doesNotMatch(JSON.stringify(records),/An example/)
  assert.doesNotMatch(JSON.stringify(prompt),/spokenAt|elapsedMs|voiceNumber|voice-turn|afterSpeechMs/)
  a.stop()
})
test('a hands-free [not-for-me] reply is kept as an ignored event, shows no reply and ends with outcome ignored',async t=>{
  const f=fixture(t),a=f.a,logs=[]
  a.diagnostics={record:e=>logs.push(e)}
  a.provider.run=async()=>({text:' [not-for-me]\n'})
  await a.connect()
  a.microphone('handsfree',{firstScreenshot:true});await tick()
  f.voice.onText('Pass me the salt, please.');await a.pending;await tick()
  const kept=a.history.recent().filter(e=>e.role==='assistant')
  assert.equal(kept.length,1);assert.equal(kept[0].ignored,true);assert.equal(kept[0].text,'[not-for-me]')
  const shown=a.snapshot().messages
  assert.deepEqual(shown.map(m=>[m.role,m.ignored===true]),[['user',false],['assistant',true]])
  assert.equal(a.snapshot().timing.status,'ignored')
  assert.equal(logs.filter(e=>e.stage==='voice-turn').at(-1).outcome,'ignored')
  assert.doesNotMatch(JSON.stringify(logs),/salt/)
  assert.equal(a.state.notice,'')
  a.stop()
})
test('hands-free: a spoken phrase while a question is open goes to the model as a normal message',async t=>{
  const f=fixture(t),a=f.a,prompts=[]
  const ask={type:'function_call',namespace:'glidebridge',call_id:'ask-1',name:'ask',
    arguments:JSON.stringify({question:'Send the email?',options:['Yes','No'],multi:false})}
  a.provider.run=async({input})=>{prompts.push(input);return prompts.length===1?{calls:[ask]}:{text:'Ok.'}}
  await a.connect()
  a.microphone('handsfree',{firstScreenshot:true});await tick()
  f.voice.onText('Glide, write to Sam.');await a.pending
  assert.equal(a.state.ask.id,'q1')
  f.voice.onText('Yes, send it.');await a.pending
  const said=a.history.recent().filter(e=>e.role==='user')
  assert.deepEqual(said.map(e=>[e.text,e.origin]),[['Glide, write to Sam.','hands-free'],['Yes, send it.','hands-free']])
  assert.ok(prompts.at(-1).some(i=>i.role==='user'&&typeof i.content==='string'&&i.content.endsWith('Yes, send it.')))
  assert.equal(a.state.ask.id,'q1','only the model (ask_close), a click, a new ask, Stop or the timeout closes it')
  a.stop()
  assert.equal(a.state.ask,null)
})
test('the same marker in chat mode is ordinary text',async t=>{
  const f=fixture(t),a=f.a
  a.provider.run=async()=>({text:'[not-for-me]'})
  await a.connect()
  a.send('hello');await a.pending
  const last=a.snapshot().messages.at(-1)
  assert.equal(last.role,'assistant');assert.equal(last.ignored,undefined);assert.equal(a.snapshot().timing.status,'completed')
  a.stop()
})
