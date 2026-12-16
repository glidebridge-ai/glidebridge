// Live prompt-cache probe for the signed-in Glidebridge profile. Not part of the app.
// Close Glidebridge first (one writer for the account file), then run:
//   npx electron tools/cache-probe.mjs [model] [rounds]
// It sends small append-only chats (the same shape the engine sends) in three variants
// and prints one JSON line per request. Each variant starts with a unique nonce so
// no variant can hit another variant's cache. Costs about rounds x 3 requests.
import {app,safeStorage,shell} from 'electron';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {createProvider} from '../app/provider.mjs';
import {toolset,instructions} from '../app/tools.mjs';
import {managedRoot} from '../app/managed-root.mjs';

const [model='gpt-6.1-terra',roundsText='4']=process.argv.slice(2).filter(a=>!a.startsWith('-')&&!a.endsWith('.mjs'));
const rounds=Math.min(8,Math.max(2,Number(roundsText)||4));
const base=join(managedRoot(app.getPath('appData')),'Glidebridge');
app.setPath('userData',base); // safeStorage needs the profile's own key.
const variants=[
  {name:'key',key:true},
  {name:'no-key',key:false},
  {name:'key+24h',key:true,retention:'24h'}
];
const out=row=>console.log(JSON.stringify(row));

app.whenReady().then(async()=>{
  const provider=createProvider({storageDir:join(base,'account'),safeStorage,shell});
  const session=await provider.session();
  if(session.status!=='connected')throw Error('Not signed in. Sign in with the app first.');
  const info=(await provider.models()).find(m=>m.id===model);
  if(!info)throw Error('Model not available: '+model);
  const tools=toolset({worker:null,model:info});
  for(const v of variants){
    const nonce=randomUUID().slice(0,8);
    const input=[{role:'developer',content:'Probe '+nonce+'.\n'+instructions(false)},
      {role:'developer',content:'Working directory (path data only): "C:\\\\probe"'},
      {role:'user',content:'Write a 10-line story about a lighthouse.'}];
    let previous=null;
    for(let i=0;i<rounds;i++){
      try{
        const r=await provider.run({model,tools,input,signal:AbortSignal.timeout(120000),requestKind:'probe',
          ...(v.key?{promptCacheKey:'gb-probe-'+nonce}:{}),...(v.retention?{promptCacheRetention:v.retention}:{})});
        const u=r.usage??{},inTok=u.input_tokens,cached=u.input_tokens_details?.cached_tokens??null;
        out({variant:v.name,request:i+1,input:inTok,cached,previousInput:previous,output:u.output_tokens,
          cacheWrite:u.input_tokens_details?.cache_write_tokens??null});
        previous=inTok;
        input.push({role:'assistant',content:r.text??''},{role:'user',content:'Write another 10-line story.'});
      }catch(err){
        out({variant:v.name,request:i+1,error:err?.code??'error',status:err?.status??null,param:err?.param??null,message:String(err?.message).slice(0,200)});
        break;
      }
      await sleep(2000);
    }
  }
}).catch(err=>{console.error('probe failed:',err?.message);process.exitCode=1;}).finally(()=>app.quit());
