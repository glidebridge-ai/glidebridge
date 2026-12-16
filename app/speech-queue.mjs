// The microphone keeps recording while the CPU transcribes. At most three
// finalized phrases (one active plus two waiting) can be outstanding. An
// optional quiet-period decode never occupies a slot ahead of a final phrase.
export class SpeechQueue {
  constructor({decode, signal, onStatus, onText, onFailure, onOverflow, clock=Date.now, endpointMs=0}) {
    Object.assign(this,{decode,signal,onStatus,onText,onFailure,onOverflow,clock,endpointMs})
    this.pending=[]
    this.running=null
    this.candidate=null
    this.speaking=false
    signal.addEventListener('abort',()=>{
      this.invalidate()
      this.running?.pcm.fill(0)
      for(const job of this.pending)job.pcm.fill(0)
      this.pending=[]
    },{once:true})
  }
  get depth(){return this.pending.length+Number(!!this.running?.final)}
  get canOverlap(){return !this.running&&!this.candidate&&!this.pending.length&&!this.signal.aborted}
  phase(){
    if(this.signal.aborted)return
    const depth=this.depth
    if(this.speaking)this.onStatus({status:'speech',depth})
    else if(depth)this.onStatus({status:depth>1?'queued':'transcribing',depth})
  }
  speech(){this.speaking=true;this.phase()}
  invalidate(){
    if(!this.candidate)return
    this.candidate.discard=true
    this.candidate.text=''
    this.candidate=null
  }
  reject(code){
    this.speaking=false
    this.invalidate()
    if(code)this.onStatus({status:'rejected',code,depth:this.depth})
    else if(!this.depth)this.onStatus({status:'waiting',depth:0})
    this.phase()
  }
  speculate(pcm){
    if(!this.canOverlap)return pcm.fill(0)
    this.candidate={pcm,overlapped:true}
    this.run(this.candidate)
  }
  finalize(pcm){
    this.speaking=false
    if(this.signal.aborted)return pcm.fill(0)
    if(this.depth>=3){pcm.fill(0);this.onOverflow();return}
    const job=this.candidate??{pcm,overlapped:false}
    job.final=true
    job.finalAt=this.clock()
    if(this.candidate){
      // Only the verified tail of quiet differs. Renewed speech (including a
      // possible quiet correction) would already have invalidated this job.
      this.candidate=null
      pcm.fill(0)
      if(job.done){this.publish(job);return}
    }else{
      this.pending.push(job)
      this.next()
    }
    this.phase()
  }
  next(){
    if(this.running||!this.pending.length||this.signal.aborted)return
    this.run(this.pending.shift())
  }
  async run(job){
    this.running=job
    job.started=this.clock()
    try{
      const text=await this.decode(job.pcm)
      if(this.signal.aborted)return
      this.running=null
      if(!job.discard){
        job.text=text
        job.decodeMs=this.clock()-job.started
        job.done=true
        if(job.final)this.publish(job)
      }
      this.next()
      this.phase()
    }catch(error){
      if(!this.signal.aborted)this.onFailure(error)
    }finally{job.pcm.fill(0)}
  }
  publish(job){
    if(this.signal.aborted||job.discard)return
    // afterSpeechMs is approximate: a phrase becomes final a fixed quiet
    // interval (endpointMs) after its last voiced frame.
    const afterQuietMs=Math.max(0,this.clock()-job.finalAt)
    const times={decodeMs:job.decodeMs,queueMs:Math.max(0,job.started-job.finalAt),
      afterQuietMs,afterSpeechMs:this.endpointMs+afterQuietMs,overlapped:job.overlapped,depth:this.depth}
    if(!job.text)this.onStatus({status:'rejected',code:'no-match',...times})
    else{
      this.onStatus({status:'recognized',...times})
      if(!this.signal.aborted)this.onText(job.text)
    }
    job.text=''
  }
}
