import {randomUUID} from 'node:crypto';
import {PROBE,ProviderError,endpoint,interrupted,keyHeaders,parseDataUrl,plainInput,probe,responsesUsage,send} from './common.mjs';
import {sseEvents} from './sse.mjs';

export const ROUTE='openai-responses-v1';
const tooBig=()=>new ProviderError('invalid_request','The conversation has an input this server cannot take.');
// Canonical input is already Responses-shaped. Items are rebuilt field by field, so nothing unknown (for example the ChatGPT-only `namespace`, or `_carry`) reaches the API.
export function toItems(input){
  const out=[];
  for(const item of plainInput(Array.isArray(input)?input:[])){
    if(item?.role==='developer'||item?.role==='user'||item?.role==='assistant'){
      if(typeof item.content==='string')out.push({role:item.role,content:item.content});
      else if(item.role==='user'&&Array.isArray(item.content))out.push({role:'user',content:item.content.map(part=>{
        if(part?.type==='input_text'&&typeof part.text==='string')return {type:'input_text',text:part.text};
        if(part?.type==='input_image'&&parseDataUrl(part.image_url))return {type:'input_image',image_url:part.image_url,detail:'high'};
        throw tooBig();
      })});
      else throw tooBig();
    }else if(item?.type==='function_call'){
      if(typeof item.call_id!=='string'||typeof item.name!=='string'||typeof item.arguments!=='string')throw tooBig();
      out.push({type:'function_call',call_id:item.call_id,name:item.name,arguments:item.arguments});
    }else if(item?.type==='function_call_output'){
      if(typeof item.call_id!=='string'||typeof item.output!=='string')throw tooBig();
      out.push({type:'function_call_output',call_id:item.call_id,output:item.output});
    }else throw tooBig();
  }
  return out;
}
// namespace tools → one flat function list (the API key route takes plain functions).
export const toTools=tools=>(Array.isArray(tools)?tools:[]).flatMap(ns=>ns?.type==='namespace'?ns.tools:[ns]).filter(t=>t?.type==='function')
  .map(({name,description,parameters})=>({type:'function',name,description,parameters,strict:false}));
const EFFORT_NAME={max:'xhigh'};
const citationsOf=list=>(Array.isArray(list)?list:[]).filter(a=>a?.type==='url_citation'&&typeof a.url==='string').map(a=>({title:String(a.title??''),url:a.url}));
const failCode=code=>/rate|quota/i.test(String(code))?'rate_limit':'server_error';

