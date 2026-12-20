import {setTimeout as pause} from 'node:timers/promises';
import {StepStream} from './step-stream.mjs';

const integer=(lo,hi,description)=>({type:'integer',minimum:lo,maximum:hi,description});
const string=(max,description)=>({type:'string',maxLength:max,description});
const enumValue=(...enums)=>({type:'string',enum:enums});
const object=(properties,required=Object.keys(properties))=>({type:'object',additionalProperties:false,properties,required});
const x=integer(0,16384,'X in pixels of the newest frame image; 0 is the left edge.');
const y=integer(0,16384,'Y in pixels of the newest frame image; 0 is the top edge.');
const tag=k=>enumValue(k);
const delay=integer(0,2500,'Pause before the screenshot, in milliseconds (default 0).');
const truth={type:'boolean',description:'Expected guard value (default true).'};
const guard={...enumValue('desktopStable','displayStable','windowStable','cursorStable','focusOutsideAssistant','editableFocused'),
  description:'Local check against the frame; a false or unreadable value stops the batch. desktopStable, displayStable: monitors unchanged. windowStable: same front window. cursorStable: pointer near where the last step left it. focusOutsideAssistant: keyboard focus is not in Glidebridge. editableFocused is only a hint and never stops: true when Windows reports a writable text field at the plain click before it.'};
export const formatSchema={...enumValue('jpeg','png'),description:'Image encoding. Default jpeg. Use png with a region to read small text.'};
export const regionSchema=object({x:integer(0,16384,'Left edge in physical display pixels.'),y:integer(0,16384,'Top edge in physical display pixels.'),
  width:integer(1,1440,'Width in physical display pixels.'),height:integer(1,1440,'Height in physical display pixels.')});
const mouse=(k,extra={})=>object({kind:tag(k),x,y,...extra});
export const stepSchemas=Object.freeze([
  ...['click','rightClick','doubleClick','move'].map(k=>mouse(k)),
  mouse('drag',{toX:x,toY:y}),
  mouse('scroll',{delta:integer(-20,20,'Wheel notches, not zero: positive scrolls up, negative scrolls down.')}),
  object({kind:tag('type'),text:string(2000,'Text to type into the target clicked earlier in this batch. It is entered as plain text, never run as a command.')}),
  object({kind:tag('key'),keys:string(60,'One key or chord joined with +, for example ENTER, CTRL+L or SHIFT+TAB. Modifiers: CTRL, SHIFT, ALT, WIN. Keys: A-Z, 0-9, F1-F24, ENTER, TAB, ESC, SPACE, BACKSPACE, DELETE, INSERT, HOME, END, PAGEUP, PAGEDOWN, LEFT, UP, RIGHT, DOWN, COMMA, PERIOD, SEMICOLON, SLASH, BACKSLASH, MINUS, EQUALS, QUOTE, BACKTICK, BRACKETLEFT, BRACKETRIGHT.')}),
  object({kind:tag('check'),guard,expected:truth},['kind','guard']),
  object({kind:tag('wait'),ms:integer(1,2500,'Interruptible pause in milliseconds.')}),
  object({kind:tag('wait_until'),guard,expected:truth,timeoutMs:integer(100,3000,'Longest time to wait for the guard, in milliseconds.')},['kind','guard','timeoutMs']),
  object({kind:tag('screenshot'),delayMs:delay,region:regionSchema,format:formatSchema,
    waitForChangeMs:integer(100,2500,'Wait up to this many milliseconds for the view to change before the final image. Leave region out to keep the same crop. Only the last image is returned.')},['kind'])
]);
export const batchSchema=object({
  frame:string(80,'The frame ID from the newest screen snapshot metadata.'),
  steps:{type:'array',minItems:1,maxItems:12,items:{anyOf:stepSchemas},
    description:'Steps in the order they run. Kinds: click, rightClick, doubleClick, move, drag, scroll, type, key, check, wait, wait_until, and screenshot as the last step only.'}
});

