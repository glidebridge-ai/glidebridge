// gpt-live-1 over a WebSocket (#19 Live mode, Phase 4 P7), on Azure or OpenAI (`<base>/live/sessions`): wire mapping only. The key goes only in the upgrade header
// (`api-key` for Azure, Bearer for OpenAI; OpenAI is not yet tested with a real key), never in the address.
// Everything outside (the socket class, the key reader, fetch) is injected, so tests never touch the network.
// Tasks: the live model cannot name a tool call itself, so it delegates to the client (`delegation:{type:'client'}`, the only mode used). The app runs the task with
// the chat model of the main page and returns a short result with `answer`. Never retries and never reconnects. Our own error texts only.
import {ProviderError,endpoint,keyHeaders,liveCheck,send} from './common.mjs';
import {failure} from './openai-realtime.mjs';
import {toBase64Chunks,upsample16to24,upsampleState} from '../live-audio.mjs';

export const ROUTE='azure-gpt-live-v1';
// MAX_NOTE: commentary and thinking content is limited to 500 tokens; 1500 characters stays under it for plain English.
const OPEN=1,MAX_NOTE=1500;
const str=v=>typeof v==='string'&&v?v:undefined;

// `quietMs`: time after the last output transcript delta that ends one spoken reply (the API has no end-of-reply event; 1.2 s is unverified). Output audio does not count:
// gpt-live streams audio all the time (also silence), so it never goes quiet. `heardMs`: the same for the user's transcript (its only end besides a delegation or a close).
export function createGptLive({config,getKey=()=>undefined,WebSocket=globalThis.WebSocket,fetch=globalThis.fetch,setupTimeout=15000,quietMs=1200,heardMs=1500,closeWait=2000}){
  const label=config.label||config.id;
  const auth=()=>{
    const key=getKey();
    if(!key)throw new ProviderError('auth','No key is saved for '+label+'.');
    return keyHeaders(config.headerStyle,key);
  };
  const address=()=>endpoint(config,'/live/sessions').replace(/^http/,'ws');
  function connect({model,voice,instructions,signal,onEvent=()=>{},onWire=()=>{}}){
    return new Promise((resolve,reject)=>{
      let headers,ws,url;
      try{headers=auth();url=address();}catch(err){return reject(err);}
      if(signal?.aborted)return reject(new ProviderError('cancelled','The connection was cancelled.'));
      try{ws=new WebSocket(url,{headers});}
      catch(err){return reject(err instanceof ProviderError?err:new ProviderError('network_error','Could not reach '+label+'.',{retryable:true}));}
      let ready=false,closedSent=false,closing=false,serverClosed=false,spoke=false,heard='',quiet=null,heardTimer=null,closeTimer=null;
      const delegations=new Set(),up=upsampleState();
      const emit=e=>{if(closedSent)return;try{onEvent(e);}catch{/* the session must not break the socket loop */}};
      // Debug counts: the type name of every server event (no content).
      const wire=type=>{try{onWire(type);}catch{/* counts must not break the socket loop */}};
      const sendRaw=obj=>{
        if(ws.readyState!==OPEN)return false;
        try{ws.send(JSON.stringify(obj));return true;}catch{return false;}
      };
      const timer=setTimeout(()=>fail(new ProviderError('network_error',label+' did not answer in time.',{retryable:true})),setupTimeout);
      timer.unref?.();
      const shut=code=>{try{ws.close(code);}catch{/* already closed */}};
      const stopTimers=()=>{clearTimeout(timer);clearTimeout(quiet);clearTimeout(heardTimer);clearTimeout(closeTimer);};
      // Before ready the error rejects connect(); after it the session gets an `error` event.
      const fail=err=>{
        clearTimeout(timer);
        if(!ready){reject(err);shut(1000);return;}
        emit({type:'error',code:err.code,message:err.message,fatal:true,...(err.errorName?{name:err.errorName}:{})});
      };
      const closed=code=>{
        if(closedSent)return;
        stopTimers();
        if(!ready){reject(new ProviderError('network_error','Could not reach '+label+'.',{retryable:true}));closedSent=true;return;}
        flushHeard();emit({type:'closed',code});closedSent=true;
      };
      // What the user said so far becomes one final transcript line.
      const flushHeard=()=>{
        clearTimeout(heardTimer);
        const text=heard.trim();heard='';
        if(text)emit({type:'user-text',text,final:true});
      };
      // A spoken reply ends when its transcript stops for `quietMs` (also a spoken task result: it is one more reply).
      // While the user's line is still open the reply waits for it, so the chat keeps the order (user, then reply) without cutting the user's words.
      const replyDone=()=>{
        if(closing||closedSent||!spoke)return;
        if(heard.trim()){quiet=setTimeout(replyDone,quietMs);quiet.unref?.();return;}
        spoke=false;emit({type:'turn-done',status:'completed'});
      };
      const armQuiet=()=>{spoke=true;clearTimeout(quiet);quiet=setTimeout(replyDone,quietMs);quiet.unref?.();};
      // Graceful close: session.close, then the socket after session.closed or `closeWait`. A server that already closed needs no message.
      const finish=code=>{stopTimers();shut(code);closed(code);};
      const conn={
        sendAudio(pcm){
          if(!ready||closedSent||closing)return;
          for(const audio of toBase64Chunks(upsample16to24(pcm,up)))sendRaw({type:'session.input_audio.append',audio});
        },
        // A typed or clicked answer and a worker note: quiet context. Whether the model reacts without speech is unverified.
        sendText(text){
          if(!ready||closedSent||closing)return;
          sendRaw({type:'session.thinking.append',delegation_id:null,content:String(text).slice(0,MAX_NOTE)});
        },
        // The result of a client delegation: `speak` makes the model say it (commentary), otherwise it is quiet context (thinking). Only ids the server delegated are
        // answered, because the server rejects an unknown delegation id.
        answer(id,text,{speak=true}={}){
          if(!ready||closedSent||closing||!delegations.has(id))return false;
          return sendRaw({type:speak?'session.commentary.append':'session.thinking.append',delegation_id:id,content:String(text).slice(0,MAX_NOTE)});
        },
        // The API has no item ids and no server playback position.
        truncate(){},
        // Idempotent. `closed` is reported once, here or when the socket closes, whichever is first.
        close(code=1000){
          if(closedSent||closing)return;
          closing=true;
          if(!ready||serverClosed||!sendRaw({type:'session.close'}))return finish(code);
          closeTimer=setTimeout(()=>finish(code),closeWait);closeTimer.unref?.();
        }
      };
      const onMessage=msg=>{
        switch(msg.type){
          case 'session.started':
            if(ready)break;
            ready=true;clearTimeout(timer);emit({type:'ready'});resolve(conn);break;
          case 'session.output_audio.delta':
            if(typeof msg.delta==='string'&&msg.delta)emit({type:'audio',pcm:Buffer.from(msg.delta,'base64')});
            break;
          case 'session.output_transcript.delta':
            // User and model fragments interleave (the model may answer while the user talks), so a reply does not end the user's line.
            if(typeof msg.delta==='string'&&msg.delta){emit({type:'reply-text',delta:msg.delta});armQuiet();}
            break;
          case 'session.input_transcript.delta':
            if(typeof msg.delta==='string'&&msg.delta){
              heard+=msg.delta;emit({type:'user-text',text:msg.delta,final:false});
              clearTimeout(heardTimer);heardTimer=setTimeout(flushHeard,heardMs);heardTimer.unref?.();
            }
            break;
          case 'session.delegation.created':{
            // The event has no task text: the session builds the task from the user's words, so they are flushed first. Each id is delegated once.
            const d=msg.delegation;
            if(d?.target!=='client'||!str(d.id)||delegations.has(d.id))break;
            delegations.add(d.id);flushHeard();emit({type:'delegate',id:d.id});
            break;
          }
          case 'session.closed':
            serverClosed=true;
            if(msg.reason!=='close_requested'&&!closing){flushHeard();emit({type:'closing'});}
            if(closing||msg.reason==='close_requested')finish(1000);
            break;
          case 'error':{
            const err=failure(label,msg.error?.code,msg.error?.type,msg.error?.message);
            if(!ready)return fail(err);
            // One command that failed carries our event id; the session goes on.
            emit({type:'error',code:err.code,message:err.message,fatal:!str(msg.error?.client_event_id),...(err.errorName?{name:err.errorName}:{})});
            break;
          }
          default:break; // *.appended, *.muted, session.updated, session.usage.updated, response.event: nothing to do
        }
      };
      ws.addEventListener('open',()=>{
        // The session config is strict (unknown fields are refused), so only these fields are sent.
        sendRaw({type:'session.start',session:{model,instructions,audio:{output:{voice}},delegation:{type:'client'}}});
      });
      ws.addEventListener('message',ev=>{
        let msg;
        try{msg=typeof ev.data==='string'?JSON.parse(ev.data):null;}catch{return;}
        if(msg&&typeof msg==='object'&&typeof msg.type==='string'){wire(msg.type);onMessage(msg);}
      });
      ws.addEventListener('error',()=>fail(new ProviderError('network_error','Could not reach '+label+'.',{retryable:true})));
      ws.addEventListener('close',ev=>closed(Number.isSafeInteger(ev?.code)?ev.code:1006));
      // Stop: before ready the attempt is dropped; after it the session is closed the polite way.
      signal?.addEventListener('abort',()=>{
        if(!ready){clearTimeout(timer);reject(new ProviderError('cancelled','The connection was cancelled.'));shut(1000);}
        else conn.close(1000);
      },{once:true});
    });
  }
  // "Test": the key and the resource answer a model list. No audio, no session.
  async function test({signal}={}){
    const {res}=await send({fetch,url:endpoint(config,'/models'),method:'GET',headers:{accept:'application/json',...auth()},signal,timeout:15000,label});
    try{await res.text();}catch{/* the status was already fine */}
    return {ok:true};
  }
  // Check: the session opens with short instructions, then closes. No audio.
  const check=({model,signal})=>liveCheck(connect,{model,voice:'marin',instructions:'Reply with OK.'},signal);
  return {kind:'gpt-live',route:ROUTE,label,connect,test,check};
}
