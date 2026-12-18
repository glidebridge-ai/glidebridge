// Screen-glow overlay (ui/overlay.html): one listener for the border mode, nothing else (no requests to main).
const {contextBridge,ipcRenderer}=require('electron');
const modes=new Set(['off','listen','work','act']);
contextBridge.exposeInMainWorld('glow',{
  onMode(listener){
    if(typeof listener!=='function')return;
    ipcRenderer.on('gb:glow',(_,mode)=>listener(modes.has(mode)?mode:'off'));
  }
});
