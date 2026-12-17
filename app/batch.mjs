import {setTimeout as pause} from 'node:timers/promises';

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
  description:'Local check against the frame. desktopStable and displayStable: the monitor layout and this display are unchanged. windowStable: the same window is still in front. cursorStable: the pointer is where the last step left it. focusOutsideAssistant: keyboard focus is not in Glidebridge. editableFocused: the plain click before it landed in an editable text field.'};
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
export function validateBatch(args,frame) {
  if(!validSchema(args,batchSchema))throw Error('Invalid batch schema. No steps started.');
  if(!frame||args.frame!==frame.id)throw Object.assign(Error('Stale or missing frame. Capture again before acting.'),{code:'frame-stale',effect:'none'});
  const width=frame.width,height=frame.height;
  let waiting=0,hasClick=false;
  for(const [i,step] of args.steps.entries()){
    if(step.kind==='screenshot'){
      if(i!==args.steps.length-1) throw Error('Screenshot may appear only once, at the end of a batch.');
      waiting+=(step.delayMs??0)+(step.waitForChangeMs??0);
      if(step.waitForChangeMs&&step.region&&
        Object.keys(step.region).some(k=>step.region[k]!==frame.region?.[k]))
        throw Error('Wait for change needs the original crop. Omit region or request a different view without waiting. No steps started.');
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
  }
  if(waiting>6500)throw Error('Batch may wait for at most 6.5 seconds.');
  return args.steps;
}
export const canReobserveAbsentEffect = err=>err?.effect==='none'&&['cursor-stale','focus-stale','frame-stale','user-active'].includes(err.code);
const resultError=e=>String(e?.message??e).slice(0,300);
export const takeoverText={
  resumed:'The user took over the mouse or keyboard, so the batch paused. Steps marked sent did happen: never send them again. The other steps were not sent. The user has now been idle for 1.5 seconds and this is a fresh view: look at it and continue only from what it shows. If the user seems to be doing the task, stop or ask.',
  busy:'The user took over the mouse or keyboard and is still using it (or the input watch stopped), so the batch paused. Steps marked sent did happen: never send them again. The other steps were not sent. Send no more input now: wait, or ask the user whether to continue.'};

// #11 takeover watch around the batch. Only the resident helper can watch (input hooks);
// without it (spawn fallback, tests, demo without the seam) the batch runs unwatched.
export async function runBatch(o){
  const steps=validateBatch(o.args,o.frame);
  const watching=typeof o.windows.watchUser==='function'&&await Promise.resolve(o.windows.watchUser({signal:o.signal})).then(v=>v===true,()=>false);
  try{return await runSteps({...o,steps,watching});}
  finally{if(watching)await Promise.resolve(o.windows.unwatchUser?.()).catch(()=>{});}
}

async function runSteps({steps,watching,frame,windows,signal,hardSignal=signal,observe,onStep=()=>{},delay=pause}){
  const results=[];
  let fresh=frame,shot=null,blockedAnchor=null,status='complete';
  let keyboardAnchored=false,canCompare=true;
  const started=Date.now();
  const pauseFor=ms=>delay(ms,undefined,{signal});
  // Never widen a crop by default. A model may request a different view
  // explicitly, but it cannot compare different regions as if unchanged.
  const {region,display}=frame;
  const cropped=region&&(!display||region.x!==0||region.y!==0||region.width!==display.width||region.height!==display.height);
  async function finalView({delayMs=0,waitForChangeMs=0,region:asked,format}={}){
    if(delayMs)await pauseFor(delayMs);
    signal.throwIfAborted();
    if(!canCompare&&waitForChangeMs)
      throw Error('Focus was not re-established. No timed observation. Inspect the intended window before continuing.');
    const confirmation=canCompare?{nonce:fresh.nonce,waitForChangeMs}:null;
    const view=await observe(asked??(cropped?region:undefined),undefined,false,null,confirmation,format);
    signal.throwIfAborted();
    const change=view?.observation?.change??null;
    return {view,change,message:({
      changed:'Pixels changed. Verify the requested outcome in the final image.',
      unchanged:'No visible change detected. Do not assume the input succeeded or repeat it blindly.',
      'not-comparable':'View changed. Do not infer an outcome from the pixel difference.'
    })[change]??(waitForChangeMs?'Captured the final view. Verify the requested outcome in the image.':'Captured once after the ordered steps.')};
  }
  async function guardPass(name,expected=true){
    const state=await windows.inspect({frame:fresh,signal,guard:name});
    signal.throwIfAborted();
    return typeof state?.[name]==='boolean' && state[name]===expected;
  }
  for(const [index,step] of steps.entries()){
    if(signal.aborted){status='interrupted';break;}
    if(Date.now()-started>22000){status='failed';break;}
    const kind=step.kind;
    // Real user input since the watch started: stop before this step; nothing of it is sent.
    if(watching&&windows.userActive()){
      status='paused-by-user';
      const held={index:index+1,kind,ok:false,message:'You are using the mouse or keyboard. Glidebridge paused and sent nothing for this step.',effect:'none',code:'user-active'};
      results.push(held);onStep(held);break;
    }
    let done, lostAnchor=false, dispatched=false;
    try{
      let message;
      if(kind==='wait'){
        await pauseFor(step.ms);message='Wait elapsed.';
      }else if(kind==='check'||kind==='wait_until'){
        if(kind==='wait_until'){
          const budget=AbortSignal.timeout(step.timeoutMs);
          const limit=AbortSignal.any([signal,budget]);
          try {
            for(;;){
              const observation=await windows.inspect({frame:fresh,signal:limit,guard:step.guard});
              limit.throwIfAborted();
              const value=observation?.[step.guard];
              if(typeof value!=='boolean')throw Error('Cannot read guard '+step.guard+'.');
              if(value===(step.expected??true))break;
              await delay(100,undefined,{signal:limit});
            }
          }catch(err){if(budget.aborted&&!signal.aborted)throw Error('Guard timed out: '+step.guard+'.');throw err;}
        } else if(!await guardPass(step.guard,step.expected??true)) {
          throw Error('Guard false or unknown: '+step.guard+'.');
        }
        message='Guard passed: '+step.guard+'.';
      }else if(kind==='screenshot'){
        ({view:shot,message}=await finalView(step));
      }else{
        if((kind==='type'||kind==='key')&&!keyboardAnchored)throw Error('Click the intended field in this batch before entering keyboard input.');
        hardSignal.throwIfAborted();signal.throwIfAborted();
        // A new message cancels at the next safe boundary. Only emergency Stop
        // terminates a native dispatch already in progress. Record its result first.
        const outcome=await windows.act({frame:fresh,action:step,signal:hardSignal,batch:true});
        if(typeof outcome?.message!=='string')throw Error('Windows did not verify the step.');
        dispatched=true;
        lostAnchor=!outcome.frame;
        if(lostAnchor)canCompare=false;
        if(!lostAnchor)fresh={...outcome.frame,id:frame.id};
        if(kind==='click')keyboardAnchored=true;
        else if(!['key','type'].includes(kind))keyboardAnchored=false;
        message=outcome.message;
      }
      done={index:index+1,kind,ok:true,message,...(dispatched?{dispatch:'sent',effect:'unverified'}:{})};
    }catch(err){
      status=signal.aborted||hardSignal.aborted?'interrupted':
        watching&&(err?.code==='user-active'||windows.userActive())?'paused-by-user':'failed';
      const stale=canReobserveAbsentEffect(err);
      if(stale&&err.code==='cursor-stale'){
        const {displayId,display,region,foreground,displayState,desktopState}=fresh??{};
        blockedAnchor={displayId,display,region,foreground,displayState,desktopState};
      }
      const effect=stale||['wait','check','wait_until','screenshot'].includes(kind)?'none':'unverified; check the visible result';
      done={index:index+1,kind,ok:false,message:resultError(err),effect,...(stale?{code:err.code}:{})};
    }
    results.push(done);onStep(done);
    if(lostAnchor&&index<steps.length-1){
      // Focus change can be the intended effect (for example opening a window).
      // Never deliver more input against an unknown anchor. A bounded wait and
      // final passive capture on the still-armed display may finish normally.
      const remaining=steps.slice(index+1);
      if(remaining.at(-1)?.kind!=='screenshot'||remaining.some(x=>!['wait','screenshot'].includes(x.kind))){
        status='failed';break;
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
  if(signal.aborted||hardSignal.aborted)status='interrupted';
  const withShot=status==='complete'||status==='paused-by-user';
  return {status,results,completed:results.filter(r=>r.ok).length,unstarted:steps.length-results.length,
    shot:withShot?shot:null,...(autoView&&status==='complete'?{autoView}:{}),...(takeover&&status==='paused-by-user'?{takeover}:{}),blockedAnchor};
}
