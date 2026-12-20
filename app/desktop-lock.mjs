// One mouse and one keyboard: every Windows adapter of every chat (the window chat and MCP background chats) shares
// this lock. A desktop batch or a capture runs only while its owner holds it; others wait in order (FIFO).
// The owner (a Windows instance) may enter again while it holds the lock (a batch takes its own screenshots).
// PowerShell does not take it. A waiting call that is aborted leaves the queue and rejects with the signal's reason.
export class DesktopLock{
  #owner=null;#depth=0;#queue=[];
  get busy(){return this.#owner!==null;}
  get owner(){return this.#owner;}
  get waiting(){return this.#queue.length;}
  async run(fn,{signal,owner={}}={}){
    signal?.throwIfAborted();
    if(this.#owner!==owner){
      if(this.#owner!==null)await new Promise((resolve,reject)=>{
        const item={owner,resolve:()=>{signal?.removeEventListener('abort',abort);resolve();}};
        const abort=()=>{const i=this.#queue.indexOf(item);if(i>=0)this.#queue.splice(i,1);reject(signal.reason);};
        signal?.addEventListener('abort',abort,{once:true});
        this.#queue.push(item);
      });
      else this.#owner=owner;
    }
    this.#depth++;
    try{return await fn();}
    finally{
      if(--this.#depth===0){
        const next=this.#queue.shift();
        this.#owner=next?next.owner:null;
        if(next){this.#depth=0;next.resolve();}
      }
    }
  }
}
