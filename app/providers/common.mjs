// Shared pieces of the non-ChatGPT provider adapters (#17). Network access goes through an injected `fetch`, so tests and the demo never touch the network.
export class ProviderError extends Error {
  constructor(code,message,{status,retryable=false,param}={}){
    super(message);this.name='ProviderError';this.code=code;this.retryable=retryable;
    if(status!==undefined)this.status=status;
    if(param)this.param=param;
  }
}
// The server's error code or type name for the diagnostics (for example context_length_exceeded or INVALID_ARGUMENT): the first one that is a short identifier, else undefined. Never the message text.
const ERROR_NAME=/^[A-Za-z][\w.-]{0,63}$/;
export const errorName=(...names)=>names.find(n=>typeof n==='string'&&ERROR_NAME.test(n));
// Live: the conversation got too long for the model. The server's code, type and message are only matched, never kept; the error has our own code and text.
export const CONTEXT_TEXT='The Live conversation got too long for the model. Start Live again to continue; your chat is kept.';
const CONTEXT_FULL=/context_length|context_window|too.?long|maximum context|token limit/i;
export const contextFull=(...parts)=>CONTEXT_FULL.test(parts.filter(p=>typeof p==='string'||typeof p==='number').join(' '))?new ProviderError('context',CONTEXT_TEXT):undefined;
// Messages are our own text: a server message can echo the request (screenshots, chat), so it is never passed on.
export function statusError(status,label,{sentReasoning=false,body=''}={}){
  const opts={status};
  if((status===400||status===422)&&sentReasoning&&/reasoning|thinking|effort/i.test(body))
    return new ProviderError('reasoning_unsupported',label+' does not support this thinking level.',{...opts,param:'reasoning_effort'});
  if(status===401||status===403)return new ProviderError('auth',label+' refused the request. Check the key and access rights.',opts);
  if(status===404)return new ProviderError('model_not_found',label+' does not have this model or endpoint.',opts);
  if(status===429)return new ProviderError('rate_limit',label+' is rate limiting requests. Try again later.',{...opts,retryable:true});
  if(status>=500)return new ProviderError('server_error',label+' had a server error.',{...opts,retryable:true});
  return new ProviderError('invalid_request',label+' rejected the request (HTTP '+status+').',opts);
}
// Check (E6): one tiny request per model. The result is one of seven codes; the server's text is only matched, never kept or shown.
export const PROBE={type:'function',name:'glidebridge_check',description:'Not used.',parameters:{type:'object',properties:{}}};
export function checkCode(status,body=''){
  if(status>=200&&status<300)return 'works';
  if(status===401||status===403)return 'auth';
  if(status===429)return 'rate-limit';
  if((status===400||status===422)&&/tool|function/i.test(body))return 'no-tools';
  // A refused parameter (for example max_tokens on a reasoning model) says nothing about the API format.
  if((status===400||status===422)&&/unsupported.parameter|unsupported_parameter|unknown.parameter|unrecognized request argument/i.test(body))return 'error';
  if(status===404||/DeploymentNotFound|model_not_found|does not exist/i.test(body))return 'not-deployed';
  if(status===405||status===400&&/operation.*not supported|does not work with|unsupported|not supported for this/i.test(body))return 'wrong-format';
  return 'error';
}
// POST one JSON body and return {code,status?}. No redirect, no retry, at most 64 KB of the answer is read. A cancel throws; any other failure is the code `error`.
export async function probe({fetch,url,headers,body,signal,timeout=20000}){
  const guard=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(timeout)]);
  let res;
  try{res=await fetch(url,{method:'POST',redirect:'error',signal:guard,headers:{'content-type':'application/json',accept:'application/json',...headers},body:JSON.stringify(body)});}
  catch{if(signal?.aborted)throw new ProviderError('cancelled','The check was cancelled.');return {code:'error'};}
  let text='';
  if(!res.ok){
    try{
      const reader=res.body?.getReader();
      for(let size=0;reader&&size<65536;){const {done,value}=await reader.read();if(done)break;size+=value.length;text+=Buffer.from(value).toString('utf8');}
      await reader?.cancel().catch(()=>{});
    }catch{/* the status is enough */}
  }else await res.body?.cancel().catch(()=>{});
  return {code:checkCode(res.status,text.slice(0,65536)),status:res.status};
}
// A Live check opens the session without a microphone or speaker, then closes it at once. No audio is sent.
export async function liveCheck(connect,params,signal){
  try{const conn=await connect({...params,tools:[],signal});conn.close(1000);return {code:'works'};}
  catch(err){
    if(err?.code==='cancelled')throw err;
    return {code:err?.code==='auth'?'auth':err?.code==='rate_limit'?'rate-limit':'error'};
  }
}
// The key header for a style. Bearer is the default; `goog` is internal to the Gemini preset.
export function keyHeaders(style,key){
  return style==='api-key'?{'api-key':key}:style==='x-api-key'?{'x-api-key':key}:style==='goog'?{'x-goog-api-key':key}:{authorization:'Bearer '+key};
}
export const loopbackHost=host=>['127.0.0.1','localhost','[::1]'].includes(String(host).toLowerCase());
// The Chat Completions endpoint of a configured base URL. Revalidated on every request, not only when saved.
export function endpoint(config,path){
  let url;
  try{url=new URL(config.baseURL);}catch{throw new ProviderError('invalid_request','The server address is not valid.');}
  if(!['http:','https:'].includes(url.protocol)||url.username||url.password||url.search||url.hash)
    throw new ProviderError('invalid_request','The server address is not valid.');
  if(!loopbackHost(url.hostname)&&(config.remote!==true||url.protocol!=='https:'))
    throw new ProviderError('invalid_request','A server outside this PC needs https and the remote setting.');
  return url.origin+url.pathname.replace(/\/+$/,'')+path;
}
export function parseDataUrl(url){
  const m=/^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(typeof url==='string'?url:'');
  return m?{mime:m[1],data:m[2]}:null;
}
const count=n=>Number.isSafeInteger(n)&&n>=0?n:undefined;
// Chat Completions usage → the Responses shape the usage ledger, trace and engine read.
export function normalizeUsage(u){
  const input=count(u?.prompt_tokens),output=count(u?.completion_tokens);
  if(input===undefined||output===undefined)return undefined;
  const cached=count(u.prompt_tokens_details?.cached_tokens),reasoning=count(u.completion_tokens_details?.reasoning_tokens);
  return {input_tokens:input,output_tokens:output,
    ...(cached!==undefined&&cached<=input?{input_tokens_details:{cached_tokens:cached}}:{}),
    ...(reasoning!==undefined?{output_tokens_details:{reasoning_tokens:reasoning}}:{})};
}
// Responses usage (OpenAI key route) is already in the canonical shape; copy only the known whole-number fields.
export function responsesUsage(u){
  const input=count(u?.input_tokens),output=count(u?.output_tokens);
  if(input===undefined||output===undefined)return undefined;
  const cached=count(u.input_tokens_details?.cached_tokens),reasoning=count(u.output_tokens_details?.reasoning_tokens);
  return {input_tokens:input,output_tokens:output,
    ...(cached!==undefined&&cached<=input?{input_tokens_details:{cached_tokens:cached}}:{}),
    ...(reasoning!==undefined?{output_tokens_details:{reasoning_tokens:reasoning}}:{})};
}
// Anthropic reports the cached part of the prompt apart from input_tokens; the canonical input_tokens is the whole prompt.
export function anthropicUsage(start,delta){
  const input=count(start?.input_tokens),output=count(delta?.output_tokens)??count(start?.output_tokens);
  if(input===undefined||output===undefined)return undefined;
  const read=count(start.cache_read_input_tokens)??0,made=count(start.cache_creation_input_tokens)??0,total=input+read+made;
  return {input_tokens:total,output_tokens:output,...(read>0?{input_tokens_details:{cached_tokens:read}}:{})};
}
// Input items carry opaque provider state (`_carry`) only for the adapter that wrote it; every other route sees plain items.
export const plainInput=input=>Array.isArray(input)?input.map(item=>item&&typeof item==='object'&&'_carry' in item?(({_carry,...rest})=>rest)(item):item):input;
// One request: no redirects (a redirect could forward the body), no retries, a 180 s deadline on headers and body. Returns the open response.
export async function send({fetch,url,method='POST',headers={},body,signal,timeout=180000,label,sentReasoning=false}){
  const guard=AbortSignal.any([...(signal?[signal]:[]),AbortSignal.timeout(timeout)]);
  let res;
  try{
    res=await fetch(url,{method,redirect:'error',signal:guard,headers:{...(body!==undefined?{'content-type':'application/json'}:{}),...headers},
      ...(body!==undefined?{body:JSON.stringify(body)}:{})});
  }catch(err){throw interrupted(err,signal,guard,label,'network_error');}
  if(!res.ok){
    let text='';
    try{text=(await res.text()).slice(0,4096);}catch{}
    throw statusError(res.status,label,{sentReasoning,body:text});
  }
  return {res,guard};
}
// Maps any failure while sending or reading to our own error; the original message is never shown.
export function interrupted(err,signal,guard,label,code='stream_interrupted'){
  if(err instanceof ProviderError)return err;
  if(signal?.aborted)return new ProviderError('cancelled','The response was cancelled.');
  if(guard?.aborted)return new ProviderError('network_error',label+' did not answer in time.',{retryable:true});
  return new ProviderError(code,code==='network_error'?'Could not reach '+label+'.':label+' ended the response early. You can keep the partial text or try again.',{retryable:true});
}
