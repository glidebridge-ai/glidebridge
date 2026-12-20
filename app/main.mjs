import {app,BrowserWindow,clipboard,globalShortcut,dialog,ipcMain,safeStorage,screen,shell,nativeImage} from 'electron';
import {dirname,join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,lstatSync,rmSync} from 'node:fs';
import {tmpdir,homedir,release,hostname} from 'node:os';
import {createServer} from 'node:http';
import {discoverSkills,loadSkills} from './skills.mjs';
import {Assistant} from './engine.mjs';
import {widgetReplyChars} from './tools.mjs';
import {safeText,atomic} from './history.mjs';
import {Attachments} from './attachments.mjs';
import {Diagnostics} from './diag.mjs';
import {SessionStore} from './sessions.mjs';
import {UsageLedger} from './usage.mjs';
import {RequestTrace} from './trace.mjs';
import {Voice} from './voice.mjs';
import {SpeechOut} from './speech-out.mjs';
import {Windows} from './windows.mjs';
import {DesktopHost} from './desktop-host.mjs';
import {MediaStore} from './media.mjs';
import {createProvider} from './provider.mjs';
import {ProviderSettings} from './providers/settings.mjs';
import {createStt,migrateSttServers,validateStt,MIGRATION_MARKER,WHISPER_ID} from './stt.mjs';
import {createLive} from './live.mjs';
import {Speaker} from './speaker.mjs';
import {createRouter} from './providers/router.mjs';
import {kindsOf,parseModelURL} from './providers/formats.mjs';
import {demoAdapter,demoFetch,demoCatalog,demoProvider,demoProviderV1,demoSafeStorage,demoStt,demoSttDeepgram,demoLive,DemoRealtimeSocket,demoModel} from './demo.mjs';
import {ModelStore,TURBO_ID} from './whisper-models.mjs';
import {DeviceCheck} from './device-check.mjs';
import {checkDesktop} from './device-desktop.mjs';
import {managedRoot} from './managed-root.mjs';
import {DiagramRenderer} from './diagram.mjs';
import {ScreenGlow,glowMode,overlaySupported} from './overlay.mjs';
import {DesktopLock} from './desktop-lock.mjs';
import {SessionHub} from './mcp-sessions.mjs';
import {mcpTools,ownError} from './mcp-tools.mjs';
import {McpHttp,McpKey,readMcpSettings,changeMcpSettings} from './mcp-server.mjs';

const root=dirname(dirname(fileURLToPath(import.meta.url)));
const nativeDir=join(app.isPackaged?process.resourcesPath:root,'native');
const page=join(root,'ui','index.html'),widgetPage=join(root,'ui','widget.html'),diagramPage=join(root,'ui','diagram.html'),overlayPage=join(root,'ui','overlay.html');
const demo=process.argv.includes('--demo');
const smoke=demo&&!app.isPackaged&&process.argv.includes('--smoke');
const migratedSmoke=smoke&&process.argv.includes('--migrated');
const appData=app.getPath('appData');
const base=smoke?mkdtempSync(join(managedRoot(tmpdir()),'gb-smoke-')):
  join(process.platform==='win32'?managedRoot(appData):appData,demo?'Glidebridge Demo':'Glidebridge');
