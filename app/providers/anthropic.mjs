import {randomUUID} from 'node:crypto';
import {PROBE,ProviderError,anthropicUsage,endpoint,interrupted,keyHeaders,parseDataUrl,plainInput,probe,send} from './common.mjs';
import {sseEvents} from './sse.mjs';

export const ROUTE='anthropic-messages-v1';
const VERSION='2023-06-01',NOTE='[Glidebridge note] ',CARRY_MAX=64*1024,IMAGE_MAX=5*1024*1024,DEFAULT_MAX=8192;
// Thinking budget per level. minimal (and Auto) sends no thinking; xhigh and max are clamped to high.
const BUDGET={low:2048,medium:8192,high:16384,xhigh:16384,max:16384};
const tooBig=()=>new ProviderError('invalid_request','The conversation has an input this server cannot take.');
const isResult=block=>block?.type==='tool_result';
const validCarry=(carry,{id,model})=>carry&&carry.provider==='anthropic'&&carry.id===id&&carry.model===model&&Array.isArray(carry.blocks)&&
  carry.blocks.every(b=>(b?.type==='thinking'&&typeof b.thinking==='string'&&typeof b.signature==='string')||(b?.type==='redacted_thinking'&&typeof b.data==='string'));
// Canonical (Responses-shaped) input → {system, messages, turnCarry}. Same-role messages are merged; tool results come first in their user message.
// `turnCarry` maps an assistant message to the thinking blocks saved with its tool call (the adapter decides later whether to send them).
export function toMessages(input,instructions,{id,model}={}){
  const system=typeof instructions==='string'&&instructions?[instructions]:[],messages=[],turnCarry=new Map();
  let leading=true,open=null;
  const push=(role,blocks)=>{
    if(!blocks.length)return messages.at(-1);
    const last=messages.at(-1);
    if(last?.role===role){last.content.push(...blocks);return last;}
    const message={role,content:[...blocks]};messages.push(message);return message;
  };
  const text=value=>(value?[{type:'text',text:value}]:[]);
  for(const item of Array.isArray(input)?input:[]){
    if(item?.role==='developer'&&leading&&typeof item.content==='string'){system.push(item.content);continue;}
    leading=false;
    if(item?.role==='developer'){
      if(typeof item.content!=='string')throw tooBig();
      open=null;push('user',text(NOTE+item.content));
    }else if(item?.role==='user'||item?.role==='assistant'){
      open=null;
      if(typeof item.content==='string')push(item.role,text(item.content));
      else if(item.role==='user'&&Array.isArray(item.content))push('user',item.content.map(part=>{
        if(part?.type==='input_text'&&typeof part.text==='string')return {type:'text',text:part.text};
        const image=part?.type==='input_image'?parseDataUrl(part.image_url):null;
        if(image){
          if(image.data.length*3/4>IMAGE_MAX)throw new ProviderError('invalid_request','An image is too large for this server (5 MB limit).');
          return {type:'image',source:{type:'base64',media_type:image.mime,data:image.data}};
        }
        throw tooBig();
      }));
      else throw tooBig();
    }else if(item?.type==='function_call'){
      if(typeof item.call_id!=='string'||typeof item.name!=='string'||typeof item.arguments!=='string')throw tooBig();
      let args;
      try{args=JSON.parse(item.arguments);}catch{throw tooBig();}
      if(!args||typeof args!=='object'||Array.isArray(args))throw tooBig();
      const block={type:'tool_use',id:item.call_id,name:item.name,input:args},carry=item._carry;
      if(carry?.same&&open){open.assistant.content.push(block);continue;}
      const last=messages.at(-1),assistant=last?.role==='assistant'?last:(messages.push({role:'assistant',content:[]}),messages.at(-1));
      assistant.content.push(block);
      open={assistant,user:null};
      if(validCarry(carry,{id,model}))turnCarry.set(assistant,carry.blocks);
    }else if(item?.type==='function_call_output'){
      if(typeof item.call_id!=='string'||typeof item.output!=='string')throw tooBig();
      const block={type:'tool_result',tool_use_id:item.call_id,content:item.output};
      if(open){
        if(!open.user)open.user=push('user',[block]);else open.user.content.push(block);
      }else push('user',[block]);
    }else throw tooBig();
  }
  return {system:system.join('\n\n'),messages,turnCarry};
}
// Thinking on a tool turn: the saved thinking blocks of the whole current turn must go back first in each assistant message. If any is missing (restart, compaction, model switch, size cap) thinking is left off for this request.
function applyThinking(messages,turnCarry,budget){
  if(!budget)return false;
  let start=-1;
  messages.forEach((m,i)=>{if(m.role==='user'&&!m.content.some(isResult))start=i;});
  const turn=messages.slice(start+1).filter(m=>m.role==='assistant');
  if(!turn.every(m=>turnCarry.has(m)))return false;
  for(const m of turn)m.content.unshift(...structuredClone(turnCarry.get(m)));
  return true;
}
// namespace tools → Anthropic tool schemas.
export const toTools=tools=>(Array.isArray(tools)?tools:[]).flatMap(ns=>ns?.type==='namespace'?ns.tools:[ns]).filter(t=>t?.type==='function')
  .map(({name,description,parameters})=>({name,description,input_schema:parameters}));
