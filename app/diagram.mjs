// Draws Mermaid diagrams in a hidden, sandboxed window (ui/diagram.html) that
// has no preload and no network. The main window CSP blocks Mermaid's inline
// styles, so it receives only a finished SVG as a data: image.
export const diagramLimits={source:20000,svg:3000000,cache:40,timeout:10000};

export function diagramSource(value){
  if(typeof value!=='string'||!value.trim()||value.length>diagramLimits.source)
    throw Error('A diagram must be 1 to 20,000 characters.');
  return value;
}

export function svgImage(svg){
  if(typeof svg!=='string'||!/^<svg[\s>]/.test(svg)||svg.length>diagramLimits.svg)
    throw Error('The diagram could not be drawn.');
  return 'data:image/svg+xml;base64,'+Buffer.from(svg,'utf8').toString('base64');
}

export class DiagramRenderer{
  #window=null;#loading=null;#queue=Promise.resolve();#cache=new Map();
  constructor({BrowserWindow,page,secure=()=>{},timeout=diagramLimits.timeout}){
    Object.assign(this,{BrowserWindow,page,secure,timeout});
  }
  render(source,dark=false){
    source=diagramSource(source);
    const key=(dark?'dark:':'light:')+source;
    if(this.#cache.has(key))return this.#cache.get(key);
    // One drawing at a time: Mermaid keeps global state in its page.
    const job=this.#queue.then(()=>this.#draw(source,dark===true));
    this.#queue=job.catch(()=>{});
    this.#cache.set(key,job);
    job.catch(()=>this.#cache.delete(key));
    if(this.#cache.size>diagramLimits.cache)this.#cache.delete(this.#cache.keys().next().value);
    return job;
  }
  async #open(){
    if(this.#window&&!this.#window.isDestroyed())return this.#window;
    this.#loading??=(async()=>{
      const w=new this.BrowserWindow({show:false,width:1200,height:900,
        webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,
          webSecurity:true,devTools:false,backgroundThrottling:false,spellcheck:false}});
      this.secure(w);
      try{await w.loadFile(this.page);}
      catch(err){w.destroy();throw err;}
      this.#window=w;
      return w;
    })().finally(()=>{this.#loading=null;});
    return this.#loading;
  }
  async #draw(source,dark){
    const w=await this.#open();
    let timer;
    const late=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('The diagram took too long to draw.')),this.timeout);});
    try{
      const result=await Promise.race([w.webContents.executeJavaScript('renderDiagram('+JSON.stringify(source)+','+dark+')'),late]);
      if(result?.ok!==true)throw Error(String(result?.message||'The diagram could not be drawn.').slice(0,300));
      return svgImage(result.svg);
    }catch(err){
      // A stuck or broken page is replaced on the next drawing.
      if(/too long/.test(err.message))this.close();
      throw err;
    }finally{clearTimeout(timer);}
  }
  close(){
    const w=this.#window;
    this.#window=null;
    if(w&&!w.isDestroyed())w.destroy();
  }
}
