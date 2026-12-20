import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync} from 'node:fs';
import {dirname} from 'node:path';
import {StreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {atomic} from './history.mjs';

// MCP server settings (<profile>/mcp.json). Off by default. Known values only; anything else is the default.
export const MCP_HOSTS=['127.0.0.1','0.0.0.0'];
const modelId=/^[\x21-\x7e]{1,233}$/;
export function mcpSettings(raw){
  const s=raw&&typeof raw==='object'?raw:{};
  return {enabled:s.enabled===true,host:MCP_HOSTS.includes(s.host)?s.host:'127.0.0.1',
    port:Number.isInteger(s.port)&&s.port>=1024&&s.port<=65535?s.port:7777,
    maxJobs:Number.isInteger(s.maxJobs)&&s.maxJobs>=1&&s.maxJobs<=4?s.maxJobs:2,
    defaultModel:typeof s.defaultModel==='string'&&modelId.test(s.defaultModel)?s.defaultModel:null};
}
export function readMcpSettings(file){
  try{return mcpSettings(existsSync(file)?JSON.parse(readFileSync(file,'utf8')):{});}catch{return mcpSettings({});}
}
// A change from the renderer (request setMcp): only the given fields, each checked, with our own error text.
export function changeMcpSettings(current,p={}){
  const next={...current};
  if(p.enabled!==undefined){if(typeof p.enabled!=='boolean')throw Error('Invalid toggle.');next.enabled=p.enabled;}
  if(p.host!==undefined){if(!MCP_HOSTS.includes(p.host))throw Error('Choose This PC only (127.0.0.1) or Network (0.0.0.0).');next.host=p.host;}
  if(p.port!==undefined){if(!Number.isInteger(p.port)||p.port<1024||p.port>65535)throw Error('Choose a port from 1024 to 65535.');next.port=p.port;}
  if(p.maxJobs!==undefined){if(!Number.isInteger(p.maxJobs)||p.maxJobs<1||p.maxJobs>4)throw Error('Choose 1 to 4 jobs at the same time.');next.maxJobs=p.maxJobs;}
  if(p.defaultModel!==undefined){
    if(p.defaultModel!==null&&(typeof p.defaultModel!=='string'||!modelId.test(p.defaultModel)))throw Error('Choose a listed chat model.');
    next.defaultModel=p.defaultModel;
  }
  return next;
}
export const keyHash=key=>createHash('sha256').update(key,'utf8').digest();
// The MCP key: 'gb_' + 32 random bytes (base64url), kept encrypted with safeStorage in <profile>/account/mcp-key.json.
// It never goes to the renderer; main may copy it to the clipboard (owner decision).
export class McpKey{
  constructor({file,safeStorage}){this.file=file;this.safeStorage=safeStorage;}
  #sealed(){
    try{const data=existsSync(this.file)?JSON.parse(readFileSync(this.file,'utf8')):null;return data?.version===1&&typeof data.key==='string'?data.key:null;}
    catch{return null;}
  }
  get hasKey(){return this.#sealed()!==null;}
  #check(){if(!this.safeStorage?.isEncryptionAvailable?.())throw Error('Windows credential encryption is unavailable.');}
  // A new key replaces the old one at once (the old key stops working when the server restarts).
  // safeStorage and file errors become our own text (never system text in Preferences or to a client).
  create(){
    this.#check();
    const key='gb_'+randomBytes(32).toString('base64url');
    try{
      mkdirSync(dirname(this.file),{recursive:true});
      atomic(this.file,{version:1,key:Buffer.from(this.safeStorage.encryptString(key)).toString('base64')});
    }catch{throw Error('The MCP key could not be saved.');}
    return key;
  }
  read(){
    const sealed=this.#sealed();
    if(!sealed)return null;
    this.#check();
    try{return this.safeStorage.decryptString(Buffer.from(sealed,'base64'));}
    catch{throw Error('The MCP key could not be read. Make a new key.');}
  }
  hash(){const key=this.read();return key?keyHash(key):null;}
}
const LOCAL=new Set(['localhost','127.0.0.1','[::1]']);
const localOrigin=origin=>{try{const u=new URL(origin);return (u.protocol==='http:'||u.protocol==='https:')&&LOCAL.has(u.hostname);}catch{return false;}};
// The body, null when it is larger than max (answered at once), or undefined when the client went away first. Settles once.
function readBody(req,max){
  return new Promise(resolve=>{
    const parts=[];let size=0,done=false;
    const settle=value=>{if(!done){done=true;parts.length=0;resolve(value);}};
    req.on('data',chunk=>{if(done)return;size+=chunk.length;if(size>max)settle(null);else parts.push(chunk);});
    req.on('end',()=>settle(Buffer.concat(parts)));
    req.on('aborted',()=>settle(undefined));
    req.on('close',()=>settle(undefined));
    req.on('error',()=>settle(undefined));
  });
}
const cancelled=m=>m?.jsonrpc==='2.0'&&m.method==='notifications/cancelled'&&m.id===undefined;
const toolCall=m=>m?.jsonrpc==='2.0'&&m.method==='tools/call'&&(typeof m.id==='string'||Number.isSafeInteger(m.id));
// Streamable HTTP, stateless: POST /mcp only, with 'Authorization: Bearer <key>'. A new McpServer and transport per request.
// createServer is injected (node:http in main, the same in tests). log({phase,reason?}) gets fixed words only.
// Stateless means a client's notifications/cancelled arrives in a new POST: #running maps key + JSON-RPC id of every running
// tools/call to its AbortController, so a cancel (or a client that goes away) stops the job. tools({signal}) gets that signal.
export class McpHttp{
  #server=null;
  #running=new Map(); // key hash + id → Set of AbortControllers
  constructor({createServer,host='127.0.0.1',port=7777,keyHash=null,tools,log=()=>{},maxBody=1024*1024}){
    Object.assign(this,{createServer,host,wanted:port,hash:keyHash,tools,log,maxBody});
  }
  get running(){return this.#server?.listening===true;}
  get port(){return this.#server?.address()?.port??null;}
  start(){
    return new Promise((resolve,reject)=>{
      const server=this.createServer((req,res)=>{void this.#handle(req,res);});
      server.once('error',err=>{
        this.log({phase:'failed'});
        reject(Error(err?.code==='EADDRINUSE'?'Port '+this.wanted+' is in use. Choose another port.':
          err?.code==='EACCES'?'Port '+this.wanted+' is not allowed. Choose another port.':'The MCP server could not start.'));
      });
      server.listen(this.wanted,this.host,()=>{
        server.removeAllListeners('error');server.on('error',()=>{});
        this.#server=server;this.log({phase:'start'});resolve(this.port);
      });
    });
  }
  close(){
    const server=this.#server;this.#server=null;
    if(!server)return Promise.resolve();
    this.log({phase:'stop'});
    return new Promise(resolve=>{server.close(()=>resolve());server.closeAllConnections?.();});
  }
  #authorized(header){
    const m=typeof header==='string'?/^Bearer ([\x21-\x7e]{1,512})$/i.exec(header):null;
    return !!(m&&this.hash)&&timingSafeEqual(keyHash(m[1]),this.hash);
  }
  async #handle(req,res){
    const deny=(status,reason,message,headers={})=>{
      this.log({phase:'denied',reason});
      res.writeHead(status,{'content-type':'application/json',...headers});
      res.end(JSON.stringify({jsonrpc:'2.0',error:{code:-32000,message},id:null}));
    };
    try{
      const path=new URL(req.url??'/','http://localhost').pathname;
      if(path!=='/mcp')return deny(404,'path','Not found.');
      // A browser page from another site must not reach the server (cheap DNS-rebinding guard). Desktop clients send no Origin.
      if(req.headers.origin!==undefined&&!localOrigin(req.headers.origin))return deny(403,'origin','This origin is not allowed.');
      if(!this.#authorized(req.headers.authorization))return deny(401,'auth','Missing or wrong key.',{'www-authenticate':'Bearer'});
      if(req.method!=='POST')return deny(405,'method','Use POST.',{allow:'POST'});
      const raw=await readBody(req,this.maxBody);
      if(raw===undefined)return void res.destroy();
      if(raw===null){res.once('finish',()=>req.destroy());return deny(413,'size','The request is too large.',{connection:'close'});}
      let body;
      try{body=JSON.parse(raw.toString('utf8'));}catch{return deny(400,'json','The request is not valid JSON.');}
      const messages=Array.isArray(body)?body:[body],owner=this.hash.toString('hex')+':';
      if(messages.length&&messages.every(cancelled)){
        for(const m of messages)for(const c of this.#running.get(owner+JSON.stringify(m.params?.requestId))??[])c.abort();
        this.log({phase:'cancel'});
        res.writeHead(202).end();
        return;
      }
      const control=new AbortController(),keys=messages.filter(toolCall).map(m=>owner+JSON.stringify(m.id));
      for(const k of keys){if(!this.#running.has(k))this.#running.set(k,new Set());this.#running.get(k).add(control);}
      const server=this.tools({signal:control.signal}),transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined});
      res.on('close',()=>{
        // A client that goes away before its answer is a cancel too (after the answer this changes nothing).
        control.abort();
        for(const k of keys){const set=this.#running.get(k);set?.delete(control);if(!set?.size)this.#running.delete(k);}
        void transport.close().catch(()=>{});void server.close().catch(()=>{});
      });
      await server.connect(transport);
      await transport.handleRequest(req,res,body);
    }catch{
      if(!res.headersSent)deny(500,'error','The MCP request failed.');
      else res.end();
    }
  }
}
