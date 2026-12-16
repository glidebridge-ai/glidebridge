const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('bridge',{
  async call(name,payload) {
    const reply=await ipcRenderer.invoke('gb:request',name,payload);
    if(!reply.ok) throw new Error(reply.message);
    return reply.value;
  },
  listen(listener){
    const handler=(_,data)=>listener(data);
    ipcRenderer.on('gb:event',handler);
    return ()=>ipcRenderer.removeListener('gb:event',handler);
  }
});
