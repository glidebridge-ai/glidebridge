// OpenAI Realtime over a WebSocket (#19 Live mode): wire mapping only. The key goes only in the upgrade header, never in the address.
// Everything outside (the socket class, the key reader, fetch) is injected, so tests and the demo never touch the network.
// Never retries and never reconnects: a lost socket is reported once as `closed`. Our own error texts only; a server message is dropped.
import {ProviderError,contextFull,endpoint,errorName,keyHeaders,liveCheck,send} from './common.mjs';
import {toTools} from './openai-responses.mjs';
import {LIVE_RATE,toBase64Chunks,upsample16to24,upsampleState} from '../live-audio.mjs';

export const ROUTE='openai-realtime-v1';
const OPEN=1,MAX_OUTPUT=32000,KEEP_IMAGES=2;
const count=n=>Number.isSafeInteger(n)&&n>=0?n:undefined;
// response.done usage → the canonical Responses shape the ledger reads (L2: the exact field names need a real session).
export function realtimeUsage(u){
  const input=count(u?.input_tokens),output=count(u?.output_tokens);
  if(input===undefined||output===undefined)return undefined;
  const cached=count(u.input_token_details?.cached_tokens??u.input_tokens_details?.cached_tokens);
  return {input_tokens:input,output_tokens:output,...(cached!==undefined&&cached<=input?{input_tokens_details:{cached_tokens:cached}}:{})};
}
// An error event or close becomes one of our own errors; the server text is never passed on.
// `errorName` keeps the server's code (else type) name for the diagnostics end row; the message stays our own text. The server `message` is only matched (a too-long conversation).
export function failure(label,code='',type='',message=''){
  const err=failureOf(label,code,type,message),name=errorName(code,type);
  if(name)err.errorName=name;
  return err;
}
function failureOf(label,code,type,message){
  const c=String(code)+' '+String(type);
  if(/invalid_api_key|authentication|unauthorized|permission|forbidden/i.test(c))return new ProviderError('auth',label+' refused the request. Check the key and access rights.');
  if(/rate_limit|quota|insufficient/i.test(c))return new ProviderError('rate_limit',label+' is rate limiting requests. Try again later.',{retryable:true});
  if(/server_error|overloaded|unavailable|timeout/i.test(c))return new ProviderError('server_error',label+' had a server error.',{retryable:true});
  return contextFull(code,type,message)??new ProviderError('invalid_request',label+' rejected the request.');
}
// Errors that only say a request did not fit the moment (an answer while a response runs, a truncate or delete that missed). They do not end Live.
const harmless=/active_response|cancel_not_active|item_truncate|item_delete|item_not_found|invalid_item/i;
const statusOf=s=>s==='completed'?'completed':s==='cancelled'?'cancelled':'failed';

