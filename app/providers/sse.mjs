import {ProviderError} from './common.mjs';
// Server-sent events from a fetch body: yields {event,data} per blank-line-terminated block. Comments and unknown fields are ignored.
const block=raw=>{
  let event='',data=[];
  for(const line of raw.split(/\r?\n/)){
    if(!line||line[0]===':')continue;
    const i=line.indexOf(':'),field=i<0?line:line.slice(0,i),value=i<0?'':line.slice(i+1).replace(/^ /,'');
    if(field==='event')event=value;else if(field==='data')data.push(value);
  }
  return data.length?{event,data:data.join('\n')}:null;
};
export async function* sseEvents(body,{maxBytes=16*1024*1024}={}){
  if(!body)throw new ProviderError('invalid_stream','The server did not return a response stream.',{retryable:true});
  const decoder=new TextDecoder();
  let buffer='',total=0;
  for await(const chunk of body){
    total+=chunk.byteLength;
    if(total>maxBytes)throw new ProviderError('invalid_stream','The response stream was too large.');
    buffer+=decoder.decode(chunk,{stream:true});
    for(let m;(m=/\r?\n\r?\n/.exec(buffer));){
      const item=block(buffer.slice(0,m.index));
      buffer=buffer.slice(m.index+m[0].length);
      if(item)yield item;
    }
  }
  buffer+=decoder.decode();
  const last=buffer.trim()?block(buffer):null;
  if(last)yield last;
}