const errorCode=type=>({invalid_request_error:'invalid_request',authentication_error:'auth',permission_error:'auth',not_found_error:'model_not_found',rate_limit_error:'rate_limit'})[type]??'server_error';

export function createAnthropic({config,getKey=()=>undefined,fetch=globalThis.fetch}){
  const label=config.label||config.id;
  let warmedAt=-Infinity;
  const auth=()=>{
    const key=getKey();
    if(!key)throw new ProviderError('auth','No key is saved for '+label+'.');
    return {...keyHeaders(config.headerStyle??'x-api-key',key),'anthropic-version':VERSION};
  };
  async function models(signal,{limit=500}={}){
    const {res,guard}=await send({fetch,url:endpoint(config,'/models?limit=1000'),method:'GET',headers:{accept:'application/json',...auth()},signal,timeout:15000,label});
    let data;
    try{data=await res.json();}catch(err){throw interrupted(err,signal,guard,label);}
    const out=[];
    for(const m of Array.isArray(data?.data)?data.data.slice(0,1000):[]){
      if(typeof m?.id!=='string'||!/^[\x21-\x7e]{1,200}$/.test(m.id)||!m.id.startsWith('claude'))continue;
      const name=typeof m.display_name==='string'&&m.display_name.length<=80&&!/[\x00-\x1f\x7f]/.test(m.display_name)?m.display_name:m.id;
      out.push({remoteId:m.id,label:name,chat:true});
      if(out.length>=limit)break;
    }
    return out;
  }
  async function run({model,input,instructions,tools,signal,onDelta,onToolDelta,reasoning,onTraceRequest}){
    const override=config.models?.[model]??{};
    const offered=override.tools===false?[]:toTools(tools);
    const {system,messages,turnCarry}=toMessages(input,instructions,{id:config.id,model});
    const budget=BUDGET[reasoning];
    const thinkingOn=applyThinking(messages,turnCarry,budget);
    const base=Number.isSafeInteger(override.maxOutput)&&override.maxOutput>=256?override.maxOutput:DEFAULT_MAX;
    // max_tokens must be larger than the thinking budget.
    const body={model,max_tokens:thinkingOn?Math.max(base,budget+4096):base,stream:true,messages,
      ...(system?{system}:{}),
      ...(offered.length?{tools:offered}:{}),
      ...(thinkingOn?{thinking:{type:'enabled',budget_tokens:budget}}:{})};
    const url=endpoint(config,'/messages'),headers={accept:'text/event-stream',...auth()};
    let traceFinish,guard;
    try{traceFinish=onTraceRequest?.({model,input:plainInput(input),tools,...(instructions!==undefined?{instructions}:{}),stream:true,...(thinkingOn?{reasoning:{effort:reasoning}}:{})});}catch{}
    try{
      const sent=await send({fetch,url,headers,body,signal,label,sentReasoning:thinkingOn});
      guard=sent.guard;
      const type=sent.res.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
      if(type&&type!=='text/event-stream'){await sent.res.body?.cancel();throw new ProviderError('invalid_stream',label+' did not return the expected response stream.',{retryable:true,status:sent.res.status});}
      let text='',startUsage,deltaUsage,stop=null,ended=false,thinkingSize=0;
      const blocks=new Map();
      for await(const {data} of sseEvents(sent.res.body)){
        let event;
        try{event=JSON.parse(data);}catch{throw new ProviderError('invalid_stream',label+' sent a response that could not be read.');}
        const kind=event?.type;
        if(kind==='message_start')startUsage=event.message?.usage;
        else if(kind==='content_block_start'){
          const index=event.index,block=event.content_block;
          if(!Number.isSafeInteger(index)||!block)continue;
          if(blocks.size>=32)throw new ProviderError('invalid_stream',label+' sent too many blocks.');
          if(block.type==='tool_use'){
            const call={type:'tool_use',id:typeof block.id==='string'?block.id:'',name:typeof block.name==='string'?block.name:'',args:''};
            blocks.set(index,call);
            if(!call.name)throw new ProviderError('invalid_stream',label+' sent a tool call without a name.');
            try{onToolDelta?.({kind:'start',index,callId:call.id,name:call.name});}catch{}
          }else if(block.type==='thinking')blocks.set(index,{type:'thinking',thinking:typeof block.thinking==='string'?block.thinking:'',signature:typeof block.signature==='string'?block.signature:''});
          else if(block.type==='redacted_thinking')blocks.set(index,{type:'redacted_thinking',data:typeof block.data==='string'?block.data:''});
          else if(block.type==='text'){blocks.set(index,{type:'text'});if(typeof block.text==='string'&&block.text){text+=block.text;onDelta?.(block.text);}}
        }else if(kind==='content_block_delta'){
          const block=blocks.get(event.index),d=event.delta;
          if(!block||!d)continue;
          if(d.type==='text_delta'&&block.type==='text'&&typeof d.text==='string'&&d.text){text+=d.text;onDelta?.(d.text);}
          else if(d.type==='input_json_delta'&&block.type==='tool_use'&&typeof d.partial_json==='string'&&d.partial_json){
            block.args+=d.partial_json;
            if(block.args.length>150000)throw new ProviderError('invalid_stream',label+' sent a tool call that is too long.');
            try{onToolDelta?.({kind:'args',index:event.index,callId:block.id,name:block.name,delta:d.partial_json});}catch{}
          }else if(d.type==='thinking_delta'&&block.type==='thinking'&&typeof d.thinking==='string'){
            thinkingSize+=d.thinking.length;block.thinking+=d.thinking;
          }else if(d.type==='signature_delta'&&block.type==='thinking'&&typeof d.signature==='string')block.signature+=d.signature;
          if(thinkingSize>4*1024*1024)throw new ProviderError('invalid_stream',label+' sent too much thinking text.');
        }else if(kind==='message_delta'){
          if(typeof event.delta?.stop_reason==='string')stop=event.delta.stop_reason;
          if(event.usage)deltaUsage=event.usage;
        }else if(kind==='message_stop'){ended=true;break;}
        else if(kind==='error')throw new ProviderError(errorCode(event.error?.type),label+' reported an error.',{retryable:['rate_limit','server_error'].includes(errorCode(event.error?.type))});
      }
      if(!ended||!stop)throw new ProviderError('stream_interrupted',label+' ended the response early. You can keep the partial text or try again.',{retryable:true});
      if(stop==='max_tokens')throw new ProviderError('response_incomplete',label+' stopped at its length limit before the reply was complete.');
      if(stop==='refusal')throw new ProviderError('invalid_request',label+' declined to answer.');
      const seen=new Set(),calls=[...blocks.entries()].sort((a,b)=>a[0]-b[0]).filter(([,b])=>b.type==='tool_use').map(([index,c])=>{
        const id=c.id&&c.id.length<=200&&!seen.has(c.id)?c.id:'gb_'+randomUUID();
        seen.add(id);try{onToolDelta?.({kind:'end',index,callId:id,name:c.name});}catch{}
        return {type:'function_call',namespace:'glidebridge',call_id:id,name:c.name,arguments:c.args||'{}',status:'completed'};
      });
      const usage=anthropicUsage(startUsage,deltaUsage);
      // Thinking blocks go back unchanged with the next request of this tool turn (see toMessages). Too large to keep = thinking is skipped on the next request.
      let carry;
      if(thinkingOn&&calls.length){
        const saved=[...blocks.entries()].sort((a,b)=>a[0]-b[0]).map(([,b])=>b).filter(b=>b.type==='thinking'||b.type==='redacted_thinking');
        if(JSON.stringify(saved).length<=CARRY_MAX)carry={provider:'anthropic',id:config.id,model,blocks:saved};
      }
      try{traceFinish?.(usage);}catch{}
      return {text,usage,calls,route:ROUTE,...(carry?{carry}:{})};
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
    return probe({fetch,url:endpoint(config,'/messages'),headers:auth(),signal,body:{model,max_tokens:16,messages:[{role:'user',content:'Reply with OK.'}],...(tools.length?{tools}:{})}});
  }
  return {run,models,warm,check};
}
