import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {safeText} from './history.mjs';

// The MCP tools of Glidebridge (v1). Each HTTP request gets a new McpServer (stateless); Glidebridge sessions are chat ids.
// Results carry structuredContent and a short text block; errors are isError with our own text. Glidebridge's own agent
// does the work through the SessionHub (app/mcp-sessions.mjs); only `screenshot` runs without a model.
export const MCP_TOOLS=['list_models','create_session','ask','answer','get_status','stop','list_sessions','get_history','delete_session','screenshot'];
const session=z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/).describe('A session id from create_session, ask or list_sessions.');
const model=z.string().min(1).max(233).describe('A model id from list_models.');
const image=/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/;
const ok=(data,text,extra=[])=>({content:[{type:'text',text},...extra],structuredContent:data});
// Only our own error text leaves Glidebridge: a plain Error we threw. System, file and library errors get the fallback.
export function ownError(err,fallback='The request failed.'){
  const own=err instanceof Error&&err.constructor===Error&&!err.syscall&&!(typeof err.code==='string'&&/^E[A-Z0-9_]+$/.test(err.code));
  return safeText(own&&err.message?err.message:fallback).slice(0,400);
}
const fail=err=>({isError:true,content:[{type:'text',text:ownError(err)}]});
function jobText(r){
  if(r.status==='question')return 'Glidebridge asks: '+r.question.question+'\n'+r.question.options.map((o,i)=>i+': '+o).join('\n')+
    '\nReply with answer (session_id '+r.session_id+', options as indexes'+(r.question.multi?'':', exactly one')+', or text).';
  if(r.status==='running')return 'Started in session '+r.session_id+'. Poll get_status.';
  // Clients that show only the text (not structuredContent) still need the session for a follow-up.
  const tag='\n\nsession_id: '+r.session_id;
  if(r.status==='error')return 'The job failed: '+(r.error??'unknown error')+tag;
  if(r.status==='stopped')return 'The job was stopped.'+(r.reply?'\n'+r.reply:'')+tag;
  return (r.reply||'(No reply text.)')+tag;
}
const shape=r=>({session_id:r.session_id,status:r.status,...(r.reply!==undefined?{reply:safeText(r.reply)}:{}),...(r.question?{question:r.question}:{}),...(r.error?{error:safeText(r.error).slice(0,400)}:{})});
// notifications/progress while a job runs, only when the client sent a progressToken; at most about 4 per second.
// The message is the newest step: the running tool row, or the end of the streamed reply. Without news for beatMs a
// heartbeat ('Working…') is sent, so a client with resetTimeoutOnProgress keeps waiting during a long step.
function progress(extra,beatMs){
  const token=extra?._meta?.progressToken;
  if(token===undefined)return {on:undefined,close(){}};
  let count=0,text='',step='',latest='',timer=null,last=Date.now(),closed=false;
  const send=(beat=false)=>{
    timer=null;last=Date.now();
    const message=safeText(latest==='step'?step:text.slice(-200)).trim()||(beat?'Working…':'');
    if(closed||!message)return;
    Promise.resolve(extra.sendNotification({method:'notifications/progress',params:{progressToken:token,progress:++count,message}})).catch(()=>{});
  };
  const beat=setInterval(()=>{if(!timer&&Date.now()-last>=beatMs)send(true);},beatMs);
  beat.unref?.();
  return {
    on:e=>{
      if(e?.type==='delta'&&typeof e.text==='string'){text=(text+e.text).slice(-400);latest='text';}
      else if(e?.type==='tool-status'){const label=e.status?.calls?.[0]?.label;if(typeof label!=='string'||!label)return;step=label;latest='step';}
      else return;
      if(!timer&&!closed)timer=setTimeout(send,Math.max(0,250-(Date.now()-last)));
    },
    close(){closed=true;clearInterval(beat);if(timer)clearTimeout(timer);timer=null;}
  };
}
// hub: SessionHub. screenshot({display,signal}): one desktop image ({dataUrl}) through the shared desktop lock, no model.
// record({tool,result}): diagnostics with the tool name and the result class only. beatMs: the progress heartbeat.
// Returns ({signal})=>McpServer: signal is McpHttp's cancel signal for this request, joined with the SDK's own.
export function mcpTools({hub,screenshot,record=()=>{},version='0',beatMs=15000}){
  const joined=(outer,extra)=>outer&&extra?.signal?AbortSignal.any([outer,extra.signal]):outer??extra?.signal;
  const picture=async(display,signal)=>{
    const shot=await screenshot({display,signal});
    const m=image.exec(shot?.dataUrl??'');
    if(!m)throw Error('The screenshot could not be read.');
    return {type:'image',data:m[2],mimeType:m[1]};
  };
  const register=(server,outer,name,description,input,run)=>server.registerTool(name,{description,inputSchema:input},async(args,extra)=>{
    try{
      const value=await run(args,{...extra,signal:joined(outer,extra)});
      record({tool:name,result:value.structuredContent?.status??'ok'});
      return value;
    }catch(err){record({tool:name,result:'error'});return fail(err);}
  });
  const job=async(start,args,extra)=>{
    const pump=progress(extra,beatMs);
    try{
      const r=await start({signal:extra?.signal,onEvent:pump.on});
      const data=shape(r);
      if(args.include_screenshot===true&&r.status==='done'){
        try{return ok(data,jobText(r),[await picture(undefined,extra?.signal)]);}
        catch(err){return ok(data,jobText(r)+'\n(Screenshot unavailable: '+ownError(err,'error').slice(0,200)+')');}
      }
      return ok(data,jobText(r));
    }finally{pump.close();}
  };
  return ({signal:outer}={})=>{
    const server=new McpServer({name:'glidebridge',version});
    const tool=(...a)=>register(server,outer,...a.slice(1));
    tool(server,'list_models','List the chat models that are switched on in Glidebridge. default marks the model a new session uses.',{},
      ()=>{const models=hub.models();return ok({models},models.map(m=>m.id+(m.default?' (default)':'')).join('\n')||'No chat model is on.');});
    tool(server,'create_session','Create a new Glidebridge session (a chat named "mcp: …"). Optional model and title.',
      {model:model.optional(),title:z.string().max(90).optional()},
      ({model,title})=>{const r=hub.create({model,title});return ok(r,'Session '+r.session_id+' created: '+r.title);});
    tool(server,'ask','Give Glidebridge a job in plain words. Its own agent does it on this PC (PowerShell, desktop) and returns the reply. Without session_id a new session is made. A message to a busy session steers it. status "question" means Glidebridge asks you: reply with answer. Use async:true for long jobs: it returns at once; then poll get_status. Cancelling the call stops the job.',
      {text:z.string().min(1).max(32000),session_id:session.optional(),model:model.optional().describe('Use this model for this call only.'),
        async:z.boolean().optional(),include_screenshot:z.boolean().optional().describe('Add a screenshot of the desktop when the job is done.')},
      (args,extra)=>job(({signal,onEvent})=>hub.ask({text:args.text,session_id:args.session_id,model:args.model,async:args.async===true,signal,onEvent}),args,extra));
    tool(server,'answer','Answer the question Glidebridge asked in a session: options (indexes of the listed options) or text.',
      {session_id:session,text:z.string().min(1).max(32000).optional(),options:z.array(z.number().int().min(0).max(31)).min(1).max(32).optional()},
      (args,extra)=>job(({signal,onEvent})=>hub.answer({session_id:args.session_id,text:args.text,options:args.options,signal,onEvent}),args,extra));
    tool(server,'get_status','The state of a session: running, question, done, stopped, error or idle, with the last reply.',{session_id:session},
      ({session_id})=>{const r=hub.status(session_id);return ok(r,r.status+(r.question?': '+r.question.question:'')+(r.last_reply?'\n'+r.last_reply:'')+'\n\nsession_id: '+session_id);});
    tool(server,'stop','Stop the job of one session, or every MCP job when session_id is left out.',{session_id:session.optional()},
      ({session_id})=>{const r=hub.stop(session_id);return ok(r,'Stopped '+r.stopped+' job(s).');});
    tool(server,'list_sessions','List Glidebridge sessions (only MCP sessions unless mcp_only is false).',{mcp_only:z.boolean().optional()},
      ({mcp_only})=>{const sessions=hub.list({mcp_only:mcp_only!==false});return ok({sessions},sessions.map(s=>s.session_id+' '+s.title+(s.busy?' (busy)':'')).join('\n')||'No sessions.');});
    tool(server,'get_history','The visible messages of a session, newest last.',{session_id:session,limit:z.number().int().min(1).max(180).optional()},
      ({session_id,limit})=>{const messages=hub.history(session_id,limit??50);return ok({messages},messages.map(m=>m.role+': '+m.text).join('\n\n')||'No messages.');});
    tool(server,'delete_session','Delete a session and its files. Not for the chat open in Glidebridge or a busy session.',{session_id:session},
      ({session_id})=>ok(hub.remove(session_id),'Deleted.'));
    tool(server,'screenshot','A screenshot of one display of this PC (no model is used). Glidebridge itself is hidden unless the user allows it.',
      {display:z.string().min(1).max(64).optional()},
      async({display},extra)=>{const shot=await picture(display,extra?.signal);return {content:[shot],structuredContent:{mimeType:shot.mimeType}};});
    return server;
  };
}
