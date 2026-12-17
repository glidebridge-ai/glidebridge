import {randomUUID} from 'node:crypto';
import {PROBE,ProviderError,endpoint,interrupted,keyHeaders,normalizeUsage,parseDataUrl,probe,send} from './common.mjs';
import {sseEvents} from './sse.mjs';

export const ROUTE='openai-chat-v1';
const NOTE='[Glidebridge note] ';
const tooBig=()=>new ProviderError('invalid_request','The conversation has an input this server cannot take.');
// Canonical (Responses-shaped) input → Chat Completions messages. Leading developer text becomes ONE system message (many local chat templates reject a later system message); a developer item in the middle becomes a marked user note, or stays system with midSystem 'system'.
export function toMessages(input,instructions,{midSystem='user'}={}){
  const lead=typeof instructions==='string'&&instructions?[instructions]:[],messages=[];
  let leading=true;
  const textOf=content=>typeof content==='string'?content:null;
  for(const item of Array.isArray(input)?input:[]){
    if(item?.role==='developer'&&leading&&textOf(item.content)!==null){lead.push(item.content);continue;}
    leading=false;
    if(item?.role==='developer'){
      const text=textOf(item.content);if(text===null)throw tooBig();
      messages.push(midSystem==='system'?{role:'system',content:text}:{role:'user',content:NOTE+text});
    }else if(item?.role==='user'||item?.role==='assistant'){
      if(typeof item.content==='string')messages.push({role:item.role,content:item.content});
      else if(item.role==='user'&&Array.isArray(item.content))messages.push({role:'user',content:item.content.map(part=>{
        if(part?.type==='input_text'&&typeof part.text==='string')return {type:'text',text:part.text};
        if(part?.type==='input_image'&&parseDataUrl(part.image_url))return {type:'image_url',image_url:{url:part.image_url,detail:'high'}};
        throw tooBig();
      })});
      else throw tooBig();
    }else if(item?.type==='function_call'){
      if(typeof item.call_id!=='string'||typeof item.name!=='string'||typeof item.arguments!=='string')throw tooBig();
      const call={id:item.call_id,type:'function',function:{name:item.name,arguments:item.arguments}},last=messages.at(-1);
      // Text the assistant wrote just before a call, and calls in a row, share one assistant message.
      if(last?.role==='assistant'&&last.tool_calls)last.tool_calls.push(call);
      else if(last?.role==='assistant')last.tool_calls=[call];
      else messages.push({role:'assistant',content:null,tool_calls:[call]});
    }else if(item?.type==='function_call_output'){
      if(typeof item.call_id!=='string'||typeof item.output!=='string')throw tooBig();
      messages.push({role:'tool',tool_call_id:item.call_id,content:item.output});
    }else throw tooBig();
  }
  return [...(lead.length?[{role:'system',content:lead.join('\n\n')}]:[]),...messages];
}
// namespace tools → one flat function list.
export const toTools=tools=>(Array.isArray(tools)?tools:[]).flatMap(ns=>ns?.type==='namespace'?ns.tools:[ns]).filter(t=>t?.type==='function')
  .map(({name,description,parameters})=>({type:'function',function:{name,description,parameters}}));

