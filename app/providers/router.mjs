import catalog from '../capabilities.json' with {type:'json'};
import {describe} from '../provider.mjs';
import {safeText} from '../history.mjs';
import {ProviderError,plainInput} from './common.mjs';
import {MODEL_NAME} from './formats.mjs';
import {CHAT_FORMATS,FORMATS,PRESETS,hasChat,hasStt,listedFormat,modelKind,sectionFor,viewFor} from './formats.mjs';
import {ROUTE as ANTHROPIC_ROUTE} from './anthropic.mjs';

const MAX_LIST=1000,MAX_CHECK=50;
// Opaque provider state (`_carry`) is read only by the Anthropic adapter; ChatGPT and the other adapters see plain items.
const withoutCarry=options=>options&&Array.isArray(options.input)?{...options,input:plainInput(options.input)}:options;

// The one provider object the engine sees: the ChatGPT provider plus the user's configured providers.
// ChatGPT model IDs stay bare; every other ID is `providerId/remoteId`. Routing is a table lookup, never string parsing.
// `stt` (app/stt.mjs createStt) checks and tests speech-to-text models; without it they are "no check".
export function createRouter({chatgpt,settings,fetch=globalThis.fetch,trace=null,live=null,stt=null,now=Date.now}){
  let table=new Map(),statuses=[];
  // Check results and runtime warnings live in memory only (a restart shows "not checked").
  const checks=new Map(),warns=new Map();
  const made=new Map();
  // One adapter per saved configuration and API format, so its warm-up window survives between calls. The adapter sees a view of the server with the base address and key header of that format.
  const adapterFor=(server,format)=>{
    const view=viewFor(server,format),key=JSON.stringify(view),slot=server.id+'|'+format,cached=made.get(slot);
    if(cached?.key===key)return cached.adapter;
    const adapter=FORMATS[format].create({config:view,getKey:()=>settings.getKey(server.id),fetch,now});
    made.set(slot,{key,adapter});return adapter;
  };
  // Drops the cached adapters of a removed server, or of a server whose address, key header or settings changed.
  const prune=()=>{
    for(const [slot,{key}] of made){
      const at=slot.lastIndexOf('|'),server=settings.get(slot.slice(0,at)),format=slot.slice(at+1);
      if(!server||JSON.stringify(viewFor(server,format))!==key)made.delete(slot);
    }
  };
  // Servers with no chat format (Google Gemini, Live only) never appear in the model list and do not count as another chat provider.
  const enabled=()=>settings.list().filter(p=>p.enabled&&PRESETS[p.preset]&&hasChat(PRESETS[p.preset]));
  // A server that can give a chat model: it lists all models, or one visible saved model is a chat model (not only speech-to-text, Live or tts).
  const chatServer=p=>(p.modelMode??'all')==='all'||Object.entries(p.models??{}).some(([k,e])=>!e.hidden&&modelKind(k,e.format??p.defaultFormat,e.kind)==='chat');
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
  // "All" lists the server (the default format's adapter) and applies the saved entries on top; "chosen" uses only the saved entries and makes no request.
  async function providerModels(config){
    // `nonChat`: this server cannot give a chat model (no chat format, or only chosen speech-to-text, Live or tts models), so the chat model picker leaves it out.
    const saved=Object.entries(config.models).filter(([,e])=>!e.hidden);
    const nonChat=!hasChat(PRESETS[config.preset])||(config.modelMode!=='all'&&saved.length>0&&saved.every(([k,e])=>modelKind(k,e.format??config.defaultFormat,e.kind)!=='chat'));
    const status={id:config.id,label:config.label,preset:config.preset,...(nonChat?{nonChat:true}:{})};
    if(config.auth==='key'&&!settings.hasKey(config.id))return {status:{...status,status:'no-key'},models:[]};
    try{
      const all=config.modelMode==='all',rows=[],seen=new Set();
      const take=(remoteId,meta)=>{
        seen.add(remoteId);
        const entry=config.models[remoteId]??{},format=entry.format??config.defaultFormat;
        // Only chat models: a speech-to-text or text-to-speech name on a chat format (formats.mjs modelKind) is not offered to the chat or the workers.
        if(!entry.hidden&&CHAT_FORMATS.has(format)&&modelKind(remoteId,format,entry.kind)==='chat')rows.push({remoteId,meta,format,entry});
      };
      if(all)for(const m of await adapterFor(config,config.defaultFormat).models())if(!seen.has(m.remoteId))take(m.remoteId,m);
      for(const [remoteId,entry] of Object.entries(config.models))if(!seen.has(remoteId)&&(!all||entry.added))take(remoteId,undefined);
      const models=[],entries=[];
      for(const {remoteId,meta,format,entry} of rows){
        const {label,hidden,format:_format,added,maxOutputParam,kind:_kind,...caps}=entry,spec=FORMATS[format];
        const model={...describe({slug:remoteId,displayName:label??meta?.label??remoteId,context:meta?.context},catalog[sectionFor(config.preset,format)],caps),
          id:config.id+'/'+remoteId,remoteId,provider:config.id,providerLabel:config.label,route:spec.route,format};
        models.push(model);entries.push({id:model.id,adapter:adapterFor(config,format),remoteId,route:spec.route,warm:all});
      }
      return {status:{...status,status:'ok',count:models.length,...(all?{}:{chosen:true})},models,entries};
    }catch(err){return {status:{...status,status:'error',error:failure(err)},models:[]};}
  }
  return {
    signIn:()=>chatgpt.signIn(),
    cancelSignIn:()=>chatgpt.cancelSignIn(),
    disconnect:()=>chatgpt.disconnect(),
    session:()=>chatgpt.session(),
    // True when other chat providers exist, so the engine does not stop at a signed-out ChatGPT. A speech-only server (for example a moved speech server) does not count.
    hasOthers:()=>enabled().some(chatServer),
    statuses:()=>statuses,
    async models(){
      prune();
      const [first,...rest]=await Promise.all([chatgptModels(),...enabled().map(providerModels)]);
      const next=new Map(),all=[];
      for(const m of first.models){next.set(m.id,{chatgpt:true});all.push(m);}
      for(const r of rest)for(const [i,m] of r.models.entries()){
        if(next.has(m.id)||all.length>=2000)continue;
        const {id:_id,...entry}=r.entries[i];
        next.set(m.id,entry);all.push(m);
      }
      table=next;statuses=[first.status,...rest.map(r=>r.status)];
      return all;
    },
    // Connection pre-warm only (see provider.mjs warm): ChatGPT and each configured server, errors ignored.
    async warm(now=Date.now()){
      // A server with chosen models makes no request by itself, so only servers that list their models are warmed.
      const list=[...new Set([...table.values()].filter(e=>e.warm).map(e=>e.adapter))];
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
      try{
        const result=await entry.adapter.run({...(entry.route===ANTHROPIC_ROUTE?options:withoutCarry(options)),model:entry.remoteId,webSearch:false,
          onTraceRequest:payload=>trace?.begin(payload,{sessionId:traceSessionId,requestKind,route:entry.route})});
        warns.delete(options.model);
        return result;
      }catch(err){
        // A 404 or a 400 in normal use marks the model; the next success or a good Check clears it.
        if(err?.code==='model_not_found'||err?.code==='invalid_request'&&err.status===400)warns.set(options.model,{code:err.code==='model_not_found'?'not-found':'rejected',at:now()});
        throw err;
      }
    },
    checkResults:()=>Object.fromEntries(checks),
    warnings:()=>Object.fromEntries([...warns].map(([k,v])=>[k,v.code])),
    // Check (E6): one tiny request per model, one after the other, at most 50 per press. No retry and no format switching.
    // The server is read again before every request: if it changed or was removed, or the press was cancelled or ran out of time, the check stops and the rest is "not checked".
    async check(id,remoteIds,{signal}={}){
      const config=settings.get(id);
      if(!config)throw Error('That provider does not exist.');
      if(config.auth==='key'&&!settings.hasKey(id))throw Error('Save a key for this server first.');
      // Text-to-speech has no check yet; a speech-to-text model is checked by app/stt.mjs with half a second of silence.
      const kindIn=(name,c)=>{const e=c.models[name]??{};return modelKind(name,e.format??c.defaultFormat,e.kind);};
      const unsupported=(name,c)=>{const kind=kindIn(name,c);return kind==='tts'||kind==='stt'&&!stt;};
      const wanted=Array.isArray(remoteIds)&&remoteIds.length?remoteIds:Object.entries(config.models).filter(([k,e])=>!e.hidden&&!unsupported(k,config)).map(([k])=>k);
      const names=[...new Set(wanted)];
      if(!names.every(n=>typeof n==='string'&&MODEL_NAME.test(n)))throw Error('A model name is not valid.');
      prune();
      const list=names.slice(0,MAX_CHECK),results=[],same=JSON.stringify(config);
      let stopped;
      const why=()=>signal?.reason?.name==='TimeoutError'?'deadline':'cancelled';
      for(const name of list){
        if(signal?.aborted){stopped=why();break;}
        const current=settings.get(id);
        if(!current||JSON.stringify(current)!==same||(config.auth==='key'&&!settings.hasKey(id))){stopped='changed';break;}
        const format=current.models[name]?.format??current.defaultFormat;
        let result;
        // A text-to-speech model has no check yet: no request is sent for it.
        if(unsupported(name,current))result={code:'unsupported'};
        else try{
          result=kindIn(name,current)==='stt'?await stt.check(id,name,{signal}):CHAT_FORMATS.has(format)?await adapterFor(current,format).check({model:name,signal}):live?await live.check(id,name,format,{signal}):{code:'error'};
        }catch(err){
          if(err?.code==='cancelled'||signal?.aborted){stopped=why();break;}
          result={code:err?.code==='auth'?'auth':'error'};
        }
        const key=id+'/'+name;
        checks.set(key,{code:result.code,...(result.status?{status:result.status}:{}),at:now()});
        if(result.code==='works')warns.delete(key);
        results.push({remoteId:name,code:result.code,...(result.status?{status:result.status}:{})});
      }
      return {results,count:results.length,works:results.filter(r=>r.code==='works').length,failed:results.filter(r=>!['works','unsupported','no-format'].includes(r.code)).length,truncated:names.length>MAX_CHECK,
        notChecked:list.length-results.length,...(stopped?{stopped}:{})};
    },
    // For tests: the cached adapter slots (`serverId|format`).
    cachedAdapters:()=>[...made.keys()],
    // "Test" in the settings: list the models of one saved provider. Throws our own error text.
    async test(id){
      const config=settings.get(id);
      if(!config)throw Error('That provider does not exist.');
      // A Live-only key is checked through the Live factory: a model list call, no audio.
      const preset=PRESETS[config.preset];
      // A speech-to-text-only key (Deepgram) is checked with half a second of silence to its first model.
      if(!hasChat(preset)&&hasStt(preset)){
        if(!stt)throw Error('Speech-to-text is not available.');
        await stt.test(id);
        return {count:Object.keys(config.models).filter(n=>!config.models[n].hidden).length,sttOnly:true};
      }
      if(!hasChat(preset)){
        if(!live)throw Error('Live voice is not available.');
        await live.test(id);
        return {count:0,liveOnly:true};
      }
      const format=CHAT_FORMATS.has(config.defaultFormat)?config.defaultFormat:preset.formats.find(f=>CHAT_FORMATS.has(f));
      const listed=await adapterFor(config,format).models();
      return {count:listed.length};
    },
    // The checklist (E5): what the server says it has, up to 1000 entries, with the chat hints it gives. Nothing is saved and the picker is not changed.
    async list(id){
      const config=settings.get(id);
      if(!config)throw Error('That provider does not exist.');
      const preset=PRESETS[config.preset];
      if(!hasChat(preset))throw Error(hasStt(preset)?'This server has no model list. Type the model name, for example '+(preset.sttModel??'nova-3')+'.':'This server is used for Live voice only. It has no model list.');
      const format=CHAT_FORMATS.has(config.defaultFormat)?config.defaultFormat:preset.formats.find(f=>CHAT_FORMATS.has(f));
      const listed=await adapterFor(config,format).models(undefined,{all:true,limit:MAX_LIST+1});
      // `kind`: the type badge of the checklist row (a saved entry's format and Type count; a Live hint is live).
      // `format`: the saved format, or the Live format the name fits (formats.mjs listedFormat); a ticked row is saved with it.
      const items=listed.slice(0,MAX_LIST).map(({remoteId,label,chat,deprecated,live,context})=>{
        const saved=config.models[remoteId],fmt=saved?saved.format:listedFormat(remoteId,preset);
        return {remoteId,label,chat:typeof chat==='boolean'?chat:null,kind:live?'live':modelKind(remoteId,fmt??format,saved?.kind),
          ...(fmt?{format:fmt}:{}),...(deprecated?{deprecated:true}:{}),...(live?{live:true}:{}),...(context?{context}:{})};
      });
      return {items,truncated:listed.length>MAX_LIST,source:'models'};
    }
  };
}
