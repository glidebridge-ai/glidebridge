// A separate, opt-in rehearsal. This controller has no provider, chat history,
// action tools, media store, audio recorder or log. Results exist only in its
// local dialog. Actually checking a device always needs a fresh user click.
import {DESKTOP_CHECK_MESSAGES} from './device-desktop.mjs';
const idle=()=>({state:'idle'});
const languages=new Set(['auto','en','fa']);
const limitTime=value=>Number.isSafeInteger(value)&&value>=0&&value<=300000?value:undefined;
const bounded=(value,max)=>Number.isSafeInteger(value)&&value>0&&value<=max;
const micErrors={
  cpu:'The local model needs x64 AVX2, FMA and F16C. Use typing or Windows voice typing.',
  runtime:'The Microsoft Visual C++ x64 runtime could not load. Repair it and reopen Glidebridge.',
  model:'The bundled speech files could not be verified. Reinstall from a trusted ZIP.',
  microphone:'Could not open the default microphone. Check Windows Sound → Input and desktop app microphone access.'
};
const generalMic='The local speech check could not finish. Check Windows Sound → Input, then try again.';
const generalScreen='Could not read the screen locally. Check that Windows is unlocked and a display is connected.';

export class DeviceCheck {
  #job=null;
  #capture=idle();
  #mic=idle();
  #lastFlags=null;

  constructor({voice,desktop,demo=false,available=()=>true,shortcut=()=>null,emit=()=>{},noSignalMs=6000}) {
    Object.assign(this,{voice,desktop,demo:!!demo,available,shortcut,emit,noSignalMs});
  }
  get active(){return this.#job!==null;}
  snapshot(){
    return {demo:this.demo,shortcut:this.shortcut(),canRun:!this.active&&!!this.available(),
      capture:{...this.#capture},mic:{...this.#mic}};
  }
  refresh(){
    const view=this.snapshot();
    const flags=JSON.stringify([view.shortcut,view.canRun]);
    if(flags!==this.#lastFlags)this.#publish(view);
  }
  #publish(view=this.snapshot()){
    this.#lastFlags=JSON.stringify([view.shortcut,view.canRun]);
    this.emit(view);
    return view;
  }
  #begin(kind){
    if(this.active||!this.available())throw Error('Finish or stop the current work before running a device check.');
    const job={kind,control:new AbortController(),timer:null};
    this.#job=job;
    return job;
  }
  #same(job){return this.#job===job&&!job.control.signal.aborted;}
  #end(job){
    // Fence callbacks before aborting the child and its pending work.
    if(!this.#same(job))return false;
    this.#job=null;
    clearTimeout(job.timer);
    job.control.abort();
    return true;
  }
  stop(){
    const previous=this.#job;
    if(previous)this.#end(previous);
    this.#capture=idle();
    this.#mic=previous?.kind==='mic'?{state:'stopped'}:idle();
    return this.#publish();
  }
  screen(){
    const job=this.#begin('screen');
    this.#capture={state:'checking'};
    this.#mic=idle(); // discard the older local transcript
    const result=this.#publish();
    const failed=message=>{
      if(!this.#end(job))return;
      this.#capture={state:'error',message:DESKTOP_CHECK_MESSAGES.includes(message)?message:generalScreen};
      this.#publish();
    };
    void Promise.resolve().then(()=>this.#same(job)?this.desktop({signal:job.control.signal}):null)
      .then(result=>{
        if(!this.#same(job))return;
        const {state,displays,width,height,ms}=result??{};
        if(state!=='pass'||!bounded(displays,64)||!bounded(width,1440)||!bounded(height,1440)){
          failed(result?.message);
          return;
        }
        this.#end(job);
        this.#capture={state:'pass',displays,width,height,ms:limitTime(ms)};
        this.#publish();
      }).catch(failed);
    return result;
  }
  microphone(language='auto'){
    if(!languages.has(language))throw Error('Choose Automatic, English, or Persian.');
    const job=this.#begin('mic');
    this.#mic={state:'starting',language};
    const result=this.#publish();
    let latestLatency,hasAudio=false;
    const update=values=>{
      if(this.#same(job)){
        this.#mic={...this.#mic,...values};
        this.#publish();
      }
    };
    const finish=values=>{
      if(!this.#end(job))return;
      this.#mic={...values,language};
      this.#publish();
    };
    const signal=job.control.signal;
    const onReady=()=>{
      if(!this.#same(job))return;
      clearTimeout(job.timer);
      update({state:'listening',level:0});
      if(!this.#same(job))return;
      job.timer=setTimeout(()=>{
        if(!hasAudio&&this.#mic.state==='listening')
          update({state:'no-signal',message:'No input level detected. Check the default device in Windows Sound → Input.'});
      },this.noSignalMs);
      job.timer.unref?.();
    };
    const onStatus=event=>{
      if(!this.#same(job))return;
      const elapsedMs=limitTime(event?.warmupMs);
      const startup=elapsedMs===undefined?{}:{elapsedMs};
      const depth=Number.isSafeInteger(event?.depth)&&event.depth>=1&&event.depth<=3?event.depth:undefined;
      switch(event?.status){
        case 'audio':{
          if(!Number.isFinite(event.level))return;
          const level=Math.max(0,Math.min(100,Math.round(event.level)));
          if(level>0)hasAudio=true;
          if(level>0&&this.#mic.state==='no-signal')update({state:'listening',level,message:undefined});
          else if(level!==this.#mic.level)update({level});
          break;
        }
        case 'waiting':
          if(this.#mic.state!=='no-signal')update({state:'listening',depth:undefined,message:undefined,...startup});
          break;
        case 'speech':
          hasAudio=true;
          update({state:'speech',depth,message:undefined,...startup});
          break;
        case 'transcribing':case 'queued':
          hasAudio=true;
          update({state:event.status,depth,message:undefined,...startup});
          break;
        case 'recognized':
          latestLatency=limitTime(event.afterQuietMs);
          break;
        case 'rejected':
          latestLatency=undefined;
          update({state:'no-match',depth,...startup, message:event.code==='too-long'?
            'That was too long. Try one short sentence.':
            'No clear words recognized. Try a short sentence and pause. Check the language if it keeps happening.'});
          break;
        case 'stopped':
          finish(event.code==='expired'?{state:'expired',message:'The microphone test ended. Start it again when ready.'}:
            event.code==='queue-full'?{state:'error',message:'Speech arrived faster than this PC could process it. Try one short sentence.'}:
            {state:'stopped'});
          break;
        case 'error':
          finish({state:'error',message:micErrors[event.code]??generalMic});
          break;
      }
    };
    const onText=value=>{
      if(!this.#same(job)||typeof value!=='string')return;
      const text=value.slice(0,2048).replace(/[\u0000-\u001f\u007f]/gu,' ').trim();
      if(text)finish({state:'heard',text,...(latestLatency===undefined?{}:{ms:latestLatency})});
    };
    void Promise.resolve().then(()=>this.#same(job)?this.voice.start({signal,culture:language,onReady,onStatus,onText}):null)
      .then(()=>{if(this.#same(job))finish({state:'stopped'});})
      .catch(err=>finish({state:'error',message:micErrors[err?.code]??generalMic}));
    return result;
  }
}
