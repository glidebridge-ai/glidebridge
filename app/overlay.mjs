// Blue screen border while Glidebridge works: one transparent, click-through window per display (ui/overlay.html).
// The windows never take focus or mouse input and always have content protection, so Glidebridge's own
// screenshots never see the glow (this also hides it from the user's screen recordings and screen sharing).
// Main names their window handles to the native desktop guards (Windows `overlays`), which look through them.
// A mode change only sends the mode and shows or hides the windows: it never moves or resizes them.
export const glowModes=['off','listen','work','act'];

// listen: Live or hands-free is on and waiting; work: the agent thinks or runs tools; act: a desktop batch runs.
export function glowMode(state,busy=false){
  if(!state||state.screenGlow===false)return 'off';
  if(state.acting===true)return 'act';
  if(busy||['thinking','acting'].includes(state.live?.status))return 'work';
  if(state.live||state.voice==='handsfree')return 'listen';
  return 'off';
}

// Content protection hides a window from capture only with WDA_EXCLUDEFROMCAPTURE (Windows 10 2004, build 19041).
// Older builds paint protected windows black in captures, which would black out every screenshot: no overlay there.
export function overlaySupported(platform,release){
  if(platform!=='win32')return false;
  const build=Number(String(release??'').split('.')[2]);
  return Number.isInteger(build)&&build>=19041;
}

// BrowserWindow.getNativeWindowHandle() is a little-endian HWND buffer (8 bytes on x64).
export function windowHandle(buffer){
  if(!Buffer.isBuffer(buffer)||(buffer.length!==8&&buffer.length!==4))return null;
  const value=buffer.length===8?buffer.readBigUInt64LE(0):BigInt(buffer.readUInt32LE(0));
  return value>0n&&value<=BigInt(Number.MAX_SAFE_INTEGER)?Number(value):null;
}

export const overlayOptions=bounds=>({...bounds,show:false,frame:false,transparent:true,backgroundColor:'#00000000',hasShadow:false,
  resizable:false,movable:false,minimizable:false,maximizable:false,fullscreenable:false,focusable:false,skipTaskbar:true,
  alwaysOnTop:true,enableLargerThanScreen:true,title:'Glidebridge border'});

export class ScreenGlow{
  #entries=new Map();#mode='off';#listening=false;#sync=()=>this.#layout();
  // real=false (smoke, other systems): the mode is tracked, no window is made.
  constructor({BrowserWindow,screen,page,preload,secure=()=>{},real=true}){
    Object.assign(this,{BrowserWindow,screen,page,preload,secure,real});
  }
  get mode(){return this.#mode;}
  // enabled=false (the preference is off): no overlay windows at all.
  set(mode,enabled=true){
    if(!glowModes.includes(mode))mode='off';
    if(!enabled){this.#mode='off';this.close();return;}
    if(mode===this.#mode)return;
    this.#mode=mode;
    if(!this.real)return;
    if(mode!=='off'&&!this.#listening)this.#layout();
    for(const e of this.#entries.values())this.#apply(e);
  }
  // Handles of every overlay window (shown or hidden), for the native guards.
  handles(){
    return [...this.#entries.values()].filter(e=>!e.window.isDestroyed()).map(e=>e.handle).filter(h=>h!=null);
  }
  close(){
    if(this.#listening){for(const name of ['display-added','display-removed','display-metrics-changed'])this.screen.removeListener(name,this.#sync);this.#listening=false;}
    for(const e of this.#entries.values())if(!e.window.isDestroyed())e.window.destroy();
    this.#entries.clear();
  }
  // One window per display, kept while Glidebridge runs; only a display change moves or resizes one.
  #layout(){
    if(!this.#listening){for(const name of ['display-added','display-removed','display-metrics-changed'])this.screen.on(name,this.#sync);this.#listening=true;}
    const displays=this.screen.getAllDisplays();
    for(const [id,e] of this.#entries)if(!displays.some(d=>d.id===id)){this.#entries.delete(id);if(!e.window.isDestroyed())e.window.destroy();}
    for(const d of displays){
      const e=this.#entries.get(d.id);
      if(!e)this.#open(d);
      else this.#fit(e.window,d.bounds);
    }
  }
  #fit(w,b){
    const now=w.getBounds();
    if(now.x!==b.x||now.y!==b.y||now.width!==b.width||now.height!==b.height)w.setBounds(b);
  }
  #open(display){
    const w=new this.BrowserWindow({...overlayOptions(display.bounds),
      webPreferences:{preload:this.preload,sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,
        webSecurity:true,devTools:false,spellcheck:false,backgroundThrottling:false}});
    const e={window:w,handle:null,ready:false};
    this.#entries.set(display.id,e);
    this.secure(w);
    w.setContentProtection(true);
    w.setIgnoreMouseEvents(true);
    w.setAlwaysOnTop(true,'screen-saver');
    // Windows may clamp a new window to the work area; the border goes around the whole display, taskbar included.
    this.#fit(w,display.bounds);
    e.handle=windowHandle(w.getNativeWindowHandle());
    w.on('closed',()=>{if(this.#entries.get(display.id)===e)this.#entries.delete(display.id);});
    w.loadFile(this.page).then(()=>{e.ready=true;this.#apply(e);},()=>{if(!w.isDestroyed())w.destroy();});
  }
  #apply(e){
    const w=e.window;
    if(!e.ready||w.isDestroyed()||w.webContents.isDestroyed())return;
    w.webContents.send('gb:glow',this.#mode);
    if(this.#mode==='off'){if(w.isVisible())w.hide();return;}
    if(!w.isVisible()){w.showInactive();w.setAlwaysOnTop(true,'screen-saver');}
  }
}
