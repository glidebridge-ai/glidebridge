import {setTimeout as pause} from 'node:timers/promises';

const integer=(lo,hi,description)=>({type:'integer',minimum:lo,maximum:hi,description});
const string=(max,description)=>({type:'string',maxLength:max,description});
const enumValue=(...enums)=>({type:'string',enum:enums});
const object=(properties,required=Object.keys(properties))=>({type:'object',additionalProperties:false,properties,required});
const x=integer(0,16384,'Physical display-local X, or image-relative X for actions.');
const y=integer(0,16384,'Physical display-local Y, or image-relative Y for actions.');
const tag=k=>enumValue(k);
const delay=integer(0,2500,'Milliseconds (default 0).');
const truth={type:'boolean'};
const guard=enumValue('desktopStable','displayStable','windowStable','cursorStable','focusOutsideAssistant','editableFocused');
export const regionSchema=object({x,y,width:integer(1,1440),height:integer(1,1440)});
const mouse=(k,extra={})=>object({kind:tag(k),x,y,...extra});
export const stepSchemas=Object.freeze([
  ...['click','rightClick','doubleClick','move'].map(k=>mouse(k)),
  mouse('drag',{toX:x,toY:y}),
  mouse('scroll',{delta:integer(-20,20,'Signed, nonzero wheel notches.')}),
  object({kind:tag('type'),text:string(2000,'Literal text for the last explicitly clicked target (not a command).')}),
  object({kind:tag('key'),keys:string(60,'One named key or chord.')}),
  object({kind:tag('check'),guard,expected:truth},['kind','guard']),
  object({kind:tag('wait'),ms:integer(1,2500,'Interruptible pause in milliseconds.')}),
  object({kind:tag('wait_until'),guard,expected:truth,timeoutMs:integer(100,3000,'Maximum local guard polling time.')},['kind','guard','timeoutMs']),
  object({kind:tag('screenshot'),delayMs:delay,region:regionSchema,
    waitForChangeMs:integer(100,2500,'Optional local wait for pixel changes in the current view. Omit region to keep the same crop. Only the last image is returned.')},['kind'])
]);
export const batchSchema=object({
  frame:string(80,'Latest frame ID, from the observation metadata.'),
  steps:{type:'array',minItems:1,maxItems:12,items:{anyOf:stepSchemas}}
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
export const canReobserveAbsentEffect = err=>err?.effect==='none'&&['cursor-stale','focus-stale','frame-stale'].includes(err.code);
const resultError=e=>String(e?.message??e).slice(0,300);

export async function runBatch({args,frame,windows,signal,hardSignal=signal,observe,onStep=()=>{},delay=pause}){
  const steps=validateBatch(args,frame);
  const results=[];
  let fresh=frame,shot=null,blockedAnchor=null,status='complete';
  let keyboardAnchored=false,canCompare=true;
  const started=Date.now();
  const pauseFor=ms=>delay(ms,undefined,{signal});
  async function guardPass(name,expected=true){
    const state=await windows.inspect({frame:fresh,signal,guard:name});
    signal.throwIfAborted();
    return typeof state?.[name]==='boolean' && state[name]===expected;
  }
  for(const [index,step] of steps.entries()){
    if(signal.aborted){status='interrupted';break;}
    if(Date.now()-started>22000){status='failed';break;}
    const kind=step.kind;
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
        if(step.delayMs)await pauseFor(step.delayMs);
        signal.throwIfAborted();
        // Never widen a crop by default. A model may request a different view
        // explicitly, but it cannot compare different regions as if unchanged.
        const {region,display}=frame;
        const cropped=region&&(!display||region.x!==0||region.y!==0||region.width!==display.width||region.height!==display.height);
        if(!canCompare&&step.waitForChangeMs)
          throw Error('Focus was not re-established. No timed observation. Inspect the intended window before continuing.');
        const confirmation=canCompare?{nonce:fresh.nonce,waitForChangeMs:step.waitForChangeMs??0}:null;
        shot=await observe(step.region??(cropped?region:undefined),undefined,false,null,confirmation);
        signal.throwIfAborted();
        message=({
          changed:'Pixels changed. Verify the requested outcome in the final image.',
          unchanged:'No visible change detected. Do not assume the input succeeded or repeat it blindly.',
          'not-comparable':'View changed. Do not infer an outcome from the pixel difference.'
        })[shot?.observation?.change]??(step.waitForChangeMs?'Captured the final view. Verify the requested outcome in the image.':
          'Captured once after the ordered steps.');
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
      status=signal.aborted||hardSignal.aborted?'interrupted':'failed';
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
  if(signal.aborted||hardSignal.aborted)status='interrupted';
  return {status,results,completed:results.filter(r=>r.ok).length,unstarted:steps.length-results.length,
    shot:status==='complete'?shot:null,blockedAnchor};
}