/** Minimal, closed validator shared by tool declarations and dispatch. */
export function validSchema(v,s) {
  if (s.anyOf)return s.anyOf.some(t=>validSchema(v,t));
  if(s.type==='object')return v!==null&&typeof v==='object'&&!Array.isArray(v)&&
    s.required.every(k=>Object.hasOwn(v,k))&&Object.entries(v).every(([k,i])=>Object.hasOwn(s.properties,k)&&validSchema(i,s.properties[k]));
  if(s.type==='array')return Array.isArray(v)&&v.length>=s.minItems&&v.length<=s.maxItems&&v.every(i=>validSchema(i,s.items));
  if(s.type==='boolean')return typeof v==='boolean';
  if(s.type==='integer')return Number.isSafeInteger(v)&&v>=s.minimum&&v<=s.maximum;
  return typeof v==='string'&&v.length>0&&(s.maxLength===undefined||v.length<=s.maxLength)&&(!s.enum||s.enum.includes(v));
}
const noSteps=()=>Error('Invalid batch schema. No steps started.');
const tooLong=()=>Error('Batch may wait for at most 6.5 seconds.');
/** One source of truth for the batch rules. validateBatch runs it over a whole batch; a streamed batch (#18) feeds it one step at a time.
 *  deferWait: report the 6.5 s wait total at end() only (the full path), instead of at the step that crosses it (the streamed path, which must not run a step the full batch would refuse). */
export function batchChecker(frame,{deferWait=false}={}) {
  let waiting=0,hasClick=false,count=0,shot=false;
  const stepSchema={anyOf:stepSchemas};
  return {
    frame(id){
      if(!frame||id!==frame.id)throw Object.assign(Error('Stale or missing frame. Capture again before acting.'),{code:'frame-stale',effect:'none'});
    },
    // The fields seen before "steps" opens: only frame (and later steps) belong in a batch, and the frame must be the newest one.
    header(fields){
      if(fields===null||typeof fields!=='object'||Object.keys(fields).some(k=>k!=='frame'&&k!=='steps')||!validSchema(fields.frame,batchSchema.properties.frame))throw noSteps();
      this.frame(fields.frame);
    },
    // last: true or false when the position is known (full batch); leave it out while streaming, where a screenshot is held and any later step is refused.
    step(step,{last}={}) {
      if(!validSchema(step,stepSchema)||count>=batchSchema.properties.steps.maxItems)throw noSteps();
      if(shot||(step.kind==='screenshot'&&last===false))throw Error('Screenshot may appear only once, at the end of a batch.');
      const width=frame?.width,height=frame?.height;
      if(step.kind==='screenshot'){
        shot=true;
        waiting+=(step.delayMs??0)+(step.waitForChangeMs??0);
        if(step.region&&frame.display&&(step.region.x+step.region.width>frame.display.width||step.region.y+step.region.height>frame.display.height))
          throw Error('Screenshot crop exceeds the selected monitor.');
      }
      if(step.kind==='click')hasClick=true;
      else if(['move','drag','scroll','rightClick','doubleClick'].includes(step.kind))hasClick=false;
      if(step.guard==='editableFocused'&&(!hasClick||step.expected===false))
        throw Error('editableFocused needs a prior plain click at the same point and a positive check. No steps started.');
      if(step.kind==='wait')waiting+=step.ms;
      if(step.kind==='wait_until')waiting+=step.timeoutMs;
      if(step.kind==='scroll'&&step.delta===0)throw Error('Scroll must specify a nonzero delta.');
      if((step.x!==undefined&&(step.x>=width||step.y>=height))||
         (step.toX!==undefined&&(step.toX>=width||step.toY>=height))) throw Error('A point is outside the observed image. No steps started.');
      if(step.kind==='key'&&!/^[A-Z0-9 +]{1,60}$/i.test(step.keys))throw Error('Invalid chord. No steps started.');
      count++;
      if(!deferWait&&waiting>6500)throw tooLong();
    },
    // The steps array is closed: at least one step, and the whole wait budget.
    end() {
      if(count<1)throw noSteps();
      if(waiting>6500)throw tooLong();
    }
  };
}
export function validateBatch(args,frame) {
  if(!validSchema(args,batchSchema))throw noSteps();
  const check=batchChecker(frame,{deferWait:true});
  check.frame(args.frame);
  for(const [i,step] of args.steps.entries())check.step(step,{last:i===args.steps.length-1});
  check.end();
  return args.steps;
}
/** #18 step source for a streaming `desktop_batch` call. Feed it the argument text as it arrives; it parses, checks each step with the
 *  same rules as validateBatch (batchChecker) and hands steps to runSteps/runBatch ({source: feed}) only after they, and every step before
 *  them, passed. On the first problem (bad JSON, a rule, a stale or late frame, the call ending early, fail()) the feed drops the steps that
 *  were not taken yet and next()/rest() reject, so nothing unchecked ever runs.
 *    feed.write(text)   argument text so far           feed.end()      the argument is complete (an early end is an error)
 *    feed.fail(error)   the stream broke               feed.error      first problem, or null
 *    feed.ready         "frame" was valid before "steps" opened (the first step may be taken)
 *    feed.accepted      every step that passed the checker, in order     feed.closed   the steps array is complete and valid
 *    feed.total         number of steps once closed, otherwise undefined   feed.fields   top-level fields seen so far */