export function createChatCompletions({config,getKey=()=>undefined,fetch=globalThis.fetch,now=Date.now}){
  const label=config.label||config.id,options=config.options??{};
  let warmedAt=-Infinity;
  const auth=()=>{
    const key=config.auth==='key'?getKey():undefined;
    if(config.auth==='key'&&!key)throw new ProviderError('auth','No key is saved for '+label+'.');
    return key?keyHeaders(config.headerStyle,key):{};
  };
  // `limit` is how many entries are read (500 for the picker, up to 1001 for the checklist). Azure also tells which models can chat and which are retiring.
  async function models(signal,{limit=500}={}){
    const {res,guard}=await send({fetch,url:endpoint(config,'/models'),method:'GET',headers:{accept:'application/json',...auth()},signal,timeout:15000,label});
    let data;
    try{data=await res.json();}catch(err){throw interrupted(err,signal,guard,label);}
    const out=[];
    for(const m of Array.isArray(data?.data)?data.data.slice(0,limit):[]){
      if(typeof m?.id!=='string'||!/^[^\x00-\x1f\x7f]{1,200}$/.test(m.id))continue;
      const context=m.max_model_len??m.context_length;
      const chat=m.capabilities?.chat_completion,retire=Date.parse(m.deprecation?.inference);
      const deprecated=m.lifecycle_status==='deprecated'||Number.isFinite(retire)&&retire<=now();
      out.push({remoteId:m.id,label:m.id,...(Number.isSafeInteger(context)?{context}:{}),...(typeof chat==='boolean'?{chat}:{}),...(deprecated?{deprecated:true}:{})});
    }
    return out;
  }
  async function run({model,input,instructions,tools,signal,onDelta,onToolDelta,reasoning,onTraceRequest}){
    const override=config.models?.[model]??{};
    const offered=override.tools===false?[]:toTools(tools);
    const effort=reasoning&&override.reasoning?.levels?.includes(reasoning)?reasoning:undefined;
    // The per-model reply limit and parameter name win over the server defaults; a per-model limit with no name anywhere is sent as max_tokens.
    const limit=override.maxOutput??options.maxTokens,limitParam=override.maxOutputParam??options.maxTokensParam??(override.maxOutput!==undefined?'max_tokens':undefined);
    const body={model,messages:toMessages(input,instructions,options),stream:true,
      ...(offered.length?{tools:offered}:{}),
      ...(options.streamUsage!==false?{stream_options:{include_usage:true}}:{}),
      ...(effort?{reasoning_effort:effort}:{}),
      ...(limitParam&&Number.isSafeInteger(limit)?{[limitParam]:limit}:{})};
    const url=endpoint(config,'/chat/completions'),headers={accept:'text/event-stream',...auth()};
    let traceFinish,guard;
    try{traceFinish=onTraceRequest?.({model,input,tools,...(instructions!==undefined?{instructions}:{}),stream:true,...(effort?{reasoning:{effort}}:{})});}catch{}
    try{
      const sent=await send({fetch,url,headers,body,signal,label,sentReasoning:!!effort});
      guard=sent.guard;
      const type=sent.res.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
      if(type&&type!=='text/event-stream'){await sent.res.body?.cancel();throw new ProviderError('invalid_stream',label+' did not return the expected response stream.',{retryable:true,status:sent.res.status});}
      let text='',usage,finish=null;
      const pending=new Map();
      for await(const {data} of sseEvents(sent.res.body)){
        if(data==='[DONE]')break;
        let event;
        try{event=JSON.parse(data);}catch{throw new ProviderError('invalid_stream',label+' sent a response that could not be read.');}
        if(event?.error)throw new ProviderError(/rate/i.test(String(event.error.type??event.error.code))?'rate_limit':'server_error',label+' reported an error.',{retryable:true});
        if(event?.usage)usage=normalizeUsage(event.usage)??usage;
        const choice=event?.choices?.[0];
        if(!choice)continue;
        const delta=choice.delta??{};
        // Reasoning text (reasoning_content / reasoning) is not shown and not kept.
        if(typeof delta.content==='string'&&delta.content){text+=delta.content;onDelta?.(delta.content);}
        for(const part of Array.isArray(delta.tool_calls)?delta.tool_calls:[]){
          const index=Number.isSafeInteger(part?.index)?part.index:0;
          let call=pending.get(index);
          if(!call){
            if(pending.size>=16)throw new ProviderError('invalid_stream',label+' sent too many tool calls.');
            call={id:'',name:'',args:''};pending.set(index,call);
          }
          if(typeof part.id==='string'&&part.id)call.id=part.id;
          if(typeof part.function?.name==='string'&&part.function.name&&!call.name){call.name=part.function.name;try{onToolDelta?.({kind:'start',index,callId:call.id,name:call.name});}catch{}}
          if(typeof part.function?.arguments==='string'&&part.function.arguments){
            call.args+=part.function.arguments;
            if(call.args.length>150000)throw new ProviderError('invalid_stream',label+' sent a tool call that is too long.');
            try{onToolDelta?.({kind:'args',index,callId:call.id,name:call.name,delta:part.function.arguments});}catch{}
          }
        }
        if(choice.finish_reason)finish=choice.finish_reason;
      }
      if(!finish)throw new ProviderError('stream_interrupted',label+' ended the response early. You can keep the partial text or try again.',{retryable:true});
      if(finish==='length')throw new ProviderError('response_incomplete',label+' stopped at its length limit before the reply was complete.');
      if(finish==='content_filter')throw new ProviderError('invalid_request',label+' blocked the reply with a content filter.');
      const seen=new Set(),calls=[...pending.entries()].sort((a,b)=>a[0]-b[0]).map(([index,c])=>{
        if(!c.name)throw new ProviderError('invalid_stream',label+' sent a tool call without a name.');
        const id=c.id&&c.id.length<=200&&!seen.has(c.id)?c.id:'gb_'+randomUUID();
        seen.add(id);try{onToolDelta?.({kind:'end',index,callId:id,name:c.name});}catch{}
        return {type:'function_call',namespace:'glidebridge',call_id:id,name:c.name,arguments:c.args||'{}',status:'completed'};
      });
      try{traceFinish?.(usage);}catch{}
      return {text,usage,calls,route:ROUTE};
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
  // Check: one short, non-streamed request with one unused tool. A reply limit is sent only when run() would send one (same name rule), so a model that refuses max_tokens is not reported wrongly.
  async function check({model,signal}){
    const override=config.models?.[model]??{},tools=override.tools===false?[]:toTools([PROBE]);
    const limitParam=override.maxOutputParam??options.maxTokensParam??(override.maxOutput!==undefined?'max_tokens':undefined);
    return probe({fetch,url:endpoint(config,'/chat/completions'),headers:auth(),signal,
      body:{model,messages:[{role:'user',content:'Reply with OK.'}],...(limitParam?{[limitParam]:16}:{}),stream:false,...(tools.length?{tools,tool_choice:'auto'}:{})}});
  }
  return {run,models,warm,check};
}