export function createResponses({config,getKey=()=>undefined,fetch=globalThis.fetch}){
  const label=config.label||config.id;
  let warmedAt=-Infinity;
  const auth=()=>{
    const key=getKey();
    if(!key)throw new ProviderError('auth','No key is saved for '+label+'.');
    return keyHeaders(config.headerStyle,key);
  };
  // `all` (the checklist) also returns names the chat list drops, with `chat:false`; a realtime name has `live:true`.
  async function models(signal,{all=false,limit=500}={}){
    const {res,guard}=await send({fetch,url:endpoint(config,'/models'),method:'GET',headers:{accept:'application/json',...auth()},signal,timeout:15000,label});
    let data;
    try{data=await res.json();}catch(err){throw interrupted(err,signal,guard,label);}
    const out=[];
    for(const m of Array.isArray(data?.data)?data.data.slice(0,all?limit:1000):[]){
      const id=m?.id;
      if(typeof id!=='string'||!/^[\x21-\x7e]{1,200}$/.test(id))continue;
      const chat=/^(gpt-|o\d|chatgpt-)/.test(id)&&!/audio|realtime|tts|transcribe|image|embedding|moderation|search/.test(id);
      if(!all&&!chat)continue;
      out.push({remoteId:id,label:id,...(all?{chat}:{}),...(all&&/realtime/.test(id)?{live:true}:{})});
      if(out.length>=(all?limit:500))break;
    }
    return out;
  }
  async function run({model,input,instructions,tools,signal,onDelta,onToolDelta,reasoning,onTraceRequest}){
    const effort=reasoning?(EFFORT_NAME[reasoning]??reasoning):undefined;
    const offered=config.models?.[model]?.tools===false?[]:toTools(tools);
    const body={model,input:toItems(input),stream:true,store:false,
      ...(typeof instructions==='string'&&instructions?{instructions}:{}),
      ...(offered.length?{tools:offered}:{}),
      ...(effort?{reasoning:{effort}}:{}),
      ...(Number.isSafeInteger(config.models?.[model]?.maxOutput)?{max_output_tokens:config.models[model].maxOutput}:{})};
    const url=endpoint(config,'/responses'),headers={accept:'text/event-stream',...auth()};
    let traceFinish,guard;
    try{traceFinish=onTraceRequest?.({model,input:plainInput(input),tools,...(instructions!==undefined?{instructions}:{}),stream:true,...(effort?{reasoning:{effort}}:{})});}catch{}
    try{
      const sent=await send({fetch,url,headers,body,signal,label,sentReasoning:!!effort});
      guard=sent.guard;
      const type=sent.res.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
      if(type&&type!=='text/event-stream'){await sent.res.body?.cancel();throw new ProviderError('invalid_stream',label+' did not return the expected response stream.',{retryable:true,status:sent.res.status});}
      let text='',usage,done=false;
      const items=new Map(),citations=[];
      const slot=index=>{
        let call=items.get(index);
        if(!call){
          if(items.size>=16)throw new ProviderError('invalid_stream',label+' sent too many tool calls.');
          call={id:'',name:'',args:'',started:false,ended:false};items.set(index,call);
        }
        return call;
      };
      const start=(index,call)=>{if(!call.started&&call.name){call.started=true;try{onToolDelta?.({kind:'start',index,callId:call.id,name:call.name});}catch{}}};
      for await(const {data} of sseEvents(sent.res.body)){
        if(data==='[DONE]')break;
        let event;
        try{event=JSON.parse(data);}catch{throw new ProviderError('invalid_stream',label+' sent a response that could not be read.');}
        const kind=event?.type;
        if(kind==='response.output_text.delta'){
          if(typeof event.delta==='string'&&event.delta){text+=event.delta;onDelta?.(event.delta);}
        }else if(kind==='response.output_text.annotation.added'){
          citations.push(...citationsOf([event.annotation]));
        }else if(kind==='response.output_item.added'&&event.item?.type==='function_call'){
          const index=Number.isSafeInteger(event.output_index)?event.output_index:items.size,call=slot(index);
          if(typeof event.item.call_id==='string')call.id=event.item.call_id;
          if(typeof event.item.name==='string')call.name=event.item.name;
          start(index,call);
        }else if(kind==='response.function_call_arguments.delta'){
          const index=Number.isSafeInteger(event.output_index)?event.output_index:0,call=slot(index);
          if(typeof event.delta==='string'&&event.delta){
            call.args+=event.delta;
            if(call.args.length>150000)throw new ProviderError('invalid_stream',label+' sent a tool call that is too long.');
            try{onToolDelta?.({kind:'args',index,callId:call.id,name:call.name,delta:event.delta});}catch{}
          }
        }else if(kind==='response.output_item.done'&&event.item?.type==='function_call'){
          const index=Number.isSafeInteger(event.output_index)?event.output_index:0,call=slot(index);
          if(typeof event.item.call_id==='string')call.id=event.item.call_id;
          if(typeof event.item.name==='string')call.name=event.item.name;
          if(typeof event.item.arguments==='string'&&event.item.arguments.length<=150000)call.args=event.item.arguments;
          start(index,call);call.ended=true;
        }else if(kind==='response.completed'){
          usage=responsesUsage(event.response?.usage)??usage;
          for(const part of Array.isArray(event.response?.output)?event.response.output:[])
            if(part?.type==='message')for(const c of Array.isArray(part.content)?part.content:[])citations.push(...citationsOf(c?.annotations));
          done=true;break;
        }else if(kind==='response.incomplete'){
          throw new ProviderError('response_incomplete',label+' stopped at its length limit before the reply was complete.');
        }else if(kind==='response.failed'||kind==='error'){
          const code=event.response?.error?.code??event.error?.code??event.code;
          throw new ProviderError(failCode(code),label+' reported an error.',{retryable:true});
        }
      }
      if(!done)throw new ProviderError('stream_interrupted',label+' ended the response early. You can keep the partial text or try again.',{retryable:true});
      const seen=new Set(),calls=[...items.entries()].sort((a,b)=>a[0]-b[0]).map(([index,c])=>{
        if(!c.name)throw new ProviderError('invalid_stream',label+' sent a tool call without a name.');
        const id=c.id&&c.id.length<=200&&!seen.has(c.id)?c.id:'gb_'+randomUUID();
        seen.add(id);try{onToolDelta?.({kind:'end',index,callId:id,name:c.name});}catch{}
        return {type:'function_call',namespace:'glidebridge',call_id:id,name:c.name,arguments:c.args||'{}',status:'completed'};
      });
      try{traceFinish?.(usage);}catch{}
      return {text,usage,calls,route:ROUTE,...(citations.length?{citations:citations.slice(0,32)}:{})};
    }catch(err){
      try{traceFinish?.(undefined,false);}catch{}
      throw interrupted(err,signal,guard,label);
    }
  }
  // Connection pre-warm only: one model listing per 60 s, errors ignored.
  async function warm(now=Date.now()){
    if(now-warmedAt<60000)return false;
    warmedAt=now;
    try{await models();return true;}catch{return false;}
  }
  async function check({model,signal}){
    const tools=config.models?.[model]?.tools===false?[]:toTools([PROBE]);
    return probe({fetch,url:endpoint(config,'/responses'),headers:auth(),signal,body:{model,input:'Reply with OK.',max_output_tokens:16,store:false,...(tools.length?{tools}:{})}});
  }
  return {run,models,warm,check};
}
