// Google Gemini Live (BidiGenerateContent) over a WebSocket (#19 Live mode): wire mapping only. The key goes only in the upgrade header
// `x-goog-api-key`, never in the address (L7: a real key must confirm that Gemini accepts the header). Everything outside (socket class, key reader, fetch) is injected.
// Never retries and never reconnects: a lost socket is reported once as `closed`. Our own error texts only; a server message is dropped.
import {ProviderError,contextFull,endpoint,errorName,keyHeaders,liveCheck,send} from './common.mjs';
import {toTools} from './openai-responses.mjs';
import {toBase64Chunks} from '../live-audio.mjs';

export const ROUTE='gemini-live-v1';
const OPEN=1,MAX_OUTPUT=32000,PATH='/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent';
const count=n=>Number.isSafeInteger(n)&&n>=0?n:undefined;
// usageMetadata → the canonical Responses shape the ledger reads (L9: per turn or cumulative needs a real session).
export function geminiUsage(u){
  const input=count(u?.promptTokenCount),output=count(u?.responseTokenCount??u?.candidatesTokenCount);
  if(input===undefined||output===undefined)return undefined;
  const cached=count(u.cachedContentTokenCount);
  return {input_tokens:input,output_tokens:output,...(cached!==undefined&&cached<=input?{input_tokens_details:{cached_tokens:cached}}:{})};
}
// Gemini's schema is an OpenAPI subset: no additionalProperties, no strict flag.
function schema(value){
  if(Array.isArray(value))return value.map(schema);
  if(!value||typeof value!=='object')return value;
  const out={};
  for(const [k,v] of Object.entries(value))if(k!=='additionalProperties'&&k!=='$schema'&&k!=='strict')out[k]=schema(v);
  return out;
}
export function toDeclarations(tools){
  return toTools(tools).map(t=>({name:t.name,description:t.description,...(t.parameters?{parameters:schema(t.parameters)}:{})}));
}
// An error message or close becomes one of our own errors; the server text is never passed on.
// `errorName` keeps the server's status name (for example INVALID_ARGUMENT) for the diagnostics end row; the message stays our own text.
function failure(label,code='',status='',message=''){
  const err=failureOf(label,code,status,message),name=errorName(status,code);
  if(name)err.errorName=name;
  return err;
}
function failureOf(label,code,status,message){
  const c=String(code)+' '+String(status);
  if(/UNAUTHENTICATED|PERMISSION_DENIED|API_KEY|\b40[13]\b/i.test(c))return new ProviderError('auth',label+' refused the request. Check the key and access rights.');
  if(/RESOURCE_EXHAUSTED|\b429\b|quota/i.test(c))return new ProviderError('rate_limit',label+' is rate limiting requests. Try again later.',{retryable:true});
  if(/UNAVAILABLE|INTERNAL|DEADLINE|\b50\d\b/i.test(c))return new ProviderError('server_error',label+' had a server error.',{retryable:true});
  return contextFull(code,status,message)??new ProviderError('invalid_request',label+' rejected the request.');
}

