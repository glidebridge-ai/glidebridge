// Device-local elapsed times for one main turn. Never persisted or included
// in model requests. "First desktop input" is a dispatch receipt, not success.
const fields=new Map([
  ['request','requestMs'],['first-text','firstTextMs'],['first-desktop-input','firstDesktopMs'],['first-final-view','firstViewMs']
]);
const finished=new Set(['completed','stopped','error','steered']);
export class TurnTiming {
  constructor({start,clock,voiceDecodeMs}){
    this.start=start;
    this.clock=clock;
    this.status='working';
    this.data={};
    if(Number.isSafeInteger(voiceDecodeMs)&&voiceDecodeMs>=0&&voiceDecodeMs<=60000)
      this.data.voiceDecodeMs=voiceDecodeMs;
  }
  elapsed(){
    const value=this.clock()-this.start;
    return Number.isFinite(value)?Math.max(0,Math.min(86_400_000,Math.round(value))):0;
  }
  mark(phase){
    const key=fields.get(phase);
    if(!key||this.status!=='working'||Object.hasOwn(this.data,key))return false;
    this.data[key]=this.elapsed();
    return true;
  }
  finish(status){
    if(this.status!=='working'||!finished.has(status))return;
    this.end=this.elapsed();
    this.status=status;
  }
  snapshot(){
    return {status:this.status,elapsedMs:this.end??this.elapsed(),...this.data};
  }
}
