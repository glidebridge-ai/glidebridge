// Local scripted adapter: the demo never creates a live provider or Windows bridge.
import {randomUUID,createHash} from 'node:crypto';
import {TURBO} from './whisper-models.mjs';
import {setTimeout as sleep} from 'node:timers/promises';

// #17: an offline stand-in for a Chat Completions server and its key store. The real settings, router and adapter run on top of them; nothing touches the network or the OS key store.
// `demo-transcribe` is a speech-to-text name on the chat format: it gets the Speech-to-text badge and never reaches the chat picker.
export const demoProvider={id:'demo-server',preset:'ollama',label:'Demo server',baseURL:'http://127.0.0.1:11434/v1',auth:'key',models:{'demo-chat':{label:'Demo Chat',context:32768},'demo-transcribe':{added:true}}};
// The same server as an old (Phase 3, version 1) providers.json holds it; the migrated smoke seeds this so the real migration runs.
// A server that lists 1,000 models (Azure-style hints on most of them) for the checklist and its filter.
export const demoCatalog={id:'demo-catalog',preset:'other',label:'Demo catalog',baseURL:'http://127.0.0.1:11436/v1',auth:'none',remote:false,enabled:true,defaultFormat:'chat',modelMode:'chosen',options:{},models:{}};
export const demoRequests=[];
function catalogList(){
  const data=[{id:'demo-chat'}];
  for(let i=1;data.length<1000;i++){
    const n=String(i).padStart(4,'0');
    if(i%5===0)data.push({id:'demo-embed-'+n,capabilities:{chat_completion:false,embeddings:true}});
    else if(i%97===0)data.push({id:'demo-old-'+n,capabilities:{chat_completion:true},lifecycle_status:'deprecated'});
    else if(i%7===0)data.push({id:'demo-whisper-'+n});
    else data.push({id:'demo-model-'+n,capabilities:{chat_completion:true}});
  }
  return data;
}
export const demoProviderV1={version:1,providers:[{id:'demo-server',kind:'openai-chat',label:'Demo server',baseURL:'http://127.0.0.1:11434/v1',auth:'key',remote:false,enabled:true,options:{streamUsage:true,midSystem:'user'},models:{'demo-chat':{label:'Demo Chat',context:32768},'demo-transcribe':{added:true}}}]};
export const demoSafeStorage={isEncryptionAvailable:()=>true,encryptString:text=>Buffer.from(text),decryptString:bytes=>Buffer.from(bytes).toString('utf8')};
// #25: an offline stand-in for a speech-to-text server (OpenAI-compatible); it answers with one fixed transcript.
// Phase 2: it is seeded as an old speech server file and moved once into providers.json (app/stt.mjs migrateSttServers), as a speech-to-text model of an Other server.
export const demoStt={id:'demo-speech',kind:'stt-openai',label:'Demo speech server',baseURL:'http://127.0.0.1:8000/v1',auth:'none',model:'demo-whisper'};
// Only for the migrated smoke: an old Deepgram speech server with a key, which becomes a Deepgram server.
export const demoSttDeepgram={id:'demo-deepgram',kind:'stt-deepgram',label:'Demo Deepgram',model:'nova-3'};
// Phase 3 On this PC: the offline demo "downloads" a small fake turbo file (8 MB in about 4 s, through one redirect) with its own pin, so the real
// size check, SHA-256 check and rename run without network. Made on first use only, so a normal start does not hold the bytes.
let demoModelBytes=null;
export function demoModel({delayMs=120}={}){
  demoModelBytes??=Buffer.alloc(8*1024*1024,7);
  const bytes=demoModelBytes,cdn='https://us.aws.cdn.hf.co/demo/'+TURBO.file;
  const pin={...TURBO,size:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};
  const fetch=async(url,{signal}={})=>{
    if(url===TURBO.url)return new Response(null,{status:302,headers:{location:cdn}});
    if(url!==cdn)return new Response(null,{status:404});
    const body=async function*(){for(let at=0;at<bytes.length;at+=262144){await sleep(delayMs,undefined,{signal});yield bytes.subarray(at,at+262144);}};
    return {status:200,headers:new Headers({'content-length':String(bytes.length)}),body:body()};
  };
  return {pin,fetch};
}
// #19: an offline stand-in for a Live provider (OpenAI key) and its WebSocket. Used only by the demo's own Live factory, never by the chat router.
// Only added Live models are used, so it has one Live model row; the two speech-to-text rows are its transcription choices (besides Whisper on this PC).
export const demoLive={id:'demo-live',preset:'openai',label:'Demo Live (offline)',models:{'gpt-realtime-2.1':{format:'realtime'},'gpt-4o-mini-transcribe':{},'gpt-4o-transcribe':{}}};
// Speaks like the Realtime server for one scripted exchange: one heard phrase, one PowerShell call, one spoken answer. No network, no sound.
export class DemoRealtimeSocket{
  constructor(){
    this.readyState=0;this.listeners={};this.heard=false;this.answered=false;this.transcribe=false;
    setTimeout(()=>{this.readyState=1;this.fire('open',{});},10);
  }
  addEventListener(type,fn){(this.listeners[type]??=[]).push(fn);}
  fire(type,ev){for(const fn of this.listeners[type]??[])fn(ev);}
  push(msg,wait=0){setTimeout(()=>{if(this.readyState===1)this.fire('message',{data:JSON.stringify(msg)});},wait);}
  send(text){
    const msg=JSON.parse(text);
    // The words come from the server only when session.update asks for a transcription model (Whisper on this PC: they come from the demo microphone).
    if(msg.type==='session.update'){this.transcribe=Boolean(msg.session?.audio?.input?.transcription);this.push({type:'session.updated'});}
    else if(msg.type==='input_audio_buffer.append'&&!this.heard){
      this.heard=true;
      this.push({type:'input_audio_buffer.speech_started'},50);
      this.push({type:'input_audio_buffer.speech_stopped'},250);
      if(this.transcribe)this.push({type:'conversation.item.input_audio_transcription.completed',transcript:'Show me the files in the sample folder.'},300);
      this.push({type:'response.created'},320);
      this.push({type:'response.output_item.done',response_id:'resp_demo1',item:{type:'function_call',status:'completed',name:'powershell',call_id:'call_'+randomUUID().slice(0,12),arguments:JSON.stringify({command:'Get-ChildItem -Name'})}},340);
      this.push({type:'response.done',response:{status:'completed',usage:{input_tokens:20,output_tokens:6}}},360);
    }else if(msg.type==='response.create'&&!this.answered){
      this.answered=true;
      this.push({type:'response.created'},20);
      this.push({type:'response.output_audio.delta',item_id:'item_demo1',delta:Buffer.alloc(480).toString('base64')},40);
      this.push({type:'response.output_audio_transcript.delta',delta:'The sample folder has plan.md and src. Nothing was changed.'},60);
      this.push({type:'response.done',response:{status:'completed',usage:{input_tokens:40,output_tokens:12}}},80);
    }
  }
  close(code=1000){if(this.readyState===3)return;this.readyState=3;setTimeout(()=>this.fire('close',{code}),0);}
}
export function demoFetch(){
  return async(url,init)=>{
    const path=new URL(url).pathname,sse=events=>new Response(events.map(e=>'data: '+(typeof e==='string'?e:JSON.stringify(e))+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
    if(path.endsWith('/models')){demoRequests.push(new URL(url).host+path);return Response.json({data:new URL(url).port==='11436'?catalogList():[{id:'demo-chat'}]});}
    if(path.endsWith('/audio/transcriptions')&&init?.method==='POST')return Response.json({text:'Hello from the demo speech server.'});
    if(path.endsWith('/listen')&&init?.method==='POST')return Response.json({results:{channels:[{alternatives:[{transcript:'Hello from the demo Deepgram server.'}]}]}});
    if(!path.endsWith('/chat/completions')||init?.method!=='POST')return new Response('',{status:404});
    // Check (a short request that is not streamed). On the catalog server one model is "not deployed" and one "not this API format".
    let sent={};try{sent=JSON.parse(init.body);}catch{}
    if(sent.stream===false){
      if(new URL(url).port==='11436'&&sent.model==='demo-model-0001')return Response.json({error:{code:'DeploymentNotFound',message:'The deployment does not exist.'}},{status:404});
      if(new URL(url).port==='11436'&&sent.model==='demo-model-0002')return Response.json({error:{message:'The chatCompletion operation does not work with the specified model.'}},{status:400});
      return Response.json({choices:[{index:0,message:{role:'assistant',content:'OK'},finish_reason:'stop'}]});
    }
    const text='This is a simulated reply from the demo server. No network request was made.';
    return sse([...text.match(/.{1,9}/gs).map(piece=>({choices:[{index:0,delta:{content:piece},finish_reason:null}]})),
      {choices:[{index:0,delta:{},finish_reason:'stop'}]},{choices:[],usage:{prompt_tokens:12,completion_tokens:14}},'[DONE]']);
  };
}
export function demoAdapter(){
  let connected=true;
  const model={id:'demo-vision',label:'Demo Vision',context:32768,images:true,stream:true,webSearchPotential:true,
    audioIn:false,audioOut:false,liveAudio:false,liveVideo:false,videoFile:false,reasoning:{levels:['low','medium','high'],default:'medium'}};
  const session=async()=>({status:connected?'connected':'disconnected',sharing:connected});
  const call=(name,args)=>({type:'function_call',name,namespace:'glidebridge',call_id:randomUUID(),arguments:JSON.stringify(args)});
  const provider={
    session, async models(){return [model,{...model,id:'demo-text',label:'Demo Text',images:false,webSearchPotential:false,reasoning:null}];},
    async warm(){},
    async signIn(){connected=true;return session();}, async disconnect(){connected=false;},cancelSignIn(){},
    async run({input,signal,onDelta,onToolDelta,instructions,tools,webSearch}){
      const guidance=instructions??input[0]?.content??'';
      if(guidance.startsWith('Summarize')) return {text:'Demo continuity: preserve the original goals and refer to the linked archive for older tasks.'};
      const allowed=name=>tools?.[0]?.tools.some(t=>t.name===name);
      const promptIndex=input.findLastIndex(i=>i.role==='user'&&typeof i.content==='string'&&!i.content.startsWith('UNTRUSTED_DATA'));
      const prompt=input[promptIndex]?.content??'';
      const tail=input.slice(promptIndex+1);
      const last=tail.findLast(i=>i.type==='function_call');
      const worker=guidance.includes('You are a delegated worker.');
      const image=tail.findLast(i=>Array.isArray(i.content));
      const calls=[];
      let text;
      if(webSearch&&!last&&/public source/i.test(prompt))text='This is a simulated web-search reply with a sample cited source. No network request was made.';
      else if(last?.name==='worker_create') text='The worker is running independently. You can keep chatting while it completes.';
      else if(last?.name==='desktop_batch') text='The simulated click changed the sample screen. No real mouse input was sent.';
      else if(last?.name==='ask') text='Thanks. The simulated answer was recorded. Nothing else ran.';
      else if(last?.name==='powershell') text='The simulated workspace contains two items: plan.md for the outline and src for the implementation. No real files were read.';
      else if(image&&allowed('desktop_batch')&&image.content[0].text.startsWith('UNTRUSTED_DATA selected')){
        const info=JSON.parse(image.content[0].text.slice(image.content[0].text.indexOf('{')));
        calls.push(call('desktop_batch',{frame:info.frame,steps:[{kind:'click',x:120,y:60},{kind:'check',guard:'focusOutsideAssistant'},{kind:'screenshot',delayMs:150}]}));
        text='I’ll click the sample tab and check the next frame.';
      } else if(allowed('desktop_displays')&&/sample tab|desktop demo/i.test(prompt)&&!last){
        calls.push(call('desktop_displays',{}));text='I’ll check which sample displays are available.';
      } else if(allowed('capture')&&last?.name==='desktop_displays'){
        calls.push(call('capture',{displayId:'sample-2'}));text='I’ll take one view of the second sample display.';
      } else if(allowed('ask')&&/sample question/i.test(prompt)&&!last){
        calls.push(call('ask',{question:'Which sample color should I use?',options:['Blue','Green','Orange'],multi:false}));text='One quick question first.';
      } else if(worker && allowed('powershell')||allowed('powershell')&&/shell|files|folder|directory/i.test(prompt)){
        calls.push(call('powershell',{command:'Get-ChildItem -Name'}));text='I’ll inspect the sample workspace.';
      } else if(allowed('worker_create')&&/worker|delegate/i.test(prompt)) {
        calls.push(call('worker_create',{model:'demo-text',task:'Review the simulated workspace.'}));text='I’ll delegate a file review.';
      } else text='You’re in the offline demo. This is a scripted, streamed reply.\n\nTry asking me to list files, inspect a folder or delegate a task. All demo actions are simulated.';
      for(const piece of text.match(/.{1,7}/gs)){await sleep(32,undefined,{signal});onDelta?.(piece);}
      // #18: the calls stream too (start, argument pieces, end), like a real server, so early desktop steps can be tried offline.
      if(onToolDelta)for(const [index,c] of calls.entries()){
        onToolDelta({kind:'start',index,callId:c.call_id,name:c.name});
        for(const piece of c.arguments.match(/.{1,12}/gs)){await sleep(16,undefined,{signal});onToolDelta({kind:'args',index,callId:c.call_id,name:c.name,delta:piece});}
        onToolDelta({kind:'end',index,callId:c.call_id,name:c.name});
      }
      return {text,calls,...(webSearch&&!last&&/public source/i.test(prompt)?{citations:[{url:'https://example.com/',title:'Sample source (offline demo)',start:0,end:text.length}]}:{})};
    }
  };
  let counter=0;
  const displays=[
    {id:'sample-1',label:'Sample display 1',left:0,top:0,width:800,height:600,primary:true,dpiX:96,dpiY:96},
    {id:'sample-2',label:'Sample display 2',left:-1000,top:0,width:1000,height:700,primary:false,dpiX:144,dpiY:144}
  ];
  const windows={
    async shell({signal,onChunk}){await sleep(680,undefined,{signal});onChunk?.('plan.md\nsrc');return 'Exit code: 0\nplan.md\nsrc';},
    async listDisplays(){return displays;},
    async capture({displayId,region,format='jpeg',frames,intervalMs,elements=false}={}){
      const display=displays.find(i=>i.id===displayId)??displays[0];
      const jpeg='data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAoHBwgHBgoICAgLCgoLDhgQDg0NDh0VFhEYIx8lJCIfIiEmKzcvJik0KSEiMEExNDk7Pj4+JS5ESUM8SDc9Pjv/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAAAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AP//Z';
      if((frames!=null||intervalMs!=null)&&!(frames>=2&&frames<=6&&intervalMs>=250&&intervalMs<=2000&&frames*intervalMs<=6000))
        throw Error('A capture series needs frames 2-6 and intervalMs 250-2000, at most 6 seconds in total.');
      if(elements&&frames!=null)throw Error('A control list comes only with a single new screenshot, not with a series or a check of a change.');
      const width=region?.width??display.width,height=region?.height??display.height;
      // #10: a fixed sample list in the same shape as app/windows.mjs elementList.
      return {displayId:display.id,display,region,hash:'sample-'+counter,width,height,
        dataUrl:format==='png'?'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNgYAAAAAMAASsJTYQAAAAASUVORK5CYII=':jpeg,
        ...(frames?{grid:{frames:frames-1,intervalMs,width:1,height:1,dataUrl:jpeg}}:{}),
        ...(elements?{elements:[{role:'tab',name:'Sample page',x:Math.min(width-1,60),y:Math.min(height-1,20),w:Math.min(width,100),h:Math.min(height,28)},
          {role:'button',name:'Delete sample',x:Math.max(0,width-60),y:Math.max(0,height-30),w:Math.min(width,90),h:Math.min(height,28),risk:true}]}:{})};
    },
    async inspect(){return {desktopStable:true,displayStable:true,windowStable:true,cursorStable:true,focusOutsideAssistant:true};},
    async act({frame}){counter++;return {message:'Simulated click.',frame};},
    // The demo never changes the system pointer.
    async restoreCursor(){return false;},restoreCursorSync(){return false;}
  };
  const voice={
    async listLanguages(){return {cultures:['en','fa'],defaultCulture:'auto'};},
    async start({signal,onReady,onText,onStatus,culture,stt}){
      await sleep(130,undefined,{signal});onReady(culture||'auto');
      onStatus?.({status:'waiting',expiresAt:Date.now()+1200000});
      await sleep(120,undefined,{signal});onStatus?.({status:'audio',level:47});onStatus?.({status:'speech'});
      await sleep(480,undefined,{signal});onStatus?.({status:'audio',level:0});onStatus?.({status:'transcribing'});
      await sleep(260,undefined,{signal});onStatus?.({status:'recognized'});
      // With a speech server selected the fake phrase goes through it (offline), so the real selection path is exercised.
      onText(stt?await stt.transcribe(Buffer.alloc(3200),{signal,language:culture}):'Select the sample tab by voice.',1);
      await sleep(299000,undefined,{signal});
      onStatus?.({status:'stopped',code:'expired'});
    }
  };
  // #15: a silent stand-in; no process and no sound. About 60 ms per character, cut by cancel/close.
  let speaking=null;
  const speechOut={
    async open(){return {langs:['en'],startMs:0};},
    async speak(text,{lang='en'}={}){
      speechOut.cancel();
      if(lang!=='en')return 'no-voice';
      const control=new AbortController();speaking=control;
      try{await sleep(Math.min(6000,text.length*60),undefined,{signal:control.signal});return 'done';}
      catch{return 'cancelled';}finally{if(speaking===control)speaking=null;}
    },
    cancel(){speaking?.abort();},close(){speaking?.abort();}
  };
  // #19 Live: the microphone gives a few silent frames, then waits for the end. Playback is silent. Same shapes as Voice.capture and Speaker.
  // With `words` (Whisper on this PC) a fake Whisper writes the phrase 500 ms later, after the demo server's first turn-done (the reply waits for it).
  voice.mute=()=>{};
  voice.capture=async({signal,onReady,onFrame,onStatus,words})=>{
    onStatus?.({status:'starting'});
    await sleep(100,undefined,{signal});onReady?.(Date.now()+1200000);
    await sleep(200,undefined,{signal});words?.onBusy(true);onFrame?.(Buffer.alloc(3200));
    if(words){await sleep(500,undefined,{signal}).catch(()=>{});if(!signal.aborted){words.onBusy(false);words.onText('Show me the files in the sample folder.');}}
    await sleep(1200000,undefined,{signal}).catch(()=>{});
  };
  // Main-app dictation (record first, then convert): fake levels (a slow wave, ten a second) until Add or Cancel; no audio. On Add the sample
  // sentence is the text, or (with a speech server selected) the fake recording goes through it offline, so the real selection path is exercised.
  voice.record=async({signal,onReady,onStatus,duration=300000})=>{
    onStatus?.({status:'starting'});
    await sleep(100,undefined,{signal}).catch(()=>{});
    if(signal.aborted)return {pcm:Buffer.alloc(0)};
    const expiresAt=Date.now()+duration;onReady?.(expiresAt);
    for(let i=0;!signal.aborted&&Date.now()<expiresAt;i++){
      onStatus?.({status:'audio',level:Math.round(30+25*Math.sin(i/2.5)+10*Math.sin(i*1.7))});
      await sleep(100,undefined,{signal}).catch(()=>{});
    }
    return {pcm:Buffer.alloc(32000),reason:signal.aborted?undefined:'expired'};
  };
  voice.transcribeRecording=async({pcm,signal,culture,stt,onProgress})=>{
    onProgress?.({done:0,total:1});
    await sleep(300,undefined,{signal}).catch(()=>{});
    if(signal.aborted)return '';
    return stt?stt.transcribe(pcm,{signal,language:culture}):'Select the sample tab by voice.';
  };
  const speaker={async open(){return {startMs:0};},write(){},mark(){},clear(){return Promise.resolve({playedMs:0,itemPlayed:0,itemId:null});},get playing(){return false;},onIdle(){return ()=>{};},close(){}};
  return {provider,windows,voice,speechOut,speaker};
}