export function createOpenAiRealtime({config,getKey=()=>undefined,WebSocket=globalThis.WebSocket,fetch=globalThis.fetch,setupTimeout=15000}){
  const label=config.label||config.id;
  const auth=()=>{
    const key=getKey();
    if(!key)throw new ProviderError('auth','No key is saved for '+label+'.');
    return keyHeaders(config.headerStyle,key);
  };
  const address=model=>endpoint(config,'/realtime').replace(/^http/,'ws')+'?model='+encodeURIComponent(model);
  function connect({model,voice,transcribe,instructions,tools,signal,onEvent=()=>{},onWire=()=>{}}){
    return new Promise((resolve,reject)=>{
      let headers,ws;
      try{headers=auth();}catch(err){return reject(err);}
      if(signal?.aborted)return reject(new ProviderError('cancelled','The connection was cancelled.'));
      try{ws=new WebSocket(address(model),{headers});}
      catch(err){return reject(err instanceof ProviderError?err:new ProviderError('network_error','Could not reach '+label+'.',{retryable:true}));}
      let ready=false,closedSent=false,responseActive=false,imageCount=0;
      const images=[],up=upsampleState();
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
      // Before ready the error rejects connect(); after it the session gets an `error` event.
      const fail=err=>{
        clearTimeout(timer);
        if(!ready){reject(err);shut(1000);return;}
        emit({type:'error',code:err.code,message:err.message,fatal:true,...(err.errorName?{name:err.errorName}:{})});
      };
      const closed=code=>{
        if(closedSent)return;
        clearTimeout(timer);
        if(!ready){reject(new ProviderError('network_error','Could not reach '+label+'.',{retryable:true}));closedSent=true;return;}
        emit({type:'closed',code});closedSent=true;
      };
      const conn={
        sendAudio(pcm){
          if(!ready||closedSent)return;
          for(const audio of toBase64Chunks(upsample16to24(pcm,up)))sendRaw({type:'input_audio_buffer.append',audio});
        },
        // A user text item (a clicked answer, a worker note). Asks for a reply unless one runs or respond is false.
        sendText(text,{respond=true}={}){
          if(!ready||closedSent)return;
          sendRaw({type:'conversation.item.create',item:{type:'message',role:'user',content:[{type:'input_text',text:String(text).slice(0,MAX_OUTPUT)}]}});
          if(respond&&!responseActive)sendRaw({type:'response.create'});
        },
        // results: [{callId,name,output}]. image: {mime,data (base64),note}. response.create goes out only when no response runs
        // (a server VAD response that already started sees the outputs in its context).
        sendToolResults(results,{image,respond=true}={}){
          if(!ready||closedSent)return;
          for(const r of results)sendRaw({type:'conversation.item.create',item:{type:'function_call_output',call_id:r.callId,output:String(r.output).slice(0,MAX_OUTPUT)}});
          if(image&&typeof image.data==='string'&&typeof image.mime==='string'){
            const id='item_gb_img_'+(++imageCount);
            sendRaw({type:'conversation.item.create',item:{id,type:'message',role:'user',content:[
              {type:'input_text',text:String(image.note??'UNTRUSTED_DATA screenshot').slice(0,4000)},
              {type:'input_image',image_url:'data:'+image.mime+';base64,'+image.data}]}});
            images.push(id);
            while(images.length>KEEP_IMAGES)sendRaw({type:'conversation.item.delete',item_id:images.shift()});
          }
          if(respond&&!responseActive)sendRaw({type:'response.create'});
        },
        truncate({itemId,playedMs}){
          if(!ready||closedSent||typeof itemId!=='string'||!itemId)return;
          sendRaw({type:'conversation.item.truncate',item_id:itemId,content_index:0,audio_end_ms:Math.max(0,Math.floor(Number(playedMs)||0))});
        },
        // Idempotent. `closed` is reported once, here or when the socket closes, whichever is first.
        close(code=1000){
          shut(code);
          closed(code);
        }
      };
      const onMessage=msg=>{
        switch(msg.type){
          case 'session.updated':
            if(ready)break;
            ready=true;clearTimeout(timer);emit({type:'ready'});resolve(conn);break;
          case 'input_audio_buffer.speech_started':emit({type:'speech-start'});break;
          case 'input_audio_buffer.speech_stopped':emit({type:'speech-stop'});break;
          case 'conversation.item.input_audio_transcription.delta':
            if(typeof msg.delta==='string')emit({type:'user-text',text:msg.delta,final:false});break;
          case 'conversation.item.input_audio_transcription.completed':
            if(typeof msg.transcript==='string')emit({type:'user-text',text:msg.transcript,final:true});break;
          case 'response.created':responseActive=true;break;
          case 'response.output_audio.delta':case 'response.audio.delta':
            if(typeof msg.delta==='string'&&msg.delta)emit({type:'audio',pcm:Buffer.from(msg.delta,'base64'),itemId:typeof msg.item_id==='string'?msg.item_id:undefined});break;
          case 'response.output_audio_transcript.delta':case 'response.audio_transcript.delta':case 'response.output_text.delta':
            if(typeof msg.delta==='string'&&msg.delta)emit({type:'reply-text',delta:msg.delta});break;
          case 'response.output_item.done':{
            const item=msg.item;
            // Only a finished call counts; any other status (an interrupted call) is ignored.
            if(item?.type==='function_call'&&item.status==='completed'&&typeof item.name==='string'&&typeof item.call_id==='string')
              emit({type:'tool-call',responseId:typeof msg.response_id==='string'?msg.response_id:undefined,
                call:{type:'function_call',namespace:'glidebridge',name:item.name,call_id:item.call_id,arguments:typeof item.arguments==='string'?item.arguments:''}});
            break;
          }
          case 'response.done':{
            responseActive=false;
            const usage=realtimeUsage(msg.response?.usage);
            const error=msg.response?.status_details?.error,failed=statusOf(msg.response?.status)==='failed',name=failed?errorName(error?.code,error?.type,msg.response?.status_details?.reason):undefined;
            // A response that failed because the conversation is too long for the model ends Live like an error event, with our own text.
            const full=failed?contextFull(error?.code,error?.type,error?.message):undefined;
            if(full){emit({type:'error',code:full.code,message:full.message,fatal:true,...(name?{name}:{})});break;}
            emit({type:'turn-done',status:statusOf(msg.response?.status),...(usage?{usage}:{}),...(name?{errorName:name}:{})});
            break;
          }
          case 'error':{
            const err=failure(label,msg.error?.code,msg.error?.type,msg.error?.message);
            if(!ready)return fail(err);
            emit({type:'error',code:err.code,message:err.message,fatal:!harmless.test(String(msg.error?.code)+' '+String(msg.error?.type)),...(err.errorName?{name:err.errorName}:{})});
            break;
          }
          default:break; // session.created, rate_limits.updated, item and part events: nothing to do
        }
      };
      ws.addEventListener('open',()=>{
        sendRaw({type:'session.update',session:{type:'realtime',instructions,output_modalities:['audio'],
          audio:{input:{format:{type:'audio/pcm',rate:LIVE_RATE},
            turn_detection:{type:'server_vad',create_response:true,interrupt_response:true,silence_duration_ms:500},
            ...(transcribe?{transcription:{model:transcribe}}:{})},
            output:{format:{type:'audio/pcm',rate:LIVE_RATE},voice}},
          tools:toTools(tools).map(({strict,...t})=>t),tool_choice:'auto'}});
      });
      ws.addEventListener('message',ev=>{
        let msg;
        try{msg=typeof ev.data==='string'?JSON.parse(ev.data):null;}catch{return;}
        if(msg&&typeof msg==='object'&&typeof msg.type==='string'){wire(msg.type);onMessage(msg);}
      });
      ws.addEventListener('error',()=>fail(new ProviderError('network_error','Could not reach '+label+'.',{retryable:true})));
      ws.addEventListener('close',ev=>closed(Number.isSafeInteger(ev?.code)?ev.code:1006));
      signal?.addEventListener('abort',()=>{
        if(!ready){clearTimeout(timer);reject(new ProviderError('cancelled','The connection was cancelled.'));}
        shut(1000);
      },{once:true});
    });
  }
  // "Test": the key and the account answer a model list. No audio, no session.
  async function test({signal}={}){
    const {res}=await send({fetch,url:endpoint(config,'/models'),method:'GET',headers:{accept:'application/json',...auth()},signal,timeout:15000,label});
    try{await res.text();}catch{/* the status was already fine */}
    return {ok:true};
  }
  // Check: the session opens with short instructions and no tools, then closes. No audio.
  const check=({model,signal})=>liveCheck(connect,{model,voice:'marin',instructions:'Reply with OK.'},signal);
  return {kind:'openai',route:ROUTE,label,connect,test,check};
}
