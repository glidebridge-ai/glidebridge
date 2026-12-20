import {existsSync,readFileSync} from 'node:fs';
import {basename,join} from 'node:path';
import {atomic,History} from './history.mjs';
import {ownError} from './mcp-tools.mjs';

// MCP sessions (app/mcp-tools.mjs): one MCP session is one normal Glidebridge chat (title 'mcp: …', same chat list).
// The hub is the only way MCP gets an Assistant: the window's Assistant for the open chat, else one background Assistant
// per chat (built by main with persistPrefs:false), so one History never has two writers. Idle background Assistants are
// dropped after their job. In memory only, except the session model in <chat>/mcp.json.
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const modelId=/^[\x21-\x7e]{1,233}$/;
const busy=a=>!!a&&(!!a.main||a.activeWorkers()>0);
const lastReply=messages=>messages.findLast(m=>m.role==='assistant'&&!m.ignored)?.text??'';
export class SessionHub{
  #live=new Map(); // chatId → background Assistant
  #calls=new Map(); // chatId → running MCP calls (ask, answer, async jobs)
  #last=new Map(); // chatId → last result {status, reply?, question?, error?}
  #busy='';
  #watched=new WeakSet();
  #waiting=new Map(); // chatId → time limit of an open question in a background session
  // store: SessionStore. build(id): a background Assistant for a chat that is not open, connected like the window one.
  // window(): the window's Assistant (store.activeId). settings(): {maxJobs, defaultModel}. guard(): throws while chats cannot change.
  // sync(a): copies the window's connection, models and model switches to a background Assistant before each call.
  // questionMs: a background session's question that gets no answer in this time stops its job (the slot is freed).
  constructor({store,build,window,settings,guard=()=>{},onChange=()=>{},sync=()=>{},questionMs=10*60*1000}){
    Object.assign(this,{store,build,window,settings,guard,onChange,sync,questionMs});
  }
  // ---- registry ----
  #known(id){
    if(typeof id!=='string'||!uuid.test(id)||!this.store.entries.some(e=>e.id===id))throw Error('Unknown session_id. Use list_sessions or create_session.');
    return id;
  }
  #find(id){return id===this.store.activeId?this.window():this.#live.get(id)??null;}
  #get(id){
    let a=this.#find(id);
    if(!a){
      a=this.build(id);
      this.#watch(a);
      this.#live.set(id,a);
    }
    return a;
  }
  #watch(a){
    if(this.#watched.has(a))return;
    this.#watched.add(a);
    a.listeners.add(e=>{if(e.type==='state')this.#settle();});
  }
  // A chat has an MCP job while an MCP call runs on it, or while its background Assistant works (also a question waiting for answer).
  #job(id){return (this.#calls.get(id)??0)>0||this.#live.has(id)&&busy(this.#live.get(id));}
  #ids(){return new Set([...this.#calls.keys(),...this.#live.keys()]);}
  busyIds(){return [...this.#ids()].filter(id=>this.#job(id));}
  jobs(){return this.busyIds().length;}
  assistants(){return [...this.#live.values()];}
  // Drops idle background Assistants and tells main when the set of busy chats changed.
  #settle(){
    for(const [id,a] of this.#live)if(!busy(a)&&!(this.#calls.get(id)>0)&&!a.asking)this.#live.delete(id);
    const now=this.busyIds().sort().join();
    if(now!==this.#busy){this.#busy=now;try{this.onChange();}catch{/* the chat list refreshes later */}}
  }
  #call(id,delta){
    const n=(this.#calls.get(id)??0)+delta;
    if(n>0)this.#calls.set(id,n);else this.#calls.delete(id);
  }
  // The window opens a chat: it takes over that chat's live background Assistant (never two Assistants on one History).
  adopt(id){
    this.#unwait(id); // The user can answer in the window now.
    const a=this.#live.get(id)??null;
    this.#live.delete(id);
    return a;
  }
  // The window leaves a chat: an Assistant that still has MCP work stays here as a background one; otherwise it is dropped.
  release(a){
    if(!a||!this.#job(a.sessionId)&&!busy(a))return;
    a.persistPrefs=false;a.windowModel=null;
    this.#watch(a);
    this.#live.set(a.sessionId,a);
  }
  // ---- models ----
  #on(id){return this.window()?.modelOn(id)??false;}
  #pick(id,what){
    const w=this.window();
    if(!w?.state.connected)throw Error('Glidebridge is not connected to a model. Sign in or add a model server in Glidebridge first.');
    if(!w.state.models.some(m=>m.id===id))throw Error(what+' '+id+' is not available. Use list_models.');
    if(!this.#on(id))throw Error(what+' '+id+' is off. Switch it on in Glidebridge under Preferences → Models & servers.');
    return id;
  }
  #sessionModel(id){
    try{
      const file=join(this.store.dir,id,'mcp.json');
      const m=existsSync(file)?JSON.parse(readFileSync(file,'utf8'))?.model:null;
      return typeof m==='string'&&modelId.test(m)?m:null;
    }catch{return null;}
  }
  // Argument → session model → MCP default model → the window's chat model. Never a silent switch: an unusable choice is an error.
  // Without id (a session not made yet) there is no session model.
  #choose(id,requested){
    if(requested!==undefined)return this.#pick(requested,'The model');
    const saved=id===undefined?null:this.#sessionModel(id);
    if(saved)return this.#pick(saved,'The session model');
    const fallback=this.settings().defaultModel;
    if(fallback)return this.#pick(fallback,'The MCP default model');
    const chat=this.window()?.state.model;
    if(!chat)throw Error('No chat model is selected in Glidebridge.');
    return this.#pick(chat,'The chat model');
  }
  #defaultModel(){
    const w=this.window(),fallback=this.settings().defaultModel;
    return [fallback,w?.state.model].find(m=>m&&w.state.models.some(x=>x.id===m)&&this.#on(m))??null;
  }
  models(){
    const w=this.window();
    if(!w?.state.connected)return [];
    const fallback=this.#defaultModel();
    return w.state.models.filter(m=>this.#on(m.id)).map(m=>({id:m.id,label:m.label||m.id,images:m.images===true,default:m.id===fallback}));
  }
  // ---- sessions ----
  create({model,title}={}){
    this.guard();
    if(title!==undefined&&(typeof title!=='string'||[...title.trim()].length>90))throw Error('Enter a title of up to 90 characters.');
    if(model!==undefined)this.#pick(model,'The model');
    const named=typeof title==='string'&&title.trim();
    const root=this.store.create('mcp: '+(named?title.trim():'New session'),{activate:false,titleOrigin:named?'mcp':'mcp-auto'});
    const id=basename(root);
    if(model!==undefined)atomic(join(root,'mcp.json'),{model});
    try{this.onChange();}catch{/* the chat list refreshes later */}
    return {session_id:id,title:this.store.entries.find(e=>e.id===id).label,model:model??null};
  }
  list({mcp_only=true}={}){
    return this.store.entries.filter(e=>!mcp_only||e.titleOrigin==='mcp'||e.titleOrigin==='mcp-auto')
      .map(e=>({session_id:e.id,title:e.label,created:e.created,busy:this.#job(e.id)||busy(this.#find(e.id)),model:this.#sessionModel(e.id)}));
  }
  history(id,limit=50){
    this.#known(id);
    if(!Number.isSafeInteger(limit)||limit<1||limit>180)throw Error('Choose a limit from 1 to 180.');
    const a=this.#find(id);
    const list=a?a.messages:new History(join(this.store.rootOf(id),'history')).recent().filter(e=>!e.hidden);
    return list.slice(-limit).map(m=>({id:m.id,role:m.role,text:m.text,time:m.at}));
  }
  remove(id){
    this.guard();
    this.#known(id);
    if(id===this.store.activeId)throw Error('This chat is open in Glidebridge. Open another chat there first.');
    if(this.#job(id)||busy(this.#live.get(id)))throw Error('This session is busy. Stop it first.');
    this.#live.delete(id);this.#last.delete(id);this.#unwait(id);
    this.store.remove(id);
    try{this.onChange();}catch{/* the chat list refreshes later */}
    return {deleted:true};
  }
  // ---- jobs ----
  #text(text){
    if(typeof text!=='string'||!text.trim()||text.length>32000)throw Error('Enter a message of up to 32,000 characters.');
  }
  #limit(id){
    const max=this.settings().maxJobs;
    if(!this.#job(id)&&this.jobs()>=max)throw Error('Glidebridge is already running '+max+' MCP job'+(max===1?'':'s')+' (the limit). Try again later, or raise the limit in Preferences.');
  }
  #unwait(id){clearTimeout(this.#waiting.get(id));this.#waiting.delete(id);}
  // A question in a session that is not open: without an answer in questionMs the job stops (Stop, like the button).
  #wait(id,a,r){
    this.#unwait(id);
    if(r.status!=='question'||id===this.store.activeId)return;
    const asked=a.asking;
    const timer=setTimeout(()=>{
      this.#waiting.delete(id);
      if(this.#find(id)!==a||a.asking!==asked||!asked?.resolve||id===this.store.activeId)return;
      this.#last.set(id,{status:'stopped',reply:'No answer came in '+Math.max(1,Math.round(this.questionMs/60000))+' minutes. The job was stopped.'});
      a.stop();this.#settle();
    },this.questionMs);
    timer.unref?.();
    this.#waiting.set(id,timer);
  }
  // The open chat's question is the user's own unless an MCP call asked it (the last MCP result is that question).
  #mine(id,a){
    if(id!==this.store.activeId||this.#job(id))return true;
    const q=this.#last.get(id)?.question;
    return !!q&&q.id===a?.state.ask?.id;
  }
  // Runs one remote call on the chat's Assistant; `start(a)` sends and returns the wait. With async the result is kept for get_status.
  #run(id,a,start,{signal,onEvent,async=false}){
    this.#unwait(id);
    if(onEvent)a.listeners.add(onEvent);
    this.#call(id,1);
    const finish=()=>{if(onEvent)a.listeners.delete(onEvent);this.#call(id,-1);this.#settle();};
    let wait;
    try{wait=start(async?undefined:signal);}
    catch(err){finish();throw err;}
    this.#settle();
    const done=wait.then(r=>{this.#last.set(id,r);this.#wait(id,a,r);return {session_id:id,...r};},
      err=>{const r={status:'error',error:ownError(err,'The job failed.')};this.#last.set(id,r);return {session_id:id,...r};})
      .finally(finish);
    if(!async)return done;
    done.catch(()=>{});
    this.#last.set(id,{status:'running'});
    return Promise.resolve({session_id:id,status:'running'});
  }
  async ask({text,session_id,model,async=false,signal,onEvent}={}){
    this.guard();
    this.#text(text);
    if(model!==undefined&&(typeof model!=='string'||!modelId.test(model)))throw Error('Use a model id from list_models.');
    // A new session: check the limit and the model first, and remove the session again if it cannot start (no empty chats).
    let made=null;
    if(session_id===undefined){
      this.#limit(null);
      this.#choose(undefined,model);
      session_id=made=this.create({}).session_id;
    }
    const drop=()=>{
      if(made===null)return;
      this.#live.delete(made);
      try{this.store.remove(made);}catch{/* an empty chat is left; the user can delete it */}
      try{this.onChange();}catch{/* the chat list refreshes later */}
    };
    const id=this.#known(session_id),open=id===this.store.activeId;
    let a;
    try{
      a=this.#get(id);
      if(!open)this.sync(a);
      if(open&&busy(a)&&!this.#job(id))throw Error('This chat is busy in the Glidebridge window. Try again when it is idle.');
      this.#limit(id);
    }catch(err){this.#settle();drop();throw err;}
    // The call counts from here, so a state event cannot drop the Assistant before its message is sent.
    this.#call(id,1);
    try{
      if(!busy(a)){
        if(open){
          if(model!==undefined&&model!==a.state.model)throw Error('This chat is open in Glidebridge and uses the model chosen there. Leave out model, or use another session.');
          this.#pick(a.state.model,'The chat model');
        }else{
          const chosen=this.#choose(id,model);
          if(a.state.model!==chosen)a.setModel(chosen,false);
        }
      }else if(model!==undefined&&model!==a.state.model)throw Error('This session is working with another model. Wait for it, or stop it first.');
      this.store.nameMcp(id,text);
    }catch(err){this.#call(id,-1);this.#settle();drop();throw err;}
    this.#call(id,-1);
    try{return await this.#run(id,a,s=>a.runRemote(text,{signal:s}),{signal,onEvent,async});}
    catch(err){if(!busy(a))drop();throw err;}
  }
  async answer({session_id,text,options,signal,onEvent}={}){
    this.guard();
    const id=this.#known(session_id),a=this.#find(id);
    if(!a?.asking?.resolve)throw Error('No question is waiting for an answer in this session.');
    if(!this.#mine(id,a))throw Error('This question was asked in the Glidebridge window. The user answers it there.');
    if(id!==this.store.activeId)this.sync(a);
    if((text===undefined)===(options===undefined))throw Error('Answer with text or with options, not both.');
    if(text!==undefined)this.#text(text);
    return this.#run(id,a,s=>a.answerRemote(options!==undefined?{choices:options}:{text},{signal:s}),{signal,onEvent});
  }
  status(id){
    this.#known(id);
    const a=this.#find(id),last=this.#last.get(id);
    const working=busy(a),question=a?.asking?.resolve&&this.#mine(id,a)?a.state.ask:null;
    const status=question?'question':working?'running':last?.status&&last.status!=='running'?last.status:'idle';
    return {session_id:id,busy:working,status,...(question?{question:{id:question.id,question:question.question,options:question.options,multi:question.multi}}:{}),
      ...(status==='error'&&last?.error?{error:last.error}:{}),last_reply:last?.reply??(a?lastReply(a.messages):'')};
  }
  stop(id){
    if(id!==undefined){
      this.#known(id);
      const a=this.#find(id);
      if(!a||!busy(a)||id===this.store.activeId&&!this.#job(id)&&!this.#mine(id,a))return {stopped:0};
      this.#unwait(id);a.stop();return {stopped:1};
    }
    return {stopped:this.stopAll()};
  }
  // Every MCP job (Glidebridge Stop button and global Stop shortcut, MCP stop without session_id, sign-out, quit).
  // skip: an Assistant the caller stopped already (main's Stop stops the window chat first), so it is not stopped twice.
  stopAll({skip=null}={}){
    let n=0;
    for(const id of this.#ids()){
      const a=this.#find(id);
      if(a&&this.#job(id)&&busy(a)){this.#unwait(id);if(a!==skip)a.stop();n++;}
    }
    return n;
  }
}
