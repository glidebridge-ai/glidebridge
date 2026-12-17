import catalog from '../capabilities.json' with {type:'json'};
import {describe} from '../provider.mjs';
import {safeText} from '../history.mjs';
import {ProviderError,plainInput} from './common.mjs';
import {createChatCompletions,ROUTE as CHAT_ROUTE} from './chat-completions.mjs';
import {createResponses,ROUTE as RESPONSES_ROUTE} from './openai-responses.mjs';
import {createAnthropic,ROUTE as ANTHROPIC_ROUTE} from './anthropic.mjs';

// Per kind: the adapter, its route id (diag and trace allowlists) and its capabilities.json section.
const KINDS={
  'openai-chat':{create:createChatCompletions,route:CHAT_ROUTE,section:'openai-chat'},
  'openai-responses':{create:createResponses,route:RESPONSES_ROUTE,section:'openai-api'},
  anthropic:{create:createAnthropic,route:ANTHROPIC_ROUTE,section:'anthropic'}
};
// Opaque provider state (`_carry`) is read only by the Anthropic adapter; ChatGPT and the other adapters see plain items.
const withoutCarry=options=>options&&Array.isArray(options.input)?{...options,input:plainInput(options.input)}:options;

// The one provider object the engine sees: the ChatGPT provider plus the user's configured providers.
// ChatGPT model IDs stay bare; every other ID is `providerId/remoteId`. Routing is a table lookup, never string parsing.
export function createRouter({chatgpt,settings,fetch=globalThis.fetch,trace=null,live=null}){
  let table=new Map(),statuses=[];
  const made=new Map();
  // One adapter per saved configuration, so its warm-up window survives between calls.
  const adapterFor=config=>{
    const key=JSON.stringify(config),cached=made.get(config.id);
    if(cached?.key===key)return cached.adapter;
    const adapter=KINDS[config.kind].create({config,getKey:()=>settings.getKey(config.id),fetch});
    made.set(config.id,{key,adapter});return adapter;
  };
  // Kinds with no chat adapter (Google Gemini, Live only) never appear in the model list and do not count as another chat provider.
  const enabled=()=>settings.list().filter(p=>p.enabled&&KINDS[p.kind]);
  const failure=err=>safeText(err?.message||'The provider is not available.').slice(0,200);
  async function chatgptModels(){
    const status={id:'chatgpt',label:'ChatGPT',kind:'chatgpt'};
    try{
      const session=await chatgpt.session();
      if(session.status!=='connected'||!session.sharing)return {status:{...status,status:'signed-out'},models:[]};
      const models=await chatgpt.models();
      return {status:{...status,status:'ok',count:models.length},models};
    }catch(err){return {status:{...status,status:'error',error:failure(err)},models:[]};}
  }
  async function providerModels(config){
    const status={id:config.id,label:config.label,kind:config.kind};
    if(config.auth==='key'&&!settings.hasKey(config.id))return {status:{...status,status:'no-key'},models:[]};
    try{
      const adapter=adapterFor(config),listed=await adapter.models();
      const kind=KINDS[config.kind];
      const models=listed.filter(m=>!config.models[m.remoteId]?.hidden).map(m=>{
        const override=config.models[m.remoteId]??{};
        const {label,hidden,...caps}=override;
        return {...describe({slug:m.remoteId,displayName:label??m.label,context:m.context},catalog[kind.section],caps),
          id:config.id+'/'+m.remoteId,remoteId:m.remoteId,provider:config.id,providerLabel:config.label,route:kind.route};
      });
      return {status:{...status,status:'ok',count:models.length},models,adapter};
    }catch(err){return {status:{...status,status:'error',error:failure(err)},models:[]};}
  }
  return {
    signIn:()=>chatgpt.signIn(),
    cancelSignIn:()=>chatgpt.cancelSignIn(),
    disconnect:()=>chatgpt.disconnect(),
    session:()=>chatgpt.session(),
    // True when other providers exist, so the engine does not stop at a signed-out ChatGPT.
    hasOthers:()=>enabled().length>0,
    statuses:()=>statuses,
    async models(){
      const [first,...rest]=await Promise.all([chatgptModels(),...enabled().map(providerModels)]);
      const next=new Map(),all=[];
      for(const m of first.models){next.set(m.id,{chatgpt:true});all.push(m);}
      for(const r of rest)for(const m of r.models){
        if(next.has(m.id))continue;
        next.set(m.id,{adapter:r.adapter,remoteId:m.remoteId,route:m.route});all.push(m);
      }
      table=next;statuses=[first.status,...rest.map(r=>r.status)];
      return all;
    },
    // Connection pre-warm only (see provider.mjs warm): ChatGPT and each configured server, errors ignored.
    async warm(now=Date.now()){
      const list=[...new Set([...table.values()].map(e=>e.adapter).filter(Boolean))];
      return (await Promise.all([chatgpt.warm?.(now),...list.map(a=>a.warm(now))])).some(Boolean);
    },
    async run(options){
      const entry=table.get(options.model);
      if(!entry){
        // A model the last listing did not contain: only a bare ID can still be a ChatGPT model.
        if(String(options.model).includes('/'))throw new ProviderError('model_not_found','That model is not available. Refresh the connection and choose another.');
        const result=await chatgpt.run(withoutCarry(options));return {...result,route:result.route??'siwc-http-v1'};
      }
      if(entry.chatgpt){const result=await chatgpt.run(withoutCarry(options));return {...result,route:result.route??'siwc-http-v1'};}
      const {requestKind,traceSessionId}=options;
      return entry.adapter.run({...(entry.route===ANTHROPIC_ROUTE?options:withoutCarry(options)),model:entry.remoteId,webSearch:false,
        onTraceRequest:payload=>trace?.begin(payload,{sessionId:traceSessionId,requestKind,route:entry.route})});
    },
    // "Test" in the settings: list the models of one saved provider. Throws our own error text.
    async test(id){
      const config=settings.get(id);
      if(!config)throw Error('That provider does not exist.');
      // A Live-only key is checked through the Live factory: a model list call, no audio.
      if(!KINDS[config.kind]){
        if(!live)throw Error('Live voice is not available.');
        await live.test(id);
        return {count:0,liveOnly:true};
      }
      const listed=await adapterFor(config).models();
      return {count:listed.length};
    }
  };
}
