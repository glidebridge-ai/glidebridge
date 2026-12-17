// Device-local elapsed times for one main turn. Never persisted or included
// in model requests. "First desktop input" is a dispatch receipt, not success.
// speechLeadMs (hands-free only) is the approximate time from the last spoken
// word to submission: the fixed end-of-speech wait plus local decoding. The
// speechTo* fields add it, so they measure from the end of speech.
const fields=new Map([
  ['request','requestMs'],['first-text','firstTextMs'],['first-desktop-input','firstDesktopMs'],['first-final-view','firstViewMs']
]);
const finished=new Set(['completed','stopped','error','steered','ignored']);
export class TurnTiming {
  constructor({start,clock,voiceDecodeMs,speechLeadMs}){
    this.start=start;
    this.clock=clock;
    this.status='working';
    this.data={};
    if(Number.isSafeInteger(voiceDecodeMs)&&voiceDecodeMs>=0&&voiceDecodeMs<=60000)
      this.data.voiceDecodeMs=voiceDecodeMs;
    if(Number.isSafeInteger(speechLeadMs)&&speechLeadMs>=0&&speechLeadMs<=300000)
      this.lead=speechLeadMs;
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
    const elapsedMs=this.end??this.elapsed(),result={status:this.status,elapsedMs,...this.data};
    if(this.lead===undefined)return result;
    result.speechToSubmitMs=this.lead;
    if(Object.hasOwn(this.data,'firstDesktopMs'))result.speechToDesktopMs=this.lead+this.data.firstDesktopMs;
    if(Object.hasOwn(this.data,'firstViewMs'))result.speechToViewMs=this.lead+this.data.firstViewMs;
    if(this.status!=='working')result.speechToEndMs=this.lead+elapsedMs;
    return result;
  }
}