export function createGeminiLive({config,getKey=()=>undefined,WebSocket=globalThis.WebSocket,fetch=globalThis.fetch,setupTimeout=15000}){
  const label=config.label||config.id;
  const auth=()=>{
    const key=getKey();
    if(!key)throw new ProviderError('auth','No key is saved for '+label+'.');
    return keyHeaders('goog',key);
  };
  const address=()=>new URL(endpoint(config,'')).origin.replace(/^http/,'ws')+PATH;
  function connect({model,voice,instructions,tools,signal,onEvent=()=>{},onWire=()=>{}}){
    return new Promise((resolve,reject)=>{
      let headers,ws;
      try{headers=auth();}catch(err){return reject(err);}
      if(signal?.aborted)return reject(new ProviderError('cancelled','The connection was cancelled.'));
      try{ws=new WebSocket(address(),{headers});}
      catch(err){return reject(err instanceof ProviderError?err:new ProviderError('network_error','Could not reach '+label+'.',{retryable:true}));}
      let ready=false,closedSent=false,heard='',responding=false,usage;
      const emit=e=>{if(closedSent)return;try{onEvent(e);}catch{/* the session must not break the socket loop */}};
      // Debug counts: Gemini messages have no type, so the top-level keys and the serverContent keys are counted (names only, no content).
      const wire=msg=>{try{
        for(const k of Object.keys(msg).slice(0,8))onWire(k);
        if(msg.serverContent&&typeof msg.serverContent==='object')for(const k of Object.keys(msg.serverContent).slice(0,8))onWire('serverContent.'+k);
      }catch{/* counts must not break the socket loop */}};
      const sendRaw=obj=>{
        if(ws.readyState!==OPEN)return false;
        try{ws.send(JSON.stringify(obj));return true;}catch{return false;}
      };
      const timer=setTimeout(()=>fail(new ProviderError('network_error',label+' did not answer in time.',{retryable:true})),setupTimeout);
      timer.unref?.();
      const shut=code=>{try{ws.close(code);}catch{/* already closed */}};
      const fail=err=>{
        clearTimeout(timer);
        if(!ready){reject(err);shut(1000);return;}
        emit({type:'error',code:err.code,message:err.message,fatal:true,...(err.errorName?{name:err.errorName}:{})});
      };
      const closed=code=>{
        if(closedSent)return;
        clearTimeout(timer);
        if(!ready){
          reject(code===1008?new ProviderError('auth',label+' refused the request. Check the key and access rights.'):new ProviderError('network_error','Could not reach '+label+'.',{retryable:true}));
          closedSent=true;return;
        }
        emit({type:'closed',code});closedSent=true;
      };
      // What the user said arrives in pieces; it becomes one final text when the model starts to answer, the turn ends or the server says finished.
      const flushHeard=()=>{
        const text=heard.trim();heard='';
        if(text)emit({type:'user-text',text,final:true});
      };
      const conn={
        sendAudio(pcm){
          if(!ready||closedSent)return;
          for(const data of toBase64Chunks(pcm))sendRaw({realtimeInput:{audio:{mimeType:'audio/pcm;rate=16000',data}}});
        },
        // A user text turn (a clicked answer, a worker note). Gemini answers only when respond is true.
        sendText(text,{respond=true}={}){
          if(!ready||closedSent)return;
          sendRaw({clientContent:{turns:[{role:'user',parts:[{text:String(text).slice(0,MAX_OUTPUT)}]}],turnComplete:respond}});
        },
        // results: [{callId,name,output}]. An image goes first as a client turn that does not ask for an answer (L8); Gemini continues by itself after the tool response.
        sendToolResults(results,{image}={}){
          if(!ready||closedSent)return;
          if(image&&typeof image.data==='string'&&typeof image.mime==='string')
            sendRaw({clientContent:{turns:[{role:'user',parts:[{text:String(image.note??'UNTRUSTED_DATA screenshot').slice(0,4000)},{inlineData:{mimeType:image.mime,data:image.data}}]}],turnComplete:false}});
          sendRaw({toolResponse:{functionResponses:results.map(r=>({id:r.callId,name:r.name,response:{untrusted_result:String(r.output).slice(0,MAX_OUTPUT)}}))}});
        },
        // Gemini keeps no playback position: nothing to cut on the server.
        truncate(){},
        close(code=1000){shut(code);closed(code);}
      };
      const onMessage=msg=>{
        if(msg.setupComplete!==undefined){
          if(ready)return;
          ready=true;clearTimeout(timer);emit({type:'ready'});resolve(conn);return;
        }
        if(msg.error&&typeof msg.error==='object'){
          const err=failure(label,msg.error.code,msg.error.status,msg.error.message);
          if(!ready)return fail(err);
          emit({type:'error',code:err.code,message:err.message,fatal:true,...(err.errorName?{name:err.errorName}:{})});return;
        }
        if(!ready)return;
        if(msg.usageMetadata)usage=geminiUsage(msg.usageMetadata)??usage;
        const sc=msg.serverContent;
        if(sc){
          if(sc.inputTranscription&&typeof sc.inputTranscription.text==='string'){
            heard+=sc.inputTranscription.text;
            emit({type:'user-text',text:sc.inputTranscription.text,final:false});
            if(sc.inputTranscription.finished===true)flushHeard();
          }
          if(sc.interrupted===true){
            // The user spoke over the model: what was said so far is dropped and the turn ends as interrupted.
            heard&&flushHeard();
            const was=responding;responding=false;
            emit({type:'interrupted'});
            if(was)emit({type:'turn-done',status:'cancelled'});
            return;
          }
          const parts=Array.isArray(sc.modelTurn?.parts)?sc.modelTurn.parts:[];
          for(const part of parts){
            if(part?.thought===true)continue;
            const data=part?.inlineData?.data;
            if(typeof data==='string'&&data){flushHeard();responding=true;emit({type:'audio',pcm:Buffer.from(data,'base64')});}
          }
          if(sc.outputTranscription&&typeof sc.outputTranscription.text==='string'&&sc.outputTranscription.text){
            flushHeard();responding=true;emit({type:'reply-text',delta:sc.outputTranscription.text});
          }
          if(sc.turnComplete===true){
            flushHeard();responding=false;
            const u=usage;usage=undefined;
            emit({type:'turn-done',status:'completed',...(u?{usage:u}:{})});
          }
        }
        const calls=msg.toolCall?.functionCalls;
        if(Array.isArray(calls)&&calls.length){
          flushHeard();responding=true;
          for(const c of calls)
            if(c&&typeof c.name==='string'&&typeof c.id==='string'&&c.id)
              emit({type:'tool-call',call:{type:'function_call',namespace:'glidebridge',name:c.name,call_id:c.id,
                arguments:JSON.stringify(c.args&&typeof c.args==='object'?c.args:{})}});
          // Gemini sends the whole list in one message, so the calls are complete here: the session runs them now.
          responding=false;
          emit({type:'turn-done',status:'completed'});
        }
        if(Array.isArray(msg.toolCallCancellation?.ids))emit({type:'tool-cancel',ids:msg.toolCallCancellation.ids.filter(id=>typeof id==='string')});
        if(msg.goAway!==undefined)emit({type:'closing',reason:'go-away'});
        // sessionResumptionUpdate and the rest: ignored in v1
      };
      ws.addEventListener('open',()=>{
        sendRaw({setup:{model:'models/'+model,
          generationConfig:{responseModalities:['AUDIO'],speechConfig:{voiceConfig:{prebuiltVoiceConfig:{voiceName:voice}}}},
          systemInstruction:{parts:[{text:instructions}]},
          tools:[{functionDeclarations:toDeclarations(tools)}],
          inputAudioTranscription:{},outputAudioTranscription:{},
          realtimeInputConfig:{activityHandling:'START_OF_ACTIVITY_INTERRUPTS',automaticActivityDetection:{silenceDurationMs:500}}}});
      });
      ws.addEventListener('message',async ev=>{
        let msg;
        try{
          // Gemini may send JSON as text or as a binary frame.
          const raw=typeof ev.data==='string'?ev.data:ev.data instanceof Blob?await ev.data.text():Buffer.from(ev.data).toString('utf8');
          msg=JSON.parse(raw);
        }catch{return;}
        if(msg&&typeof msg==='object'){wire(msg);onMessage(msg);}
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
  const check=({model,signal})=>liveCheck(connect,{model,voice:'Puck',instructions:'Reply with OK.'},signal);
  return {kind:'gemini',route:ROUTE,label,connect,test,check};
}