export function stepFeed({frame,signal}={}) {
  const check=batchChecker(frame),parser=new StepStream();
  const queue=[],accepted=[],fields={},listeners=[];
  let error=null,closed=false,ready=false;
  const notify=()=>{for(const wake of listeners.splice(0))wake();};
  const fail=err=>{if(error)return;error=err instanceof Error?err:Error(String(err));queue.length=0;notify();};
  const stopped=()=>Object.assign(Error('Stopped.'),{code:'aborted'});
  signal?.addEventListener('abort',notify,{once:true});
  function handle(event) {
    try{
      if(event.type==='error')throw Error(event.message+' No further steps will run.');
      if(event.type==='field'){
        fields[event.key]=event.value;
        if(!event.beforeSteps)throw Error('Fields after "steps" are not allowed. No further steps will run.');
      }else if(event.type==='steps-start'){
        if(!('frame' in fields))throw Error('The frame ID must come before the steps. No steps started.');
        check.header(fields);ready=true;
      }else if(event.type==='step'){
        check.step(event.value);accepted.push(event.value);queue.push(event.value);
      }else if(event.type==='steps-end'){
        check.end();closed=true;
      }
    }catch(err){fail(err);return false;}
    return true;
  }
  const take=events=>{for(const event of events){if(error||!handle(event))break;}notify();};
  const wait=()=>new Promise(resolve=>listeners.push(resolve));
  return {
    write(text){if(!error)take(parser.push(text));},
    end(){
      if(error)return;
      take(parser.end());
      if(!error&&!closed)fail(Error('The tool call ended before the steps were complete.'));
    },
    fail,
    get error(){return error;},
    get ready(){return ready;},
    get closed(){return closed;},
    get accepted(){return [...accepted];},
    get fields(){return {...fields};},
    get total(){return closed?accepted.length:undefined;},
    async next(){
      for(;;){
        if(signal?.aborted)throw stopped();
        if(queue.length)return {done:false,value:queue.shift()};
        if(error)throw error;
        if(closed)return {done:true};
        await wait();
      }
    },
    // Waits for the steps array to close and returns the steps not taken yet, without taking them.
    async rest(){
      for(;;){
        if(signal?.aborted)throw stopped();
        if(error)throw error;
        if(closed)return [...queue];
        await wait();
      }
    }
  };
}
export const canReobserveAbsentEffect = err=>err?.effect==='none'&&['cursor-stale','focus-stale','frame-stale','user-active'].includes(err.code);
const resultError=e=>String(e?.message??e).slice(0,300);
export const takeoverText={
  resumed:'The user took over the mouse or keyboard, so the batch paused. Steps marked sent did happen: never send them again. The other steps were not sent. The user has now been idle for 1.5 seconds and this is a fresh view: look at it and continue only from what it shows. If the user seems to be doing the task, stop or ask.',
  busy:'The user took over the mouse or keyboard and is still using it (or the input watch stopped), so the batch paused. Steps marked sent did happen: never send them again. The other steps were not sent. Send no more input now: wait, or ask the user whether to continue.'};