mkdirSync(base,{recursive:true});
// Never resolve the application/profile leaf itself through a link.
if(!lstatSync(base).isDirectory())throw Error('The Glidebridge profile is not a local directory.');
if(migratedSmoke){
  writeFileSync(join(base,'preferences.json'),JSON.stringify({enabled:false,desktopPermission:false,powershellEnabled:false,sttProvider:demoSttDeepgram.id}));
  // An old (version 1) model server file, so the migrated smoke runs the real migration.
  writeFileSync(join(base,'providers.json'),JSON.stringify(demoProviderV1));
  // Old (#25) speech servers, so the migrated smoke also runs the one-time speech server move: the demo server and a Deepgram server with a key, which is selected.
  writeFileSync(join(base,'stt-providers.json'),JSON.stringify({version:1,providers:[demoStt,demoSttDeepgram]}));
  writeFileSync(join(base,'stt-keys.json'),JSON.stringify({version:1,keys:{[demoSttDeepgram.id]:Buffer.from(demoSafeStorage.encryptString('demo-deepgram-key-0000')).toString('base64')}}));
}
app.setPath('userData',base);
app.setAppUserModelId('app.glidebridge.desktop');
let diagnostics,trace;
let windowRef,widgetRef,widgetStarting=false,widgetGeneration=0,assistant,normalBounds,quitting=false,store=null,adapters=null,sessionChange=false,sessionFatal=false;
let providerBusy=false,checkControl=null,deviceCheck=null,deviceViewer=false,diagrams=null,providerSettings=null,router=null,sttRouter=null,liveFactory=null,whisperModels=null;
// One resident desktop helper for all chats (live mode only); each chat's Windows keeps its own frames.
let desktopHost=null;
// Blue screen border (app/overlay.mjs). Its window handles go with every desktop request, so the native guards look through it.
let glow=null;
const glowHandles=()=>glow?.handles()??[];
// The window chat, or an MCP background chat while it acts on the desktop (the shared lock lets one chat act at a time).
function updateGlow(){
  if(!glow||quitting||!assistant)return;
  const a=hub?.assistants().find(b=>b.state.acting)??assistant;
  glow.set(glowMode(a.state,!!a.main),assistant.state.screenGlow!==false);
}
// One mouse: every chat's Windows adapter shares this lock for desktop batches and captures (not PowerShell).
const desktopLock=new DesktopLock();
// MCP server: the hub of MCP sessions (app/mcp-sessions.mjs), the HTTP server (null while off), mcp.json and the key (account/mcp-key.json).
let hub=null,mcpServer=null,mcp=null,mcpKey=null,mcpError='',mcpChain=Promise.resolve(),mcpWindows=null,demoKeys=null;
const deviceAllowedWhileChecking=new Set(['state','readDeviceCheck','stopDeviceCheck','stop']);
// Check (E6): the whole press ends after this time; models not reached are "not checked".
const CHECK_DEADLINE_MS=120000;
const defaultHotkey='Ctrl+Alt+Backspace';
const hotkeyChoices=new Set([defaultHotkey,'Ctrl+Shift+Backspace','Ctrl+Alt+Space','F9']);
const shortcutPath=join(base,'shortcut.json');
// Exists while the agent pointer may be set; a leftover file means the app ended before restore.
const cursorMarker=join(base,'agent-cursor.json');
let hotkey={requested:defaultHotkey,effective:null,registered:false};
// Hands-free widget: only messages from this hands-free run are shown, so an
// earlier reply never appears as the answer to a new phrase.
let widgetSince='';
const widgetWidth=560,widgetHeight=82,widgetTalkHeight=214,widgetAskHeight=132;
let skillsRoot=null,skillList=[],selectedSkills=new Map();
const skillConfig=()=>({cwd:assistant.state.workspace,home:demo?base:homedir(),configured:skillsRoot});
function publishSkills(){
  assistant.state.skillsFolder=skillsRoot;
  assistant.state.skills=skillList.map(({id,name,description,scope})=>({id,name,description,scope}));
  assistant.state.skillChips=[...selectedSkills.values()].map(({id,name})=>({id,name}));
  assistant.push();
}
async function scanSkills(){
  const owner=assistant;
  const found=await discoverSkills(skillConfig());
  if(assistant!==owner||sessionChange===true)return;
  skillList=found;
  const ids=new Set(skillList.map(f=>f.id));
  for(const id of selectedSkills.keys())if(!ids.has(id))selectedSkills.delete(id);
  publishSkills();
}
function layout(on){
  if(assistant.state.compact===on)return;
  const w=windowRef;
  if(on) {
    normalBounds=w.getNormalBounds();
    if(w.isMaximized())w.unmaximize();
    const area=smoke ? {x:0,y:0,width:1500,height:920} : screen.getDisplayMatching(normalBounds).workArea;
    const width=Math.min(430,area.width),height=Math.min(600,area.height-24);
    w.setBounds({width,height,x:area.x+area.width-width-12,y:area.y+12});
  } else if(normalBounds)w.setBounds(normalBounds);
  w.setAlwaysOnTop(on);
  assistant.state.compact=on;
  assistant.push();
}
function hideWidget({restore=true}={}){
  ++widgetGeneration;
  const widget=widgetRef;
  widgetRef=null;
  if(widget&&!widget.isDestroyed())widget.destroy();
  if(restore&&!quitting&&windowRef&&!windowRef.isDestroyed()){
    if(windowRef.isMinimized())windowRef.restore();
    windowRef.show();windowRef.focus();
  }
}
function stop({restore=true}={}){
  const hadWidget=widgetRef||widgetStarting;
  const checkingDevice=deviceCheck?.active;
  if(deviceViewer||checkingDevice)deviceCheck?.stop();
  // Abort native input and mic first. Restoring focus before the kill could
  // send earlier queued keyboard input into Glidebridge.
  assistant?.stop({quiet:checkingDevice===true});
  assistant?.provider.cancelSignIn();
  // A running Check stops too (Stop, quit).
  checkControl?.abort();
  if(hadWidget){
    hideWidget({restore:false});
    if(restore&&!quitting){
      const generation=widgetGeneration, old=assistant;
      const settled=Promise.resolve(old?.pending).catch(()=>{});
      const bounded=new Promise(resolve=>setTimeout(resolve,450));
      void Promise.race([settled,bounded]).then(()=>{
        if(generation!==widgetGeneration||quitting||widgetRef||!windowRef||windowRef.isDestroyed())return;
        if(windowRef.isMinimized())windowRef.restore();
        windowRef.show();windowRef.focus();
      });
    }
  }
}
// The Stop button and the global Stop shortcut also stop every MCP job (the window chat only once).
function stopAll(){stop();hub?.stopAll({skip:assistant});}
function registerStop(requested,{persist=false}={}){
  if(!hotkeyChoices.has(requested))throw Error('Choose a listed Stop shortcut.');
  const previous=hotkey.effective;
  let effective=previous;
  if(requested!==previous){
    const tryKey=key=>{try{return smoke||globalShortcut.register(key,()=>stopAll());}catch{return false;}};
    effective=tryKey(requested)?requested:previous??(requested!==defaultHotkey&&tryKey(defaultHotkey)?defaultHotkey:null);
    if(previous&&effective!==previous&&!smoke)globalShortcut.unregister(previous);
  }
  hotkey={requested,effective,registered:effective===requested};
  if(assistant){assistant.state.stopHotkey={...hotkey};assistant.push();}
  if(persist)atomic(shortcutPath,{requested});
  return hotkey;
}
const widgetText=(value,max)=>{
  const t=safeText(String(value??'')).replace(/[*_`#>|]+/g,'').replace(/\s+/g,' ').trim();
  return t.length>max?'…'+t.slice(-max):t;
};
// The latest spoken phrase and the reply to it (newest first, stops at the phrase).
function widgetTalk(a){
  const list=[...(a?.messages??[]),...(a?.draft?[a.draft]:[])];
  let reply='',replying=false,ignored=false;
  for(let i=list.length-1;i>=0;i--){
    const m=list[i];
    if(!m||typeof m.at!=='string'||m.at<widgetSince)break;
    if(m.role==='user')return {heard:widgetText(m.text,220),reply:widgetText(reply,widgetReplyChars),replying,ignored};
    if(m.role==='assistant'&&m.ignored===true){ignored=true;continue;}
    if(m.role==='assistant'&&!reply&&m.text?.trim()){reply=m.text;replying=m===a.draft&&!!a.main;}
  }
  return {heard:'',reply:'',replying:false,ignored:false};
}
function widgetState(a){
  const detail=a?.state.voiceDetail??{}, phase=detail.status;
  const level=detail.levelObserved&&Number.isFinite(detail.level)?Math.max(0,Math.min(100,detail.level)):null;
  const talk=widgetTalk(a);
  // #19 Live reuses the widget states; the widget shows its own Live labels (the `live` flag below).
  const live=a?.state.live,liveName=live?.provider.label;
  const status=phase==='error'?'error':detail.code==='queue-full'?'queue-full':detail.code==='expired'?'expired':
    live?({starting:'starting',speaking:'speaking',thinking:'acting',acting:'acting'}[live.status]??'listening'):
    ['speech','queued','transcribing','rejected'].includes(phase)?phase:
    phase==='no-signal'||a?.state.voice==='off'?'paused':
    a?.state.speaking?'speaking':a?.main?'acting':talk.ignored?'ignored':a?.state.voice==='starting'?'starting':'listening';
  const detailText={
    error:detail.live?'Live stopped. Restore Glidebridge for details.':typeof detail.message==='string'?widgetText(detail.message,220):'The local microphone stopped. Restore Glidebridge for details.',
    'queue-full':'Voice stopped. Pending phrases cleared. Restore and restart.',
    expired:detail.live?'Live time limit reached. Restore to start again.':'20-minute limit reached. Restore to start again.',
    speech:'Listening. Pause to finish your instruction.',
    queued:'Processing '+detail.depth+' phrases in order.',
    transcribing:'Converting speech to text on this device.',
    acting:live?'Live: working on it. Speak to interrupt, or stop.':'Working on the current instruction. You can steer or stop.',
    speaking:live?'Live: '+liveName+' is speaking. Speak to interrupt, or stop.':'Reading the reply aloud. The mic waits until it ends. Stop cuts it.',
    rejected:detail.code==='too-long'?'Too long. Try a phrase under 20 seconds.':detail.code==='soft-tail'?'Unclear ending. Repeat the whole phrase.':'No text was sent. Try a shorter phrase.',
    ignored:'Not for me. Say "Glide" first if it was.',
    paused:phase==='no-signal'?'No microphone signal. Check the default input.':'Microphone stopped.',
    starting:live?'Connecting to '+liveName+'.':'Preparing your local speech model.',
    listening:live?'Live: audio goes to '+liveName+'. Speak any time.':'Speak, then pause. Only finalized text is sent.'
  }[status];
  // Only an open hands-free question (it has expiresAt) is shown and answerable in the widget.
  const ask=a?.state.ask?.expiresAt?a.state.ask:null;
  return {active:!!widgetRef,status,detail:detailText,level,depth:detail.depth??0,expiresAt:detail.expiresAt,code:detail.code,...(live||detail.live?{live:true}:{}),
    ...talk,ask,shortcut:hotkey.effective};
}
function publishWidget(a){
  if(!widgetRef||widgetRef.isDestroyed()||widgetRef.webContents.isDestroyed()||quitting)return;
  const state=widgetState(a);
  // Grow downward only while there is a phrase/reply or a question to show.
  const height=(state.heard?widgetTalkHeight:widgetHeight)+(state.ask?widgetAskHeight:0);
  if(widgetRef.getSize()[1]!==height)widgetRef.setSize(widgetWidth,height);
  widgetRef.webContents.send('gb:event',{type:'state',state});
}
// Content protection keeps Glidebridge out of screenshots, recordings, screen sharing and its own desktop captures,
// unless the user allows capture (preference allowCapture, General). `always` keeps a hidden helper window protected.
const captureAllowed=()=>assistant?.state.allowCapture===true;
function protectWindows(){
  for(const w of [windowRef,widgetRef])if(process.platform==='win32'&&w&&!w.isDestroyed())w.setContentProtection(!captureAllowed());
}
function secureWindow(w,always=false){
  if(process.platform==='win32')w.setContentProtection(always||!captureAllowed());
  w.setMenu(null);
  w.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  w.webContents.on('will-navigate',ev=>ev.preventDefault());
  w.webContents.on('will-attach-webview',ev=>ev.preventDefault());
  w.webContents.session.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false));
  w.webContents.session.setPermissionCheckHandler(()=>false);
}
async function startWidget(p){
  const live=p?.live===true;
  // Live refusals leave a code-only diagnostics row (no content) so a silent start failure can be traced.
  const refuse=(code,text)=>{if(live)diagnostics?.record({stage:'live',phase:'refused',code});return Error(text);};
  if(quitting)throw refuse('closing','Glidebridge is closing.');
  if(live?p.acknowledged!==true:p.screenshotAcknowledged!==true)
    throw refuse('not-confirmed',live?'Confirm that microphone audio and screenshots go to the Live provider.':'Confirm that the first spoken instruction includes a screenshot.');
  if(widgetRef||widgetStarting)throw refuse('widget-active','The hands-free widget is already active.');
  if(live){if(!assistant.liveReady())throw refuse('no-provider','Choose a provider for Live voice with a saved key first.');}
  else if(!assistant.state.connected||!assistant.model?.images)
    throw Error('Choose a connected image-capable model first.');
  if(assistant.main||assistant.activeWorkers()||assistant.state.voice!=='off'||assistant.state.authBusy)
    throw refuse('busy','Finish work and turn off dictation before starting hands-free.');
  const owner=assistant, generation=++widgetGeneration;
  widgetStarting=true;widgetSince=new Date().toISOString();
  const area=smoke?{x:0,y:0,width:1050,height:760}:screen.getDisplayMatching(windowRef.getBounds()).workArea;
  try{
    const widget=new BrowserWindow({
      width:widgetWidth,height:widgetHeight,x:Math.round(area.x+(area.width-widgetWidth)/2),y:area.y+10,
      show:false,frame:false,resizable:false,minimizable:false,maximizable:false,skipTaskbar:true,
      alwaysOnTop:true,backgroundColor:'#111b2c',title:'Glidebridge Hands-free',
      webPreferences:{preload:join(root,'app','preload.cjs'),offscreen:smoke,sandbox:true,contextIsolation:true,nodeIntegration:false,
        webviewTag:false,webSecurity:true,devTools:false}
    });
    widgetRef=widget;
    secureWindow(widget);
    widget.on('closed',()=>{if(widget===widgetRef)stop();});
    widget.webContents.on('render-process-gone',()=>{if(widget===widgetRef)stop();});
    await widget.loadFile(widgetPage);
    if(quitting||widget.isDestroyed()||widgetRef!==widget||owner!==assistant||generation!==widgetGeneration)
      throw refuse('setup-stopped','Hands-free setup was stopped.');
    if(owner.main||owner.activeWorkers()||owner.state.voice!=='off'||owner.state.authBusy)
      throw refuse('busy','Another task started while opening hands-free. Finish it and try again.');
    widget.showInactive();
    if(!widget.isVisible()&&!smoke)throw refuse('not-visible','The Stop widget is not visible. Hands-free was not started.');
    // Do not turn on the microphone until the reachable Stop/Restore surface is visible.
    // Minimize (not hide) so the main window stays on the taskbar during hands-free.
    windowRef.minimize();
    if(live)owner.microphone('live');else owner.microphone('handsfree',{firstScreenshot:true});
    owner.push();publishWidget(owner);
    return widgetState(owner);
  }catch(err){
    if(generation===widgetGeneration){hideWidget();owner.micOff();owner.push();}
    throw err;
  }finally{widgetStarting=false;}
}

function toggle(on) {
  if(typeof on!=='boolean')throw Error('Invalid toggle.');
  return on;
}
function canChangeChat(){
  if(sessionFatal||sessionChange||widgetRef||widgetStarting||assistant.main||assistant.activeWorkers()||assistant.state.voice!=='off'||assistant.state.authBusy||assistant.attachments.adding)
    throw Error('Stop current tasks and microphone before changing chats.');
}
// The MCP part of the state (Preferences → MCP server, phase 3): no key, address or text; busy = chat ids with an MCP job.
// port is the saved setting; url (only while running) has the port the server really listens on.
const mcpState=()=>({...(mcp??{}),running:mcpServer?.running===true,url:mcpServer?.running?mcpURL():null,hasKey:mcpKey?.hasKey===true,error:mcpError,
  jobs:hub?.jobs()??0,busy:hub?.busyIds()??[]});
function sessionMetadata(a) {
  a.state.sessionId=store.activeId;a.state.sessions=store.entries;a.state.stopHotkey={...hotkey};a.state.mcp=mcpState();
}
// The window's Assistant (the open chat), or with background:true one for an MCP session that is not open (app/mcp-sessions.mjs):
// it never writes preferences.json and shows nothing until the window opens its chat and takes it over (transition).
function newAssistant(id=store.activeId,{background=false}={}){
  const rootDir=background?store.rootOf(id):store.activeRoot;
  const w=windowRef;
  const handles=demo?adapters:{provider:adapters.provider,windows:new Windows({nativeDir,cursorMarker,host:desktopHost,overlays:glowHandles,lock:desktopLock}),voice:new Voice({nativeDir}),speechOut:new SpeechOut({nativeDir}),speaker:new Speaker({nativeDir})};
  let next=null;
  const mediaBase=join(rootDir,'media');
  mkdirSync(mediaBase,{recursive:true,mode:0o700});
  // Synthetic headless smoke contains only known app fixtures. Real profiles
  // exclusively use the OS's safeStorage, with no plaintext workaround.
  const mediaStore=new MediaStore({directory:mediaBase,chatId:id,safeStorage:smoke?{
    isEncryptionAvailable:()=>true,encryptString:text=>Buffer.from(text),decryptString:bytes=>bytes.toString('utf8')
  }:safeStorage});
  next=new Assistant({root:rootDir,settingsPath:join(base,'preferences.json'),...handles,stt:sttRouter,live:liveFactory,whisperModels,demo,sessionId:id,diagnostics,mediaStore,traceStatus:()=>trace.status(),trace,persistPrefs:!background,
    onVoiceStop:()=>{if(next===assistant)stop();},
    onAllowCapture:()=>{if(next===assistant)protectWindows();},
    onFirstMessage:line=>{
      if(assistant===next&&store.activeId===id&&store.nameFromFirstMessage(id,line)){
        sessionMetadata(next);next.push();
      }
    },
    usageLedger:new UsageLedger({file:join(rootDir,'usage.json')}),
    emit:event=>{if(next&&assistant===next&&!w.isDestroyed()&&!w.webContents.isDestroyed()&&!quitting){
      w.webContents.send('gb:event',event);publishWidget(next,event);
      if(event.type==='state')updateGlow();
      if(deviceViewer&&event.type==='state')deviceCheck?.refresh();
    }else if(next&&event.type==='state')updateGlow();},
    attachments:new Attachments({root:join(rootDir,'attachments'),memoryImages:true,protectedDir:join(base,'account'),normalizer:async contents=>{
      let image=nativeImage.createFromBuffer(contents);
      if(image.isEmpty())throw Error('Cannot decode the selected image on this version of Windows.');
      const {width,height}=image.getSize();
      if(width>1440||height>1440)image=image.resize(width>=height?{width:1440,quality:'best'}:{height:1440,quality:'best'});
      return image.toPNG();
    }})
  });
  store.recoverTitle(id);
  if(background)next.state.sessionId=id;else sessionMetadata(next);
  return next;
}
async function transition(name,id){
  canChangeChat();
  if(name==='switchSession'){
    if(!store.entries.some(chat=>chat.id===id))throw Error('That chat is unavailable.');
    if(id===store.activeId)return;
  }
  if(name!=='clearSession'&&assistant.attachments.chips.length)throw Error('Send or remove draft attachments before changing chats.');
  sessionChange=true;
  let committing=false;
  try{
    if(name==='clearSession'){
      const response=smoke?1:(await dialog.showMessageBox(windowRef,{
        type:'warning',title:'Clear this chat?',message:'Clear this chat permanently?',
        detail:'This deletes messages, retained images, workers, usage records and attachment copies in this chat. Other chats, original files, workspace files, and your account are kept.',
        buttons:['Cancel','Clear this chat'],cancelId:0,defaultId:0,noLink:true
      })).response;
      if(response!==1)return {cleared:false};
    }
    const current=assistant;
    if(current.state.compact)layout(false);
    current.micOff();
    committing=true;
    if(name==='newSession'){store.create();diagnostics.record({stage:'session-create'});}
    else if(name==='clearSession'){store.reset();diagnostics.record({stage:'session-reset'});}
    else {store.switch(id);diagnostics.record({stage:'session-switch'});}
    // A chat with a live MCP Assistant: the window takes over that same Assistant (never two on one History).
    const adopted=hub?.adopt(store.activeId)??null;
    const next=adopted??newAssistant();
    Object.assign(next.state,{connected:current.state.connected,models:current.state.models,
      ...(adopted?{}:{usage:null}),displays:current.state.displays,
      sendScreen:false});
    next.profileId=current.profileId;
    if(adopted){adopted.adoptFrom(current);sessionMetadata(adopted);}
    assistant=next;
    // The chat the window leaves keeps running in the background while it still has an MCP job.
    if(current.sessionId!==store.activeId)hub?.release(current);
    if(!next.main)next.ensureOnModel();
    skillList=[];selectedSkills.clear();skillsRoot=next.state.skillsFolder;publishSkills();
    return name==='clearSession'?{cleared:true}:{sessionId:store.activeId};
  }catch(err){
    if(committing){
      // The index may have a pending crash-recovery journal. Never write the
      // previous in-memory chat after inconsistent storage operations.
      sessionFatal=true;assistant.micOff();
      Object.assign(assistant.state,{sendScreen:false,desktop:false,connected:false});
      assistant.note('Chat storage needs a restart before you can continue.');
      throw Error('Could not finish changing chat. Restart Glidebridge to recover the local chat index.');
    }
    throw err;
  }finally{sessionChange=false;}
}
// The address a client uses: this PC, or this PC's name when the server listens on the network.
const mcpURL=()=>'http://'+(mcp.host==='0.0.0.0'?hostname():'127.0.0.1')+':'+(mcpServer?.port??mcp.port)+'/mcp';
function mcpConfig(key,client){
  const url=mcpURL(),auth='Bearer '+key;
  if(client===undefined||client==='claude')return 'claude mcp add --transport http glidebridge '+url+' --header "Authorization: '+auth+'"';
  if(client==='vscode')return JSON.stringify({servers:{glidebridge:{type:'http',url,headers:{Authorization:auth}}}},null,2);
  if(client==='json')return JSON.stringify({mcpServers:{glidebridge:{type:'http',url,headers:{Authorization:auth}}}},null,2);
  throw Error('Choose a listed MCP client.');
}
function mcpChanged(){
  const state=mcpState();
  if(assistant&&!quitting){assistant.state.mcp=state;assistant.push();}
  return state;
}
// One start or stop at a time. A failure leaves the server off with our own error text (shown in Preferences).
function restartMcp(){
  const run=async()=>{
    const old=mcpServer;mcpServer=null;
    await old?.close();
    mcpError='';
    if(!mcp.enabled||quitting)return;
    try{
      const hash=mcpKey.hash()??(mcpKey.create(),mcpKey.hash());
      const server=new McpHttp({createServer,host:mcp.host,port:mcp.port,keyHash:hash,
        tools:mcpTools({hub,version:app.getVersion(),record:e=>diagnostics.record({stage:'mcp',phase:'call',...e}),
          screenshot:({display,signal})=>mcpWindows.capture({displayId:display,format:'jpeg',signal})}),
        log:e=>diagnostics.record({stage:'mcp',...e})});
      await server.start();
      if(quitting||!mcp.enabled){await server.close();return;}
      mcpServer=server;
    }catch(err){mcpError=ownError(err,'The MCP server could not start.').slice(0,200);}
  };
  const next=mcpChain.then(run,run).finally(()=>mcpChanged());
  mcpChain=next.catch(()=>{});
  return next;
}
async function request(name,p={}) {
  if(sessionFatal&&name!=='state'&&name!=='stop')throw Error('Restart Glidebridge to recover the local chat index.');
  if(sessionChange&&name!=='state'&&name!=='stop')throw Error('A chat change is in progress.');
  if(deviceCheck?.active&&!deviceAllowedWhileChecking.has(name))
    throw Error('Stop the device check before doing something else.');
  const canPick=()=>{if(!windowRef||windowRef.isDestroyed())throw Error('Window unavailable.');};
  switch(name){
    case 'state':return assistant.snapshot();
    case 'readDeviceCheck':
      deviceViewer=true;
      return deviceCheck.snapshot();
    case 'checkDesktop':
      if(!deviceViewer)throw Error('Open Device check first.');
      return deviceCheck.screen();
    case 'startMicCheck':
      if(!deviceViewer)throw Error('Open Device check first.');
      return deviceCheck.microphone(p.language??assistant.state.voiceLanguage);
    case 'stopDeviceCheck':
      if(p.close===true)deviceViewer=false;
      return deviceCheck.stop();
    case 'newSession':case 'switchSession':case 'clearSession':return transition(name,p.id);
    case 'renameSession':{
      if(typeof p.label!=='string'||[...p.label.trim()].length>100||!p.label.trim())throw Error('Enter a title of up to 100 characters.');
      store.rename(p.id,p.label);sessionMetadata(assistant);assistant.push();return assistant.state.sessions;
    }
    case 'copyChatId':{
      // Only the ID of the chat main has open goes to the clipboard; the renderer cannot choose the text.
      const id=store.activeId;
      if(p.id!==undefined&&p.id!==id)throw Error('Open the chat first, then copy its ID.');
      clipboard.writeText(id);return {copied:true};
    }
    case 'setStopHotkey':return registerStop(p.accelerator,{persist:true});
    case 'restoreMain':case 'stopHandsfree':return stop();
    case 'openCitation':{
      const url=assistant.citationURL(p.messageId,p.index);
      if(!demo)await shell.openExternal(url);
      return {opened:!demo};
    }
    case 'openLink':{
      const url=assistant.linkURL(p.messageId,p.url);
      if(demo)return {opened:false};
      canPick();
      // The visible label can differ from the target, so always show the full address first.
      const {response}=await dialog.showMessageBox(windowRef,{
        type:'question',title:'Open link?',message:'Open this link in your browser?',detail:url,
        buttons:['Cancel','Open link'],cancelId:0,defaultId:0,noLink:true
      });
      if(response!==1)return {opened:false};
      await shell.openExternal(url);
      return {opened:true};
    }
    case 'renderDiagram':
      if(quitting)throw Error('Glidebridge is closing.');
      diagrams??=new DiagramRenderer({BrowserWindow,page:diagramPage,secure:w=>secureWindow(w,true)});
      return diagrams.render(p.source,p.dark===true);
    case 'previewAttachment': {
      const owner=assistant;
      const preview=await owner.previewAttachment(p.id);
      if(assistant!==owner||sessionChange)throw Error('The chat changed before the preview was ready.');
      return preview;
    }
    // Disconnect also stops every MCP job (background chats used this connection).
    case 'signIn':case 'disconnect':case 'refresh':if(name==='disconnect')hub?.stopAll({skip:assistant});return assistant.connect(name);
    case 'cancelSignIn':return assistant.provider.cancelSignIn();
    // Add a model by URL: only reads the text. No request, no key, nothing saved.
    case 'parseModelURL':return parseModelURL(p.url,providerSettings.list());
    // Stop check: allowed at any time; only aborts a running Check.
    case 'stopCheck':{const running=Boolean(checkControl);checkControl?.abort();return {stopped:running};}
    case 'providers':case 'saveProvider':case 'removeProvider':case 'setProviderKey':case 'clearProviderKey':case 'testProvider':case 'listServerModels':case 'addModelByURL':case 'checkModels':{
      // `kinds` (formats.mjs kindsOf) gives the page the type badge of every saved model; the kind rules stay in one place.
      // `sttModels` are the Speech-to-text choices of Use models for (app/stt.mjs options): speech-to-text models on enabled servers with their key.
      const withKinds=r=>({...r,kinds:kindsOf(r.providers),sttModels:sttRouter.options()});
      if(name==='providers')return withKinds(providerSettings.publicView());
      if(assistant.main||assistant.activeWorkers()||assistant.state.authBusy||assistant.live)throw Error('Stop the current task before changing providers.');
      // A server speech-to-text model is in use while the microphone is on: its server and key stay as they are until the microphone is off.
      if(assistant.state.voice!=='off'&&![WHISPER_ID,TURBO_ID].includes(assistant.state.sttProvider)&&['saveProvider','removeProvider','setProviderKey','clearProviderKey','addModelByURL'].includes(name))throw Error('Stop the microphone before changing servers.');
      // Replies never contain a key; only hasKey. After a change the Live choices are read again, so the Live button is right at once.
      const changed=r=>{assistant.refreshLive();assistant.push();return withKinds(r);};
      // While a list, add or Check runs, the server and its key stay as they are (a Check must never send a new key to an old address).
      if(providerBusy&&['saveProvider','removeProvider','setProviderKey','clearProviderKey'].includes(name))throw Error('A server check or list is running. Wait for it, or press Stop check.');
      if(name==='saveProvider')return changed(providerSettings.save(p));
      if(name==='removeProvider'){
        const view=providerSettings.remove(p.id);
        // A speech-to-text model of the removed server is no longer offered: back to On-device Whisper (the microphone is off here).
        if(String(assistant.state.sttProvider).startsWith(p.id+'/'))assistant.setSttProvider(WHISPER_ID);
        return changed(view);
      }
      if(name==='setProviderKey')return changed(providerSettings.setKey(p.id,p.key));
      if(name==='clearProviderKey')return changed(providerSettings.clearKey(p.id));
      if(name==='listServerModels'||name==='addModelByURL'||name==='checkModels'){
        // One list or add at a time; a second press while one runs is refused.
        if(providerBusy)throw Error('Another server request is running. Wait for it to finish.');
        providerBusy=true;
        try{
          if(name==='checkModels'){
            // One cancel per Check (Stop check, Close of Preferences, Stop, quit) and an overall deadline.
            const control=new AbortController();checkControl=control;
            let result;
            try{result=await router.check(p.id,p.models,{signal:AbortSignal.any([control.signal,AbortSignal.timeout(CHECK_DEADLINE_MS)])});}
            finally{if(checkControl===control)checkControl=null;}
            assistant.diagnostics?.record({stage:'provider-check',count:result.count,works:result.works,failed:result.failed});
            assistant.push();
            return result;
          }
          return name==='addModelByURL'?changed(providerSettings.addByURL(p)):await router.list(p.id);
        }
        finally{providerBusy=false;}
      }
      return router.test(p.id);
    }
    // #25 Speech-to-text (Use models for): On-device Whisper or a speech-to-text model of a server (`serverId/model`). Never while the microphone is on.
    case 'setSttProvider':return assistant.setSttProvider(p.id);
    // Phase 3 On this PC (Models & servers): the status and the one opt-in download of Whisper large-v3-turbo (app/whisper-models.mjs). Not allowed from the widget.
    case 'localModels':return whisperModels.status();
    case 'downloadModel':return whisperModels.download();
    case 'cancelModelDownload':return whisperModels.cancel();
    case 'deleteModel':{
      // The decoder may have the file open while the microphone is on.
      if(assistant.state.voice!=='off')throw Error('Stop the microphone before deleting the model.');
      const view=await whisperModels.remove();
      if(assistant.state.sttProvider===TURBO_ID)assistant.setSttProvider(WHISPER_ID);
      return view;
    }
    case 'send': {
      if(typeof p.text!=='string'||!p.text.trim()||p.text.length>32000)throw Error('Enter a message of up to 32,000 characters.');
      // Once a message is submitted, no old unstarted action should proceed while
      // its selected skill files are being checked. Load already-selected guidance
      // (which was explicitly loaded and frozen at selection), not new disk content.
      const picked=[...selectedSkills.values()];
      const result=assistant.send(p.text,{skills:picked,dictated:p.dictated===true});
      // A typed answer to a waiting question is not a new message, so selected skills stay for the next one.
      if(result.answered)return result;
      for(const {id} of picked) selectedSkills.delete(id);
      publishSkills();
      return result;
    }
    case 'answerAsk':return assistant.answerAsk(p);
    // The Live model, voice and transcription model are saved in the server settings, so they wait for a running list, add or Check.
    case 'setLive':
      if(providerBusy&&p&&(p.model!==undefined||p.voice!==undefined||p.transcribe!==undefined))throw Error('A server check or list is running. Wait for it, or press Stop check.');
      return assistant.setLive(p);
    case 'listSkills':return scanSkills();
    case 'selectSkill':
      if(typeof p.id!=='string'||typeof p.on!=='boolean')throw Error('Invalid skill selection.');
      if(!p.on){selectedSkills.delete(p.id);publishSkills();return;}
      if(!skillList.some(i=>i.id===p.id)||(!selectedSkills.has(p.id)&&selectedSkills.size>=5))throw Error('Choose up to five listed skills per message.');
      {
        const owner=assistant;
        const [skill]=await loadSkills(skillConfig(),[p.id]);
        if(assistant!==owner||sessionChange)throw Error('The chat changed while opening the skill.');
        if(!skillList.some(i=>i.id===skill.id))throw Error('Skill source changed; reopen Skills.');
        selectedSkills.set(skill.id,skill);
        publishSkills();
      }
      return;
    case 'chooseSkillsFolder':
    case 'resetSkillsFolder':
      if(name==='chooseSkillsFolder'){
        canPick();
        const owner=assistant;
        const picked=await dialog.showOpenDialog(windowRef,{title:'Choose a local skills collection',properties:['openDirectory','dontAddToRecent']});
        if(picked.canceled)return;
        if(assistant!==owner||sessionChange)throw Error('The chat changed while choosing a skills folder.');
        skillsRoot=picked.filePaths[0];
      }else skillsRoot=null;
      selectedSkills.clear();
      assistant.state.skillsFolder=skillsRoot;assistant.persist();
      return scanSkills();
    case 'microphone':
      if(p.mode==='handsfree'||p.mode==='live')return startWidget({...p,live:p.mode==='live'});
      if(widgetRef||widgetStarting)throw Error('Stop hands-free before changing microphone mode.');
      return assistant.microphone(p.mode);
    // Main-app dictation (record first, then convert): Add turns the whole recording into text with the selected speech-to-text model; Cancel discards it. Main window only (not on the widget allowlist).
    case 'dictationAdd':return assistant.dictationAdd();
    case 'dictationCancel':return assistant.dictationCancel();
    case 'listVoiceLanguages':return assistant.listVoiceLanguages();
    case 'setVoiceLanguage':return assistant.setVoiceLanguage(p.culture);
    case 'setSpokenReplies':return assistant.setSpokenReplies(p.on);
    case 'setStreamSteps':return assistant.setStreamSteps(p.on);
    case 'setAllowCapture':return assistant.setAllowCapture(p.on);
    case 'setScreenGlow':return assistant.setScreenGlow(p.on);
    case 'attachFiles': {
      canPick();
      if(smoke){await assistant.attachments.add([join(base,'sample-note.md')]);assistant.push();return;}
      const owner=assistant;
      const picked=await dialog.showOpenDialog(windowRef,{title:'Attach files to the next message',properties:['openFile','multiSelections','dontAddToRecent']});
      if(!picked.canceled){
        if(assistant!==owner||sessionChange)throw Error('The chat changed while selecting files. Attach the files again.');
        await owner.attachments.add(picked.filePaths);
        if(assistant===owner)owner.push();
      }
      return;
    }
    case 'removeFile':await assistant.attachments.remove(p.id);assistant.push();return;
    case 'model':return assistant.setModel(p.id);
    case 'setPicker':return assistant.setPicker(p);
    case 'reasoning':return assistant.setReasoning(p.model,p.level);
    case 'settings':return assistant.settings(p);
    case 'traceStatus':return trace.status();
    case 'traceSet':{
      // One switch: On records all chats until turned off (saved as requestTrace); Off keeps the files until Clear trace.
      if(typeof p.on!=='boolean')throw Error('Invalid toggle.');
      trace.set(p.on);assistant.setRequestTrace(p.on);return trace.status();
    }
    case 'traceClear':{
      if(p.confirmed!==true)throw Error('Confirm deletion of the local trace.');
      const status=trace.clear();assistant.push();return status;
    }
    case 'traceOpen':{
      const file=trace.file();
      if(!file)throw Error('There is no local trace file yet.');
      if(!smoke)shell.showItemInFolder(file);
      return trace.status();
    }
    case 'openLog': {
      if(smoke)return {opened:false,fixture:true};
      shell.showItemInFolder(diagnostics.path);
      return {opened:true};
    }
    case 'compact':return layout(toggle(p.on));
    case 'stop':return stopAll();
    // MCP server (phase 3 UI: Preferences → MCP server). The key never goes to the renderer; copyMcp writes it to the clipboard in main.
    case 'mcp':return mcpState();
    // A restart would end running MCP calls: the switch, address, port and a new key wait until no MCP job runs.
    case 'setMcp':{
      const next=changeMcpSettings(mcp,p);
      if(next.defaultModel&&next.defaultModel!==mcp.defaultModel&&!(assistant.state.models.some(m=>m.id===next.defaultModel)&&assistant.modelOn(next.defaultModel)))
        throw Error('Choose a chat model that is on.');
      const restart=['enabled','host','port'].some(k=>next[k]!==mcp[k]);
      if(restart&&hub?.jobs())throw Error('MCP jobs are running. Stop them or wait before you change the server.');
      try{atomic(join(base,'mcp.json'),next);}catch(err){throw Error(ownError(err,'The MCP settings could not be saved.'));}
      mcp=next;
      if(restart)await restartMcp();
      return mcpChanged();
    }
    case 'newMcpKey':{
      if(mcp.enabled&&hub?.jobs())throw Error('MCP jobs are running. Stop them or wait before you make a new key.');
      mcpKey.create();
      if(mcp.enabled)await restartMcp();
      mcpChanged();return {hasKey:true};
    }
    case 'copyMcp':{
      if(!['key','config'].includes(p.what))throw Error('Choose what to copy.');
      const key=mcpKey.read();
      if(!key)throw Error('Create an MCP key first.');
      clipboard.writeText(p.what==='key'?key:mcpConfig(key,p.client));
      return {copied:true};
    }
    default:throw Error('Unknown request.');
  }
}
async function boot(){
  if(!demo&&process.platform!=='win32'){
    dialog.showErrorBox('Glidebridge','Live mode requires Windows. Run with --demo for the offline experience.');
    app.quit();return;
  }
  // A crash or kill during a batch can leave the agent pointer on; put the user's pointer back first.
  let cursorRepair=null;
  if(!demo)try{await new Windows({nativeDir,cursorMarker}).restoreCursor();}catch(err){cursorRepair=err;}
  if(smoke)console.log('Loading the renderer');
  const w=windowRef=new BrowserWindow({
    width:1060,height:790,minWidth:360,minHeight:420,show:false,
    title:demo?'Glidebridge • Offline Demo':'Glidebridge',backgroundColor:'#f7f9fd',
    ...(process.platform==='win32'?{icon:join(root,'ui','glidebridge.ico')}:{}),autoHideMenuBar:true,
    frame:!smoke,enableLargerThanScreen:smoke,
    webPreferences:{preload:join(root,'app','preload.cjs'),offscreen:smoke,sandbox:true,contextIsolation:true,nodeIntegration:false,
      webviewTag:false,webSecurity:true,devTools:!app.isPackaged}
  });
  if(smoke)console.log('Created the main window');
  secureWindow(w);
  w.webContents.on('render-process-gone',()=>{stop({restore:false});app.quit();});
  w.on('close',()=>{stop({restore:false});});
  // During hands-free the widget is the Stop surface, so minimizing the main window keeps listening.
  w.on('minimize',()=>{if(widgetRef||widgetStarting)return;if(deviceCheck?.active||assistant?.state.voice!=='off'||assistant?.main&&assistant?.model?.images)stop();});
  w.on('closed',()=>{windowRef=null;app.quit();});
  diagnostics=new Diagnostics({dir:base});diagnostics.record({stage:'app-start'});
  if(cursorRepair)diagnostics.record({stage:'app-error'});
  store=new SessionStore({root:base});
  trace=new RequestTrace({dir:join(base,'request-trace')});
  // Phase 3 On this PC: the opt-in Whisper large-v3-turbo file lives in this profile (demo and smoke profiles too). The demo uses an offline fake file with its own pin.
  whisperModels=new ModelStore({dir:join(base,'models','whisper'),...(demo?demoModel():{}),
    record:e=>diagnostics.record({stage:'model-download',...e}),
    emit:detail=>{if(!quitting&&!w.isDestroyed()&&!w.webContents.isDestroyed())w.webContents.send('gb:event',{type:'local-models',detail});}});
  void whisperModels.refresh();
  // Phase 2: the old speech servers (stt-providers.json) move once into providers.json as speech-to-text models (app/stt.mjs migrateSttServers); the old files are not changed.
  // If the move fails, nothing of it is kept, the old store keeps working as before, and a row without content goes to the diagnostics.
  const speechToText=({legacyKeys,safe,fetch})=>{
    const legacy=new ProviderSettings({file:join(base,'stt-providers.json'),keyFile:legacyKeys,safeStorage:safe,validate:validateStt});
    let moved=null;
    try{
      moved=migrateSttServers({legacy,settings:providerSettings,marker:join(base,MIGRATION_MARKER)});
      if(moved.fresh)diagnostics.record({stage:'stt-migration',result:'done',servers:moved.servers,merged:moved.merged,noKey:moved.noKey});
    }catch{diagnostics.record({stage:'stt-migration',result:'failed'});}
    return createStt({settings:providerSettings,legacy:moved?null:legacy,renamed:moved?.map??{},...(fetch?{fetch}:{})});
  };
  // Provider settings and keys stay outside preferences.json; keys are write-only (never sent to the renderer).
  // The demo uses the same settings and router with a fake server, a fake key store in a temporary folder and no network.
  if(demo){
    const fake=demoAdapter();
    const keyDir=mkdtempSync(join(managedRoot(tmpdir()),'gb-demo-keys-'));
    providerSettings=new ProviderSettings({file:join(base,'providers.json'),keyFile:join(keyDir,'provider-keys.json'),safeStorage:demoSafeStorage});
    if(!providerSettings.list().length)providerSettings.save(demoProvider);
    // A second demo server with a long model list for the checklist; its models are chosen, so it adds nothing to the picker.
    if(!providerSettings.get(demoCatalog.id))providerSettings.save(demoCatalog);
    // The demo speech server is an old (#25) speech server file, so every demo start with a new profile runs the real one-time move into providers.json.
    if(!existsSync(join(base,MIGRATION_MARKER))&&!existsSync(join(base,'stt-providers.json')))writeFileSync(join(base,'stt-providers.json'),JSON.stringify({version:1,providers:[demoStt]}));
    sttRouter=speechToText({legacyKeys:join(base,'stt-keys.json'),safe:demoSafeStorage,fetch:demoFetch()});
    // The demo's Live provider lives in its own settings and is not given to the chat router.
    const demoLiveSettings=new ProviderSettings({file:join(keyDir,'live-providers.json'),keyFile:join(keyDir,'live-keys.json'),safeStorage:demoSafeStorage});
    demoLiveSettings.save(demoLive);demoLiveSettings.setKey(demoLive.id,'demo-live-key-0000');
    liveFactory=createLive({settings:demoLiveSettings,WebSocket:DemoRealtimeSocket,fetch:demoFetch(),offline:true});
    router=createRouter({chatgpt:fake.provider,settings:providerSettings,fetch:demoFetch(),trace,stt:sttRouter});
    adapters={...fake,provider:router};
  }else{
    providerSettings=new ProviderSettings({file:join(base,'providers.json'),keyFile:join(base,'account','provider-keys.json'),safeStorage});
    sttRouter=speechToText({legacyKeys:join(base,'account','stt-keys.json'),safe:safeStorage});
    liveFactory=createLive({settings:providerSettings});
    router=createRouter({chatgpt:createProvider({storageDir:join(base,'account'),safeStorage,shell,trace}),settings:providerSettings,trace,live:liveFactory,stt:sttRouter});
    adapters={provider:router};
  }
  if(!demo)desktopHost=new DesktopHost({nativeDir,log:e=>diagnostics?.record({stage:'desktop-helper',...e})});
  // Real windows only on Windows 10 2004+ and never in the headless smoke (there only the mode is tracked).
  glow=new ScreenGlow({BrowserWindow,screen,page:overlayPage,preload:join(root,'app','overlay-preload.cjs'),
    secure:o=>secureWindow(o,true),real:!smoke&&overlaySupported(process.platform,release())});
  // MCP server settings (<profile>/mcp.json, off by default) and its key (account/mcp-key.json; the demo keeps it in a temporary folder).
  mcp=readMcpSettings(join(base,'mcp.json'));
  if(demo)demoKeys=mkdtempSync(join(managedRoot(tmpdir()),'gb-demo-mcp-'));
  mcpKey=new McpKey({file:join(demo?demoKeys:join(base,'account'),'mcp-key.json'),safeStorage:demo?demoSafeStorage:safeStorage});
  mcpWindows=demo?adapters.windows:new Windows({nativeDir,host:desktopHost,overlays:glowHandles,lock:desktopLock});
  hub=new SessionHub({store,window:()=>assistant,settings:()=>mcp,
    guard:()=>{if(quitting)throw Error('Glidebridge is closing.');if(sessionFatal)throw Error('Glidebridge needs a restart to recover its chat list.');if(sessionChange)throw Error('Glidebridge is changing chats. Try again in a moment.');},
    build:id=>{
      const a=newAssistant(id,{background:true});
      Object.assign(a.state,{connected:assistant.state.connected,models:assistant.state.models,displays:assistant.state.displays,sendScreen:false});
      a.profileId=assistant.profileId;
      return a;
    },
    // Before each MCP call: the window's connection, model list and model switches (Use this model) as they are now.
    sync:a=>{
      if(a===assistant)return;
      Object.assign(a.state,{connected:assistant.state.connected,models:assistant.state.models,displays:assistant.state.displays,picker:structuredClone(assistant.state.picker)});
      a.profileId=assistant.profileId;
    },
    onChange:()=>{if(assistant&&!quitting){sessionMetadata(assistant);assistant.push();updateGlow();}}});
  assistant=newAssistant();
  // The main window was protected before the preferences were read; apply the saved choice now.
  protectWindows();
  // A saved On switch goes on recording after a restart (a new key period). A refused folder leaves it off for this run.
  try{trace.set(assistant.state.requestTrace);}catch{diagnostics.record({stage:'app-error'});}
  // Rehearsal never uses the assistant's native action anchor, selected
  // model, sign-in, draft or chat. The fixed probe has no output pixels.
  const probeWindows=demo?null:new Windows({nativeDir,overlays:glowHandles});
  deviceCheck=new DeviceCheck({
    demo, voice:demo?adapters.voice:new Voice({nativeDir,duration:25000}),
    desktop:({signal})=>checkDesktop({windows:probeWindows,signal,demo}),
    available:()=>!quitting&&!sessionFatal&&!sessionChange&&!widgetRef&&!widgetStarting&&
      !!assistant&&!assistant.main&&!assistant.activeWorkers()&&assistant.state.voice==='off'&&!assistant.state.authBusy,
    shortcut:()=>hotkey.effective,
    emit:detail=>{
      if(deviceViewer&&!quitting&&!w.isDestroyed()&&!w.webContents.isDestroyed())
        w.webContents.send('gb:event',{type:'device-check',detail});
    }
  });
  const clock=setInterval(()=>{ if(!quitting&&!windowRef?.isDestroyed())assistant?.push(); },30000);
  clock.unref();
  ipcMain.handle('gb:request',async(ev,name,payload)=>{
    const fromWidget=widgetRef&&!widgetRef.isDestroyed()&&ev.sender===widgetRef.webContents
      &&ev.senderFrame===widgetRef.webContents.mainFrame&&ev.senderFrame.url===pathToFileURL(widgetPage).href;
    if(fromWidget){
      if(name==='state')return {ok:true,value:widgetState(assistant)};
      if(['restoreMain','stopHandsfree'].includes(name)){
        // Return before the renderer receiving the response is destroyed.
        setImmediate(()=>stop());return {ok:true,value:{stopped:true}};
      }
      // Decision D1: the widget may also answer the open hands-free question. The engine checks the ID and the option indexes.
      if(name==='answerAsk'){
        try{return {ok:true,value:assistant.answerAsk(payload??{},{widget:true})};}
        catch(err){return {ok:false,message:safeText(err?.message||'Request failed.').slice(0,400)};}
      }
      return {ok:false,message:'The widget only controls Stop, Restore and its question.'};
    }
    if(ev.sender!==w.webContents||ev.senderFrame!==w.webContents.mainFrame||ev.senderFrame.url!==pathToFileURL(page).href)
      return {ok:false,message:'Unexpected caller.'};
    try{return {ok:true,value:await request(name,payload)};}
    catch(err){return {ok:false,message:safeText(err?.message||'Request failed.').slice(0,400)};}
  });
  let requested=defaultHotkey;
  if(existsSync(shortcutPath))try{const saved=JSON.parse(readFileSync(shortcutPath,'utf8'));if(hotkeyChoices.has(saved.requested))requested=saved.requested;}catch{/* retain working default */}
  registerStop(requested);
  await Promise.all([w.loadFile(page),assistant.connect()]);
  // Saved On: the MCP server starts with the app (after the models are known).
  if(mcp.enabled)void restartMcp();
  if(smoke){
    writeFileSync(join(base,'sample-note.md'),'# Local preview\n- [x] Offline fixture. Never arrives at a model.\n');
    const fixture=join(assistant.state.workspace,'.agents','skills','demo-style');
    mkdirSync(fixture,{recursive:true});
    writeFileSync(join(fixture,'SKILL.md'),'---\nname: demo-style\ndescription: Format a sample note.\n---\nKeep test replies short.\n');
  }
  skillsRoot=assistant.state.skillsFolder;
  publishSkills();
  if(!hotkey.effective)assistant.note('Global Stop shortcut unavailable. Use the Stop button in Glidebridge.');
  if(!smoke)w.show();else w.setBounds({x:0,y:0,width:1050,height:760});
  if(smoke){
    const {verify}=await import('../tools/smoke.mjs');
    await verify(w,assistant,base,()=>assistant,()=>widgetRef,()=>glow);
    app.quit();
  }
}
app.on('before-quit',()=>{
  quitting=true;stop({restore:false});
  glow?.close();
  hub?.stopAll({skip:assistant});void mcpServer?.close();mcpServer=null;
  // The demo key lives in a temporary folder only for this run.
  if(demoKeys)try{rmSync(demoKeys,{recursive:true,force:true});}catch{/* the temporary folder is left for the OS */}
  // Synchronous: the app may exit before an async restore finishes. Only runs when the marker exists.
  if(!demo)try{new Windows({nativeDir,cursorMarker}).restoreCursorSync();}catch{/* the marker stays; the next start retries */}
  desktopHost?.close();
  diagrams?.close();
});
app.on('will-quit',()=>globalShortcut.unregisterAll());
if(!smoke&&!app.requestSingleInstanceLock())app.quit();
else{
  app.on('second-instance',()=>{if(widgetRef)stop();else if(windowRef){windowRef.restore();windowRef.show();windowRef.focus();}});
  app.whenReady().then(boot).catch(err=>{
    if(smoke)console.error(err);
    else dialog.showErrorBox('Glidebridge could not start','Existing files have been preserved. '+safeText(err.message).slice(0,320));
    app.exit(1);
  });
}