// #11 takeover watch around the batch. Only the resident helper can watch (input hooks);
// without it (spawn fallback, tests, demo without the seam) the batch runs unwatched.
const watchFor=o=>typeof o.windows.watchUser==='function'&&Promise.resolve(o.windows.watchUser({signal:o.signal})).then(v=>v===true,()=>false);
// A whole batch, or (o.source, #18) a step source such as stepFeed whose steps were already checked one by one. With a source the watch is armed when the first step is ready.
// The whole batch holds the shared desktop lock when the adapter has one (Windows.exclusive): batches of different chats never overlap.
// The pointer restore runs inside the same lock, so it ends before another chat's batch may set the agent pointer.
export function runBatch(o){
  if(typeof o.windows.exclusive!=='function')return batch(o);
  return o.windows.exclusive(async()=>{
    try{return await batch(o);}
    finally{await Promise.resolve(o.windows.restoreCursor?.()).catch(()=>{});}
  },{signal:o.signal});
}
async function batch(o){
  let watching=false,armed=false;
  try{
    if(o.source)return await runSteps({...o,arm:async()=>{armed=true;return watching=await watchFor(o)}});
    const steps=validateBatch(o.args,o.frame);
    watching=armed=await watchFor(o);
    return await runSteps({...o,source:steps,watching});
  }
  finally{if(armed&&watching)await Promise.resolve(o.windows.unwatchUser?.()).catch(()=>{});}
}

// A step source is an array, or an async iterator {next()} with optional rest() (waits until the list is closed and returns the steps not yet taken, without taking them) and total (known once closed).
function toSource(source){
  if(!Array.isArray(source))return {next:()=>source.next(),rest:()=>source.rest?.()??[],get total(){return source.total}};
  let at=0;
  return {next:async()=>at<source.length?{done:false,value:source[at++]}:{done:true},rest:async()=>source.slice(at),total:source.length};
}

export async function runSteps({source,arm,watching=false,frame,windows,signal,hardSignal=signal,observe,onStep=()=>{},delay=pause}){
  const steps=toSource(source);
  const results=[];
  let fresh=frame,shot=null,blockedAnchor=null,status='complete',sourceError,idle=0,armedYet=!arm;
  let keyboardAnchored=false,canCompare=true,stopNote='';
  const started=Date.now();
  const pauseFor=ms=>delay(ms,undefined,{signal});
  // Waiting for the model to write the next step is not execution time.
  const waitFor=async work=>{const t=Date.now();try{return await work();}finally{idle+=Date.now()-t;}};
  // Never widen a crop by default. A model may request a different view
  // explicitly, but it cannot compare different regions as if unchanged.
  const {region,display}=frame;
  const cropped=region&&(!display||region.x!==0||region.y!==0||region.width!==display.width||region.height!==display.height);
  async function finalView({delayMs=0,waitForChangeMs=0,region:asked,format}={}){
    if(delayMs)await pauseFor(delayMs);
    signal.throwIfAborted();
    // A change check needs the original crop and a kept anchor. Otherwise wait the same time and capture once.
    const newCrop=asked&&Object.keys(asked).some(k=>asked[k]!==region?.[k]);
    let note='';
    if(waitForChangeMs&&(newCrop||!canCompare)){
      await pauseFor(waitForChangeMs);signal.throwIfAborted();
      note=(newCrop?'A new crop cannot be compared with the old view':'The anchor changed')+', so waitForChangeMs was a plain pause. ';
      waitForChangeMs=0;
    }
    const confirmation=canCompare?{nonce:fresh.nonce,waitForChangeMs}:null;
    const view=await observe(asked??(cropped?region:undefined),undefined,false,null,confirmation,format);
    signal.throwIfAborted();
    const change=view?.observation?.change??null;
    return {view,change,message:note+(({
      changed:'Pixels changed. Verify the requested outcome in the final image.',
      unchanged:'No visible change detected. Do not assume the input succeeded or repeat it blindly.',
      'not-comparable':'View changed. Do not infer an outcome from the pixel difference.'
    })[change]??(waitForChangeMs?'Captured the final view. Verify the requested outcome in the image.':'Captured once after the ordered steps.'))};
  }
  // editableFocused is a hint: an unreadable field is null, not a stop. The user taking over or Stop still ends the batch.
  async function readGuard(name,limit=signal){
    try{
      const value=(await windows.inspect({frame:fresh,signal:limit,guard:name}))?.[name];
      limit.throwIfAborted();
      return typeof value==='boolean'?value:null;
    }catch(err){
      if(name!=='editableFocused'||limit.aborted||err?.code==='user-active')throw err;
      return null;
    }
  }
  for(let index=0;;index++){
    if(signal.aborted){status='interrupted';break;}
    let step;
    try{
      const next=await waitFor(()=>steps.next());
      if(next.done)break;
      step=next.value;
    }catch(err){
      if(signal.aborted||hardSignal.aborted)status='interrupted';
      else{status='failed';sourceError=resultError(err);}
      break;
    }
    if(signal.aborted){status='interrupted';break;}
    if(Date.now()-started-idle>22000){status='failed';break;}
    if(!armedYet){armedYet=true;watching=await arm();}
    const kind=step.kind;
    // Real user input since the watch started: stop before this step; nothing of it is sent.
    if(watching&&windows.userActive()){
      status='paused-by-user';
      const held={index:index+1,kind,ok:false,message:'You are using the mouse or keyboard. Glidebridge paused and sent nothing for this step.',effect:'none',code:'user-active'};
      results.push(held);onStep(held);break;
    }
    let done, lostAnchor=false, dispatched=false, attempted=false, hint;
    try{
      let message;
      if(kind==='wait'){
        await pauseFor(step.ms);message='Wait elapsed.';
      }else if(kind==='check'||kind==='wait_until'){
        const expected=step.expected??true;
        let value=null;
        if(kind==='wait_until'){
          const budget=AbortSignal.timeout(step.timeoutMs);
          const limit=AbortSignal.any([signal,budget]);
          try {
            for(;;){
              value=await readGuard(step.guard,limit);
              if(value===null&&step.guard!=='editableFocused')throw Error('Guard unknown: '+step.guard+' could not be read.');
              if(value===expected)break;
              await delay(100,undefined,{signal:limit});
            }
          }catch(err){
            if(!budget.aborted||signal.aborted)throw err;
            if(step.guard!=='editableFocused')throw Error('Guard timed out: '+step.guard+' stayed '+value+'.');
          }
        } else value=await readGuard(step.guard);
        if(step.guard==='editableFocused'){
          hint=value;
          message=value===true?'Windows shows a writable text field.':value===false?
            'Windows does not report a writable text field here (canvas or custom text boxes often do not). Check the image after typing.':'Could not read the field.';
        }else{
          if(value===null)throw Error('Guard unknown: '+step.guard+' could not be read.');
          if(value!==expected)throw Error('Check failed: '+step.guard+' is '+value+', expected '+expected+'.');
          message='Guard passed: '+step.guard+'.';
        }
      }else if(kind==='screenshot'){
        ({view:shot,message}=await finalView(step));
      }else{
        if((kind==='type'||kind==='key')&&!keyboardAnchored)throw Error('Click or drag in the intended window in this batch before entering keyboard input.');
        hardSignal.throwIfAborted();signal.throwIfAborted();
        // A new message cancels at the next safe boundary. Only emergency Stop
        // terminates a native dispatch already in progress. Record its result first.
        attempted=true;
        const outcome=await windows.act({frame:fresh,action:step,signal:hardSignal,batch:true});
        if(typeof outcome?.message!=='string')throw Error('Windows did not verify the step.');
        dispatched=true;
        lostAnchor=!outcome.frame;
        if(lostAnchor)canCompare=false;
        if(!lostAnchor)fresh={...outcome.frame,id:frame.id};
        // A click, or a drag that ends in the window it started in, anchors keys and typing (the native side sends pointedTarget '' otherwise).
        if(kind==='click'||kind==='drag')keyboardAnchored=!lostAnchor&&outcome.frame.pointedTarget!=='';
        else if(!['key','type'].includes(kind))keyboardAnchored=false;
        message=outcome.message;
      }
      done={index:index+1,kind,ok:true,message,...(hint!==undefined?{value:hint}:{}),...(dispatched?{dispatch:'sent',effect:'unverified'}:{})};
    }catch(err){
      status=signal.aborted||hardSignal.aborted?'interrupted':
        watching&&(err?.code==='user-active'||windows.userActive())?'paused-by-user':'failed';
      const stale=canReobserveAbsentEffect(err);
      if(stale&&err.code!=='user-active'){
        const {displayId,display,region,foreground,displayState,desktopState}=fresh??{};
        blockedAnchor={displayId,display,region,foreground,displayState,desktopState};
      }
      // Refused before windows.act was called: nothing of this step was sent.
      const effect=stale||!attempted||['wait','check','wait_until','screenshot'].includes(kind)?'none':'unverified; check the visible result';
      done={index:index+1,kind,ok:false,message:resultError(err),effect,...(stale?{code:err.code}:{})};
    }
    results.push(done);onStep(done);
    if(lostAnchor){
      // Focus change can be the intended effect (for example opening a window).
      // Never deliver more input against an unknown anchor. A bounded wait and
      // final passive capture on the still-armed display may finish normally.
      let remaining;
      try{remaining=await waitFor(()=>steps.rest());}
      catch(err){
        if(signal.aborted||hardSignal.aborted)status='interrupted';
        else{status='failed';sourceError=resultError(err);}
        break;
      }
      if(remaining.some(x=>!['wait','screenshot'].includes(x.kind))){
        status='failed';stopNote='The front window or focus changed after step '+(index+1)+', so the later input steps were not sent. ';break;
      }
    }
    if(!done.ok)break;
  }
  // Input without a closing screenshot still gets one view of the outcome. It is
  // not a step: counts stay the same, and a failed or stopped batch gets none.
  let autoView;
  if(status==='complete'&&!shot&&results.some(r=>r.dispatch==='sent')){
    try{
      const view=await finalView(canCompare?{waitForChangeMs:800}:{delayMs:400});
      shot=view.view;autoView={change:view.change,message:'Automatic view after the steps. '+view.message};
    }catch(err){
      if(!signal.aborted&&!hardSignal.aborted)autoView={change:null,message:'Automatic view failed: '+resultError(err)+' Capture before more input.'};
    }
  }
  // Paused by the user: wait for 1.5 s without user input (bounded), then one passive view
  // that is never compared with the old frame. Sent steps are never replayed.
  let takeover;
  if(status==='paused-by-user'&&!signal.aborted&&!hardSignal.aborted){
    let resumed=false;
    try{resumed=await windows.userIdle({signal})===true;}catch{/* Stop, or the watch is gone */}
    canCompare=false;shot=null;
    if(!signal.aborted&&!hardSignal.aborted){
      let viewError='';
      try{shot=(await finalView({})).view;}catch(err){if(!signal.aborted&&!hardSignal.aborted)viewError=' Fresh view failed: '+resultError(err)+' Capture before more input.';}
      takeover={resumed,message:(resumed?takeoverText.resumed:takeoverText.busy)+viewError};
    }
  }
  // A failed batch that sent input gets one passive view, never compared with the old frame, so the model
  // replans from what is on screen. A Stop or new message (interrupted) ends the turn instead.
  let afterStop;
  if(status==='failed'&&!signal.aborted&&!hardSignal.aborted&&results.some(r=>r.dispatch==='sent'||!r.ok&&r.effect!=='none')){
    canCompare=false;shot=null;
    let viewError='';
    try{shot=(await finalView({delayMs:400})).view;}catch(err){if(!signal.aborted&&!hardSignal.aborted)viewError=' Fresh view failed: '+resultError(err)+' Capture before more input.';}
    afterStop={message:stopNote+'Steps marked sent did happen; never send them again. Replan from this image.'+viewError};
  }
  if(signal.aborted||hardSignal.aborted)status='interrupted';
  const withShot=status==='complete'||status==='paused-by-user'||status==='failed'&&Boolean(afterStop);
  return {status,results,completed:results.filter(r=>r.ok).length,unstarted:Math.max(0,(steps.total??results.length)-results.length),
    shot:withShot?shot:null,...(autoView&&status==='complete'?{autoView}:{}),...(takeover&&status==='paused-by-user'?{takeover}:{}),
    ...(afterStop&&status==='failed'?{afterStop}:{}),blockedAnchor,...(sourceError?{sourceError}:{})};
}
