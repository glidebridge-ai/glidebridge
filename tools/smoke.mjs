import {strict as assert} from 'node:assert';
import {writeFileSync,readFileSync,existsSync,readdirSync} from 'node:fs';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {demoRequests} from '../app/demo.mjs';

// Only invoked in a source checkout with --demo --smoke. No live entry point is modified by the test.
export async function verify(win,agent,dir,current=()=>agent,widget=()=>null,glow=()=>null) {
  const run=js=>win.webContents.executeJavaScript(js);
  const click=id=>run('document.getElementById('+JSON.stringify(id)+').click()');
  const queryClick=q=>run('document.querySelector('+JSON.stringify(q)+').click()');
  const seen=s=>agent.messages.some(m=>m.text.includes(s));
  const userTexts=()=>agent.messages.filter(m=>m.role==='user').map(m=>m.text);
  async function until(test,where) {
    for(let i=0;i<160;i++){if(await test())return;await delay(65);}
    throw Error('Timed out: '+where+'; '+JSON.stringify(await run('document.body.innerText.slice(-1100)')));
  }
  async function screen(name,target=win) {
    await delay(220);
    // Chromium rejects a capture with UnknownVizError when the page has no painted frame yet (a hidden or just shown window); that failed call wakes the page, so one retry is enough. Other errors fail.
    const image=await target.webContents.capturePage().catch(async err=>{if(!/UnknownVizError/.test(String(err?.message??err)))throw err;await delay(220);return target.webContents.capturePage();});
    assert.ok(!image.isEmpty(),'Expected a non-empty preview of '+name);
    writeFileSync(join(dir,name+'.png'),image.toPNG());
  }
  const draft=text=>run('(()=>{const c=document.querySelector("#composer");c.value='+JSON.stringify(text)+';c.dispatchEvent(new Event("input"))})()');
  const ask=async text=>{
    await draft(text);await click('send');
    await until(()=>agent.main&&userTexts().includes(text),'accepted '+text);
  };
  await until(()=>run('document.body.classList.contains("demo") && !document.querySelector("#model").disabled'),'bridge ready');
  assert.equal(await run('typeof process'),'undefined');
  // Phase 2 (--migrated): the old speech servers moved once into providers.json. The chosen Deepgram server is now a model reference and keeps its key; the old file stays.
  if(process.argv.includes('--migrated')){
    assert.equal(agent.state.sttProvider,'demo-deepgram/nova-3');
    assert.equal(await run('window.bridge.call("providers").then(v=>JSON.stringify([v.providers.filter(p=>["demo-speech","demo-deepgram"].includes(p.id)).map(p=>[p.id,p.preset,p.hasKey===true,Object.keys(p.models).join()]),v.sttModels.map(m=>m.id)]))'),
      '[[["demo-speech","other",false,"demo-whisper"],["demo-deepgram","deepgram",true,"nova-3"]],["demo-speech/demo-whisper","demo-deepgram/nova-3"]]');
    assert.ok(existsSync(join(dir,'stt-migration.json'))&&existsSync(join(dir,'stt-providers.json')),'the marker is written and the old file is kept');
    const diag=readFileSync(join(dir,'diagnostics.jsonl'),'utf8');
    assert.match(diag,/stt-migration[^\n]*"done"/);assert.doesNotMatch(diag,/demo-deepgram-key|nova-3|Demo Deepgram/);
    await run('window.bridge.call("removeProvider",{id:"demo-deepgram"})');
    await until(()=>agent.state.sttProvider==='whisper','removing the chosen server goes back to Whisper');
  }
  await screen('home');
  assert.equal(await run('!!document.querySelector("#workspace,#display,#desktop,#sendScreen")'),false);
  assert.equal(await run('document.querySelector("#skills").nextElementSibling.id'),'attachFiles');
  assert.equal(await run('window.bridge.call("startMicCheck",{language:"en"}).then(()=>false,e=>e.message.includes("Open Device check"))'),true);
  // Mermaid is drawn in the isolated hidden window and returned only as an SVG image.
  const diagram=source=>run('window.bridge.call("renderDiagram",'+JSON.stringify({source})+').then(v=>v,e=>"error: "+e.message)');
  assert.match(await diagram('flowchart LR\n  A["Start"] --> B{"Ok?"}'),/^data:image\/svg\+xml;base64,/);
  assert.match(await diagram('flowchart LR\n  A -->'),/^error: Parse error/);
  const drawn=await run('(async()=>{const box=document.createElement("div");box.className="rich";document.body.append(box);'+
    'formatReply(box,'+JSON.stringify('Flow:\n\n```mermaid\nflowchart LR\n  A-->B\n```')+',{messageId:"smoke"});'+
    'for(let i=0;i<120&&!box.querySelector(".diagramView img");i++)await new Promise(r=>setTimeout(r,50));'+
    'const img=box.querySelector(".diagramView img");const result=[!!img&&img.naturalWidth>0,box.querySelector(".diagram pre").hidden];box.remove();return result;})()');
  assert.deepEqual(drawn,[true,true],'a closed mermaid fence shows the drawn image and hides its source');
  await click('tryDeviceCheck');
  await until(()=>run('document.querySelector("#deviceDialog").open&&!document.querySelector("#deviceScreenRun").disabled'),'device check ready');
  assert.equal(await run('document.activeElement.id'),'deviceTitle');
  await click('deviceScreenRun');
  await until(()=>run('document.querySelector("#deviceScreenStatus").textContent==="Simulated"'),'simulated local screen probe');
  await click('deviceMicRun');
  await until(()=>run('document.querySelector("#deviceTranscript").textContent.includes("sample tab")'),'simulated local transcript');
  assert.equal(agent.snapshot().retainedImages,0);
  assert.equal(agent.messages.length,0);
  assert.doesNotMatch(readFileSync(join(dir,'diagnostics.jsonl'),'utf8'),/provider-request|desktop-capture|sample tab/);
  await screen('device-check');
  await click('deviceClose');
  await until(()=>run('!document.querySelector("#deviceDialog").open&&document.querySelector("#deviceTranscript").textContent===""'),'transcript dropped on close');
  await click('tryDeviceCheck');
  await until(()=>run('document.querySelector("#deviceDialog").open&&!document.querySelector("#deviceMicRun").disabled'),'ready to rerun microphone check');
  await click('deviceMicRun');
  await until(()=>run('!document.querySelector("#deviceStop").hidden&&!document.querySelector("#deviceStop").disabled'),'Stop visible in local mic check');
  await click('deviceStop');
  await until(()=>run('document.querySelector("#deviceDialog").open&&!document.querySelector("#deviceMicRun").disabled'),'Stop leaves the panel usable');
  await click('deviceClose');
  await until(()=>run('!document.querySelector("#deviceDialog").open'),'back to chat after cancelled mic check');
  assert.equal(agent.messages.length,0);
  // Model picker (E8), first part with the two demo models: search, the active model stays visible in a hidden group, the chosen model highlighted in place, arrow keys. Servers with models are checked after the Check block.
  await click('model');
  await until(()=>run('document.activeElement.id==="modelSearch"&&document.querySelectorAll("#models button[data-model]").length===2'),'the picker opens with the search box focused');
  const pickSearch=v=>run('(()=>{const e=document.getElementById("modelSearch");e.value='+JSON.stringify(v)+';e.dispatchEvent(new Event("input",{bubbles:true}));})()');
  const groupIds=()=>run('[...document.querySelectorAll("#models .pickGroup")].map(g=>g.dataset.group).join()');
  const pickButtons=()=>run('[...document.querySelectorAll("#models button[data-model]")].map(b=>b.dataset.model).join()');
  assert.equal(await groupIds(),'chatgpt,demo-server,demo-catalog','ChatGPT first, then the servers');
  assert.equal(await pickButtons(),'demo-vision,demo-text');
  await screen('models');
  await pickSearch('demo-text');
  await until(async()=>(await pickButtons())==='demo-text','search finds a model by its name');
  await pickSearch('chatgpt');
  await until(async()=>(await pickButtons())==='demo-vision,demo-text','search finds models by their server');
  await pickSearch('images');
  await until(async()=>(await pickButtons())==='demo-vision','search finds a model by a capability word');
  await pickSearch('thinking');
  await until(async()=>(await pickButtons())==='demo-vision','search finds a model by thinking');
  await pickSearch('nothing-like-this');
  await until(()=>run('document.querySelector("#models p")?.textContent.includes("No model matches")&&!document.querySelector("#models button[data-model]")'),'an empty search says so');
  await pickSearch('');
  await until(async()=>(await pickButtons())==='demo-vision,demo-text','the full list is back');
  await run('document.querySelector("#models [data-tick=chatgpt]").click()');
  await until(()=>agent.state.picker.hidden.join()==='chatgpt','the tick hides the server');
  await until(async()=>(await pickButtons())==='demo-vision','the active model stays visible; the other model of the hidden server is gone');
  assert.equal(await run('document.querySelector("#models details.pickHidden summary").textContent'),'Hidden servers (1)');
  assert.equal(await run('document.querySelector("#models details.pickHidden").open'),false);
  assert.ok(JSON.parse(readFileSync(join(dir,'preferences.json'),'utf8')).picker.hidden.includes('chatgpt'),'the choice is saved');
  await run('document.querySelector("#models [data-tick=chatgpt]").click()');
  await until(async()=>agent.state.picker.hidden.length===0&&(await pickButtons())==='demo-vision,demo-text','the server is shown again');
  // 2000 models: about 50 rows per group with "Show more"; a search is not cut at 50. The real list is put back after.
  assert.deepEqual(await run('(()=>{const keep=state.models;state.models=[...keep,...Array.from({length:2000},(_,i)=>({id:"demo-catalog/bulk-"+i,label:"Bulk "+i,provider:"demo-catalog",providerLabel:"Demo catalog",stream:true}))];modelSignature="";renderModels();const rows=document.querySelectorAll("#models [data-group=demo-catalog] button[data-model]").length,more=document.querySelector("#models [data-more=demo-catalog]").textContent;'+
    'document.querySelector("#models [data-more=demo-catalog]").click();const rows2=document.querySelectorAll("#models [data-group=demo-catalog] button[data-model]").length;'+
    'const box=document.getElementById("modelSearch");box.value="bulk";box.dispatchEvent(new Event("input",{bubbles:true}));const found=document.querySelectorAll("#models button[data-model]").length,note=document.querySelector("#models p")?.textContent;'+
    'box.value="";box.dispatchEvent(new Event("input",{bubbles:true}));state.models=keep;modelSignature="";renderModels();return [rows,more,rows2,found,note,document.querySelectorAll("#models button[data-model]").length]})()'),[50,'Show more (1950)',100,200,'Showing the first 200 of 2000 matches. Type more to narrow the list.',2]);
  // The chosen model is highlighted in its own group; nothing moves to the top.
  await run('document.querySelector("#models [data-model=\\"demo-text\\"]").click()');
  await until(()=>agent.state.model==='demo-text'&&run('!document.querySelector("#panel").open'),'the model is chosen and the picker closes');
  await run('window.bridge.call("model",{id:"demo-vision"})');
  await until(()=>agent.state.model==='demo-vision','back to the first model');
  await click('model');
  await until(async()=>(await groupIds())==='chatgpt,demo-server,demo-catalog','no Recent group');
  assert.equal(await pickButtons(),'demo-vision,demo-text','the order does not change');
  assert.equal(await run('[...document.querySelectorAll("#models button[aria-pressed=true]")].map(b=>b.dataset.model).join()'),'demo-vision','only the chosen model is highlighted');
  // Arrow keys move between models; Up from the first model returns to the search box.
  assert.equal(await run('(()=>{const b=document.querySelector("#models button[data-model]");b.focus();b.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowDown",bubbles:true}));return document.activeElement.dataset.model+","+(document.activeElement!==b)})()'),'demo-text,true');
  assert.equal(await run('(()=>{for(let i=0;i<2;i++)document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowUp",bubbles:true}));return document.activeElement.id})()'),'modelSearch');
  await click('close');
  // Thinking level (#22): the dial shows for the demo model, a click opens the slider, the slider saves a level, the dial is hidden for a model without levels, and the choice survives switching away and back.
  assert.equal(await run('(()=>{const d=document.getElementById("thinking"),r=document.getElementById("thinkingRange");return !document.getElementById("thinkingWrap").hidden&&d.dataset.value==="auto"&&d.classList.contains("auto")&&r.max==="2"&&r.value==="1"&&document.querySelectorAll("#thinkingTicks span").length===3&&d.getAttribute("aria-label")==="Thinking level: Auto (model default: Medium)"&&!d.textContent.trim()})()'),true);
  await run('document.getElementById("thinking").click()');
  await until(()=>run('!document.getElementById("thinkingPop").hidden&&document.activeElement.id==="thinkingRange"'),'a click on the dial opens the slider');
  await run('(()=>{const r=document.getElementById("thinkingRange");r.value="2";r.dispatchEvent(new Event("input",{bubbles:true}));r.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>agent.state.reasoning['demo-vision']==='high','thinking level chosen');
  assert.equal(JSON.parse(readFileSync(agent.settingsPath,'utf8')).reasoning['demo-vision'],'high');
  await until(()=>run('document.getElementById("thinking").dataset.value==="high"&&document.getElementById("thinkingNeedle").getAttribute("transform")==="rotate(12 12 12)"'),'the needle shows High');
  await run('document.getElementById("thinkingPop").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
  assert.equal(await run('document.getElementById("thinkingPop").hidden&&document.activeElement.id==="thinking"'),true,'Escape closes the slider');
  await run('window.bridge.call("model",{id:"demo-text"})');
  await until(()=>run('document.getElementById("thinkingWrap").hidden'),'dial hidden without levels');
  await run('window.bridge.call("model",{id:"demo-vision"})');
  await until(()=>run('!document.getElementById("thinkingWrap").hidden&&document.getElementById("thinking").dataset.value==="high"'),'thinking level survives switching models');
  await run('document.getElementById("thinkingAuto").click()');
  await until(()=>agent.state.reasoning['demo-vision']===undefined,'thinking level back to Auto');

  await click('skills');
  await until(()=>run('document.querySelectorAll("#skillList button").length>0'),'local skills discovered');
  await screen('skills');
  await queryClick('#skillList button');
  await until(()=>agent.state.skillChips.length===1,'skill selection');
  await click('close');
  await click('attachFiles');await until(()=>agent.attachments.chips.length===1,'native attachment path');
  // Same IPC called by the attachment card; no arbitrary path is accepted.
  const preview=await run('window.bridge.call("previewAttachment",{id:'+JSON.stringify(agent.attachments.chips[0].id)+'})');
  assert.equal(preview.kind,'markdown');
  assert.match(preview.text,/Local preview/);
  await click('preferences');
  const tab=name=>queryClick('[data-section="'+name+'"]');
  const sections=()=>run('[...document.querySelectorAll("#settingsPages [role=tabpanel]")].filter(s=>!s.hidden).map(s=>s.id).join()');
  const navKey=key=>run('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:'+JSON.stringify(key)+',bubbles:true,cancelable:true}))');
  assert.match(await sections(),/^sec-[a-z]+$/,'one preferences section is visible at a time');
  await tab('general');
  assert.equal(await sections(),'sec-general');
  assert.equal(await run('!!document.querySelector("#enable,#grantDesktop")'),false);
  // "Allow screenshots of Glidebridge" is off by default and saved only when on. The smoke cannot see real content protection (Windows only); the unit test covers main.
  assert.equal(await run('(()=>{const s=document.getElementById("allowCapture");return !!s&&!s.closest("[hidden]")&&s.checked===false&&document.getElementById("allowCaptureHelp").textContent.startsWith("Off by default.")})()'),true);
  assert.equal(agent.state.allowCapture,false);
  await queryClick('#allowCapture');
  await until(()=>agent.state.allowCapture===true,'screenshots of Glidebridge allowed');
  assert.equal(JSON.parse(readFileSync(agent.settingsPath,'utf8')).allowCapture,true);
  await until(()=>run('document.getElementById("allowCapture").checked&&!document.getElementById("allowCapture").disabled'),'toggle shows the saved value');
  await queryClick('#allowCapture');
  await until(()=>agent.state.allowCapture===false&&!('allowCapture' in JSON.parse(readFileSync(agent.settingsPath,'utf8'))),'screenshots of Glidebridge blocked again');
  assert.equal(await run('[...document.querySelectorAll("#settingsNav [role=tab]")].map(t=>t.getAttribute("aria-selected")+t.tabIndex).join()'),'true0,false-1,false-1,false-1,false-1,false-1,false-1');
  assert.equal(await run('[...document.querySelectorAll("#settingsNav [role=tab]")].map(t=>t.textContent).join("|")'),'General|Use models for|Models & servers|Voice|Desktop|MCP server|Privacy & diagnostics');
  await screen('prefs-general');
  await run('(()=>{const k=document.querySelector("#stopHotkey");k.value="F9";k.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>agent.state.stopHotkey.effective==='F9','configured stop shortcut');
  await run('document.getElementById("tab-general").focus()');
  await navKey('ArrowDown');
  assert.equal(await run('document.activeElement.id+":"+document.querySelector("#settingsPages [role=tabpanel]:not([hidden])").id'),'tab-roles:sec-roles');
  await navKey('End');
  assert.equal(await sections(),'sec-privacy');
  await navKey('ArrowDown');
  assert.equal(await sections(),'sec-general','arrow keys wrap around');
  await navKey('Home');
  assert.equal(await run('document.activeElement.id'),'tab-general');
  await navKey('ArrowUp');
  assert.equal(await run('document.activeElement.id+":"+document.querySelector("#settingsPages [role=tabpanel]:not([hidden])").id'),'tab-privacy:sec-privacy');
  await tab('models');
  assert.equal(await sections(),'sec-models');
  assert.equal(await run('document.getElementById("providerForm").hidden&&!document.getElementById("thinkingDefaults").hidden&&document.getElementById("thinkingDefaults").textContent.includes("use low")'),true);
  // Model servers (#17), "Models first": one list grouped by server; every form opens in the #modelsDialog popup above Preferences. The key box is write-only.
  const dialogOpen=()=>run('document.getElementById("modelsDialog").open');
  await until(()=>run('!!document.querySelector("#providerList [data-group=demo-server] .groupHead")?.textContent.includes("Demo server")'),'demo server group');
  assert.equal(await run('(()=>{const t=document.querySelector("#providerList [data-group=demo-server] .groupHead").textContent;return t.includes("Demo server")&&t.includes("127.0.0.1:11434")&&t.includes("Key needed")&&t.includes("No key saved yet")})()'),true);
  assert.equal(agent.state.models.some(m=>m.provider==='demo-server'),false,'no model from a server without its key');
  // Escape on an open ⋯ menu closes only the menu and puts the focus on its button; Preferences stays open.
  await queryClick('#providerList [data-group=demo-server] [data-menu]');
  assert.equal(await run('JSON.stringify([!document.querySelector("#providerList [data-group=demo-server] .menu").hidden,document.activeElement.getAttribute("role"),document.querySelector("#providerList [data-group=demo-server] [role=menu] .menuHint")===null])'),'[true,"menuitem",true]');
  await run('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true,cancelable:true}))');
  assert.equal(await run('JSON.stringify([document.querySelector("#providerList [data-group=demo-server] .menu").hidden,document.activeElement.dataset.key,document.getElementById("panel").open])'),'[true,"menu:demo-server",true]');
  await queryClick('#providerList [data-group=demo-server] [data-action=settings]');
  await until(()=>run('document.getElementById("modelsDialog").open&&document.getElementById("modelsDialog").contains(document.getElementById("providerKey"))&&!document.getElementById("providerForm").hidden'),'server settings popup with key box');
  assert.equal(await run('(()=>{const k=document.getElementById("providerKey");return k.type==="password"&&k.value===""&&document.getElementById("providerKeyClear").disabled&&document.getElementById("modelsDialogTitle").textContent==="Server settings"})()'),true);
  await run('(()=>{const k=document.getElementById("providerKey");k.value="demo-key-12345";})()');
  await click('providerKeySet');
  await until(()=>run('document.getElementById("providerKey").value===""&&document.getElementById("modelsDialog").textContent.includes("A key is saved. It is kept on this PC")'),'key saved and box emptied');
  assert.doesNotMatch(await run('document.getElementById("panel").innerText+document.getElementById("modelsDialog").innerText'),/demo-key-12345/);
  assert.equal(await run('window.bridge.call("providers").then(v=>JSON.stringify(v).includes("demo-key")||v.providers[0].hasKey===true?JSON.stringify([JSON.stringify(v).includes("demo-key"),v.providers[0].hasKey]):"")'),'[false,true]','the key never comes back to the page');
  await until(()=>agent.state.connected&&!agent.state.authBusy&&agent.state.models.some(m=>m.id==='demo-server/demo-chat'),'model list refreshed after the key');
  await until(()=>run('document.querySelector("#providerList [data-group=demo-server] .providerPill").textContent.startsWith("Ready")'),'server ready');
  await queryClick('#modelsDialog .providerTest');
  await until(()=>run('document.querySelector("#modelsDialog .providerResult")?.textContent.includes("1 model found")'),'test result');
  assert.equal(await run('document.getElementById("providerKey").placeholder.includes("saved")&&document.getElementById("providerKey").value===""'),true);
  await screen('prefs-models-servers');
  await click('modelsDialogClose');
  await until(async()=>!await dialogOpen()&&await run('document.getElementById("providerForm").hidden&&document.getElementById("panel").open'),'popup closed, Preferences still open');
  assert.equal(await run('document.activeElement.dataset.key'),'menu:demo-server','focus goes back to the server menu button');
  // One column (C+): ChatGPT first, then the servers; no second pane. ChatGPT has no menu and no Model settings.
  assert.equal(await run('(()=>{const p=document.getElementById("panel").getBoundingClientRect();return JSON.stringify([[...document.querySelectorAll("#providerList .serverGroup")].map(g=>g.dataset.group),!!document.getElementById("serverPane"),p.width>=900||p.width>=window.innerWidth-30])})()'),'[["chatgpt","demo-server","demo-catalog","demo-speech"],false,true]');
  assert.equal(await run('(()=>{const g=document.querySelector("#providerList [data-group=chatgpt]");return JSON.stringify([!!g.querySelector(".modelEditButton"),!!g.querySelector("[data-menu]"),g.querySelector(".groupHead").textContent.includes("from your ChatGPT plan"),document.querySelectorAll("#providerList [data-group=demo-server] .modelRow").length])})()'),'[false,false,true,2]');
  // Type badges: demo-transcribe is a saved speech-to-text name on a chat format. It is shown here with its badge and its own Use this model switch, and it never reaches the chat model list.
  assert.equal(await run('(()=>{const r=m=>document.querySelector("#providerList [data-model=\'demo-server/"+m+"\']");return JSON.stringify([r("demo-chat").querySelector(".kindPill").textContent,r("demo-transcribe").querySelector(".kindPill").textContent,r("demo-transcribe").querySelector(".kindPill").className,r("demo-transcribe").querySelector(".pickSwitch").disabled,r("demo-chat").querySelector(".pickSwitch").disabled,document.querySelector("#providerList [data-group=chatgpt] .kindPill").textContent])})()'),
    '["Chat","Speech-to-text","kindPill stt",false,false,"Chat"]');
  assert.equal(agent.state.models.some(m=>m.id==='demo-server/demo-transcribe'),false,'a speech model is not a chat model');
  // Model settings (P1) in the popup: only a changed value is saved; the new name shows in the picker after the refresh.
  await queryClick('#providerList [data-group=demo-server] .modelEditButton');
  await until(()=>run('document.getElementById("modelsDialog").open&&!document.getElementById("modelForm").hidden&&document.getElementById("modelLabel").value==="Demo Chat"&&document.getElementById("modelContext").value==="32768"'),'model settings popup with the saved values');
  assert.equal(await run('JSON.stringify([document.getElementById("modelTools").checked,document.getElementById("modelLevel-low").checked,!!document.getElementById("modelHidden"),!!document.getElementById("modelCheck"),!!document.getElementById("modelRemove")])'),'[true,false,false,true,true]');
  // No Save, Save and close or Cancel (the popup closes with X or Esc); Check model is the last control.
  assert.equal(await run('(()=>{const f=document.querySelector("#modelForm form"),b=[...f.querySelectorAll("button")];return JSON.stringify([!!document.getElementById("modelSave"),!!document.getElementById("modelSaveStay"),b.some(e=>/^(Save|Save and close|Cancel)$/.test(e.textContent)),[...f.querySelectorAll("button,input,select")].at(-1).id])})()'),'[false,false,false,"modelCheck"]');
  // Check model locks the popup fields (one server request at a time) and shows its own Stop check; both are set before the request goes out.
  assert.equal(await run('(()=>{document.getElementById("modelCheck").click();const b=document.querySelector("#modelForm .busyHint");return JSON.stringify([document.getElementById("modelLabel").disabled,document.getElementById("modelCheck").disabled,!b.hidden,!b.querySelector(".busyStop").hidden])})()'),'[true,true,true,true]');
  await until(()=>run('!document.getElementById("modelLabel").disabled&&document.querySelector("#modelForm .busyHint").hidden&&document.getElementById("modelsDialogStatus").textContent.startsWith("Checked 1 model")'),'check model done, popup unlocked');
  // Every field applies on change (like Preferences): the popup stays open, the status says Saved. and the model list is updated.
  await run('(()=>{const l=document.getElementById("modelLabel");l.value="Demo Chat Stay";l.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>run('document.getElementById("modelsDialogStatus").textContent==="Saved. The model list is updated."'),'a field applies on change');
  assert.equal(await run('JSON.stringify([document.getElementById("modelsDialog").open,!document.getElementById("modelForm").hidden,document.getElementById("modelLabel").value])'),'[true,true,"Demo Chat Stay"]');
  assert.equal(await run('window.bridge.call("providers").then(v=>v.providers[0].models["demo-chat"].label)'),'Demo Chat Stay','the change is stored');
  assert.ok(agent.state.models.some(m=>m.id==='demo-server/demo-chat'&&m.label==='Demo Chat Stay'),'the change updates the model list');
  // A value that is not valid is not saved: the field goes back to the saved value and its message is shown.
  await run('(()=>{const c=document.getElementById("modelContext");c.value="100";c.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>run('(()=>{const s=document.getElementById("modelsDialogStatus");return s.textContent==="The context size must be a whole number from 4096 to 2,000,000."&&s.classList.contains("error")})()'),'a bad value shows its message');
  assert.equal(await run('document.getElementById("modelContext").value'),'32768');
  assert.equal(await run('window.bridge.call("providers").then(v=>v.providers[0].models["demo-chat"].context)'),32768,'a bad value is not saved');
  // A name still being typed when the popup closes is saved too.
  await run('document.getElementById("modelLabel").value="Demo Chat Renamed"');
  await click('modelsDialogClose');
  await until(()=>agent.state.models.some(m=>m.id==='demo-server/demo-chat'&&m.label==='Demo Chat Renamed'),'renamed model listed');
  // The model panel draws only while it is open, so draw it by hand here.
  await until(async()=>!await dialogOpen()&&await run('document.getElementById("modelForm").hidden&&(renderModels(),document.getElementById("models").textContent.includes("Demo Chat Renamed"))'),'popup closed, new name in the picker');
  assert.equal(await run('window.bridge.call("providers").then(v=>JSON.stringify(v.providers[0].models["demo-chat"]))'),'{"label":"Demo Chat Renamed","context":32768}','only the changed value is added');
  // Use this model: the row switch turns one model off (preferences.json); the server keeps it. An off model leaves the picker and the Chat list on Use models for.
  // A real mouse click (Chromium input), so the button gets the focus as it does for the user.
  const mouseClick=async q=>{
    const [x,y]=JSON.parse(await run('(()=>{const e=document.querySelector('+JSON.stringify(q)+');e.scrollIntoView({block:"nearest"});const b=e.getBoundingClientRect();return JSON.stringify([Math.round(b.x+b.width/2),Math.round(b.y+b.height/2)]);})()'));
    for(const type of ['mouseDown','mouseUp'])win.webContents.sendInputEvent({type,x,y,button:'left',clickCount:1});
  };
  await mouseClick('[data-switch="demo-server/demo-chat"]');
  await until(()=>agent.state.picker.models.join()==='demo-server/demo-chat','the switch turns the model off');
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'preferences.json'),'utf8')).picker.models,['demo-server/demo-chat'],'the off model is saved');
  await until(()=>run('document.querySelector("[data-switch=\'demo-server/demo-chat\']").getAttribute("aria-checked")==="false"&&(renderModels(),!document.querySelector("#models button[data-model=\'demo-server/demo-chat\']"))&&(renderRoles(),![...document.getElementById("roleChat").options].some(o=>o.value==="demo-server/demo-chat"))'),'the picker and the Chat list leave the off model out');
  assert.equal(await run('window.bridge.call("providers").then(v=>!!v.providers[0].models["demo-chat"]&&!v.providers[0].models["demo-chat"].hidden)'),true,'the server entry is not changed');
  await mouseClick('[data-switch="demo-server/demo-chat"]');
  await until(()=>agent.state.picker.models.length===0&&run('document.querySelector("[data-switch=\'demo-server/demo-chat\']").getAttribute("aria-checked")==="true"'),'the switch turns the model on again');
  // A long list (40 more rows): a switch click changes only the switch, so the page does not move. Before, every click drew the list again and the page jumped up.
  {
    agent.state.models.push(...Array.from({length:40},(_,i)=>({id:'demo-server/x'+i,provider:'demo-server',remoteId:'x'+i,label:'Extra '+i,images:false})));agent.push();
    await until(()=>run('!!document.querySelector("[data-switch=\'demo-server/x38\']")'),'40 more model rows');
    const q='[data-switch="demo-server/x38"]',where='JSON.stringify([document.getElementById("settingsPages").scrollTop,document.activeElement?.dataset.switch,document.querySelector('+JSON.stringify(q)+').dataset.mark])';
    const top=await run('(()=>{const s=document.querySelector('+JSON.stringify(q)+');s.dataset.mark="same";s.scrollIntoView({block:"center"});return document.getElementById("settingsPages").scrollTop;})()');
    assert.ok(top>0,'the switch is below the top of the page');
    await mouseClick(q);
    await until(()=>agent.state.picker.models.join()==='demo-server/x38'&&run('document.querySelector('+JSON.stringify(q)+').getAttribute("aria-checked")==="false"'),'the long-list switch turns the model off');
    await new Promise(r=>setTimeout(r,150));
    assert.equal(await run(where),JSON.stringify([top,'demo-server/x38','same']),'a switch click keeps the row, the scroll position and the focus');
    // A full redraw (for example a new model list) also keeps the page and the focus.
    await run('providerSignature="";renderProviders()');
    assert.equal(await run(where.replace(',document.querySelector('+JSON.stringify(q)+').dataset.mark','')),JSON.stringify([top,'demo-server/x38']),'a redraw keeps the scroll position and the focus');
    await run('window.bridge.call("setPicker",{models:[]})');
    agent.state.models=agent.state.models.filter(m=>!m.id.startsWith('demo-server/x'));agent.push();
    await until(()=>agent.state.picker.models.length===0&&run('!document.querySelector("[data-switch=\'demo-server/x0\']")'),'extra rows removed');
  }
  // The active model is switched off: the chat moves to the first model that is on (A to Z) and says so; the off model leaves the picker.
  const active=JSON.stringify(agent.state.model);
  await run('window.bridge.call("setPicker",{models:['+active+']})');
  await until(()=>agent.state.model!==JSON.parse(active)&&agent.state.notice.startsWith('The chat model ')&&agent.state.notice.endsWith(' now.'),'the chat moves to a model that is on, with a note');
  assert.equal(await run('(renderModels(),!document.querySelector("#models button[data-model="+JSON.stringify('+active+')+"]"))'),true,'an off active model leaves the picker');
  assert.match(await run('window.bridge.call("model",{id:'+active+'}).then(()=>"chosen",e=>String(e?.message??e))'),/This model is off/);
  await run('window.bridge.call("setPicker",{models:[]})');
  await until(()=>agent.state.picker.models.length===0,'off list cleared');
  await run('window.bridge.call("model",{id:'+active+'})');
  await until(()=>agent.state.model===JSON.parse(active),'the first model is back');
  // Choose models (P3): the catalog server lists 1,000 models. "Get models" is pressed by hand; nothing is saved until Save choice, and a chosen server makes no listing call.
  const setValue=(id,v)=>run('(()=>{const e=document.getElementById('+JSON.stringify(id)+');e.value='+JSON.stringify(v)+';e.dispatchEvent(new Event("input",{bubbles:true}));})()');
  const catalogCalls=()=>demoRequests.filter(x=>x.includes(':11436/')).length;
  assert.equal(await run('document.querySelector("#providerList [data-group=demo-catalog] .groupEmpty")?.textContent.includes("No models yet.")'),true,'an empty group offers Choose models');
  await queryClick('#providerList [data-group=demo-catalog] [data-action=choose]');
  await until(()=>run('document.getElementById("modelsDialog").open&&!document.getElementById("modelChecklist").hidden&&!!document.getElementById("getModels")&&document.getElementById("modelsDialogTitle").textContent==="Choose models"'),'choose models popup');
  assert.equal(await run('window.bridge.call("providers").then(v=>v.providers.find(p=>p.id==="demo-catalog").modelMode)'),'chosen');
  assert.equal(catalogCalls(),0,'a chosen server made no listing call, and opening Choose models sent nothing');
  await click('getModels');
  await until(()=>run('!!document.getElementById("checklistCounts")&&document.getElementById("checklistCounts").textContent.startsWith("1000 found")'),'checklist with 1000 models');
  assert.equal(await run('document.getElementById("checklistCounts").textContent.includes(" 0 chosen")&&document.getElementById("checklistRows").querySelectorAll("input").length===200&&!!document.getElementById("checklistMore")'),true);
  // A real click focuses the box first. A tick must not rebuild the list: removing the focused box makes Chromium scroll the list to the top.
  const tick=JSON.parse(await run('(async()=>{const l=document.getElementById("checklistRows"),c=()=>document.getElementById("checklistCounts").textContent;l.scrollTop=600;const top=l.scrollTop,o=l.getBoundingClientRect();'+
    'const b=[...l.querySelectorAll("input")].find(i=>{const r=i.getBoundingClientRect();return r.top>=o.top&&r.bottom<=o.bottom;});b.focus({preventScroll:true});b.click();await new Promise(r=>setTimeout(r,150));'+
    'const out=[top,l.scrollTop,c().includes(" 1 chosen"),document.activeElement===b];b.click();return JSON.stringify([...out,c().includes(" 0 chosen")]);})()'));
  assert.ok(tick[0]>0,'the list was scrolled');assert.deepEqual(tick.slice(1),[tick[0],true,true,true],'a tick keeps the list scroll and updates the counts');
  // Show more adds rows under the old ones and moves the focus to the first new box; the scroll stays.
  const more=JSON.parse(await run('(async()=>{const l=document.getElementById("checklistRows");l.scrollTop=l.scrollHeight;const top=l.scrollTop,m=document.getElementById("checklistMore");m.focus({preventScroll:true});m.click();await new Promise(r=>setTimeout(r,150));'+
    'const a=document.activeElement;return JSON.stringify([top,l.scrollTop,l.querySelectorAll("input").length,a.type==="checkbox"&&l.contains(a)&&a===l.querySelectorAll("input")[200]]);})()'));
  assert.ok(more[0]>0,'the list was scrolled to Show more');assert.deepEqual(more.slice(1),[more[0],400,true],'Show more keeps the scroll, adds 200 rows and focuses the first new one');
  await setValue('checklistSearch','demo-embed');
  assert.equal(await run('document.getElementById("checklistRows").querySelectorAll("input").length'),0,'the chat filter hides the embedding models');
  await run('document.getElementById("checklistChatOnly").click()');
  assert.equal(await run('document.getElementById("checklistRows").querySelectorAll("input").length>0'),true,'all kinds shown with the filter off');
  await run('document.getElementById("checklistChatOnly").click()');
  await setValue('checklistSearch','demo-whisper-0007');
  assert.equal(await run('(()=>{const r=document.querySelectorAll("#checklistRows label");return r.length===1&&r[0].querySelector(".kindPill").textContent})()'),'Speech-to-text','the filter shows speech-to-text models with their type');
  await setValue('checklistSearch','demo-chat');
  await run('document.querySelector("#checklistRows input").click()');
  await setValue('checklistSearch','demo-model-0001');
  await run('document.querySelector("#checklistRows input").click()');
  await setValue('checklistSearch','demo-model-0002');
  await run('document.querySelector("#checklistRows input").click()');
  assert.equal(await run('document.getElementById("checklistCounts").textContent.includes(" 3 chosen")'),true);
  // Add by name shows the guessed type before anything is added.
  await setValue('checklistName','my-transcribe');
  assert.equal(await run('document.getElementById("checklistKindNote").textContent'),'Type: Speech-to-text (guessed from the name and API format). Change it here if it is wrong.');
  await setValue('checklistName','');
  await screen('prefs-models-checklist');
  await click('checklistSave');
  await until(()=>agent.state.models.some(m=>m.id==='demo-catalog/demo-chat')&&agent.state.models.some(m=>m.id==='demo-catalog/demo-model-0001')&&!agent.state.authBusy,'the picker shows the chosen models');
  assert.equal(agent.state.models.filter(m=>m.provider==='demo-catalog').length,3);
  await until(async()=>!await dialogOpen()&&await run('document.getElementById("modelChecklist").hidden'),'popup closed after Save choice');
  const calls=catalogCalls();
  await run('window.bridge.call("refresh")');
  assert.equal(catalogCalls(),calls,'Refresh made no listing call for the chosen server');
  // Check (P4) from the group menu: one model works, one is not deployed, one does not take this API format. Only our own labels are shown.
  await queryClick('#providerList [data-group=demo-catalog] [data-action=check]');
  await until(()=>run('document.querySelectorAll("#providerList [data-group=demo-catalog] .checkPill:not(.none)").length===3'),'three check results');
  assert.equal(await run('JSON.stringify([...document.querySelectorAll("#providerList [data-group=demo-catalog] .modelRow")].map(r=>[r.querySelector(".modelName").firstChild.textContent,r.querySelector(".checkPill").textContent]).sort())'),JSON.stringify([['Demo Chat','Works'],['demo-model-0001','Not found on this server (not deployed?)'],['demo-model-0002','This model does not take this API format']].map(([a,b])=>[a==='Demo Chat'?'demo-chat':a,b]).sort()));
  await until(()=>run('document.querySelector("#providerList [data-group=demo-catalog] .providerResult")?.textContent.includes("Checked 3 models: 1 works, 2 need attention.")'),'check summary in the group');
  assert.equal(await run('JSON.stringify([document.activeElement.dataset.key,document.querySelector("#providerList [data-group=demo-catalog] .menu").hidden,document.getElementById("providerStatus").textContent.startsWith("Demo catalog: Checked 3 models")])'),'["menu:demo-catalog",true,true]','Check closes the menu, keeps the focus on its button and is announced once');
  assert.doesNotMatch(await run('document.querySelector("#providerList [data-group=demo-catalog]").innerText'),/DeploymentNotFound|does not exist|chatCompletion/);
  // Model picker, second part with a server that has models: hide it, then Manage opens Preferences, Models, on that server.
  await click('close');
  await click('model');
  await until(async()=>(await groupIds())==='chatgpt,demo-server,demo-catalog'&&await run('document.querySelectorAll("#models [data-group=demo-catalog] button[data-model]").length===3'),'the server group lists its three models');
  await run('document.querySelector("#models [data-tick=demo-catalog]").click()');
  await until(async()=>agent.state.picker.hidden.join()==='demo-catalog'&&(await groupIds())==='chatgpt,demo-server','hiding a server hides its group');
  await pickSearch('demo-chat');
  await until(async()=>(await pickButtons())==='demo-server/demo-chat',"search skips a hidden server's models");
  await pickSearch('');
  await run('document.querySelector("#models details.pickHidden").open=true');
  await run('document.querySelector("#models details.pickHidden [data-tick=demo-catalog]").click()');
  await until(async()=>agent.state.picker.hidden.length===0&&(await groupIds())==='chatgpt,demo-server,demo-catalog','the server is shown again');
  await run('document.querySelector("#models [data-manage=demo-catalog]").click()');
  await until(()=>run('document.querySelector("#panel").open&&document.querySelector("#panel").dataset.view==="settings"&&!document.querySelector("#sec-models").hidden&&document.activeElement?.closest("[data-group]")?.dataset.group==="demo-catalog"'),'Manage opens Preferences, Models, on that server');
  // Add model by URL: it opens in the popup (never inside a server group); the format and the host are shown before anything is saved; an unknown path is refused; no request is sent.
  await click('addByURL');
  await until(async()=>await dialogOpen()&&await run('!document.getElementById("urlForm").hidden'),'URL form');
  assert.equal(await run('JSON.stringify([document.getElementById("modelsDialog").contains(document.getElementById("urlForm")),!!document.querySelector("#providerSettings form"),document.getElementById("modelsDialogTitle").textContent])'),'[true,false,"One model by URL"]','the URL form is in the popup, not in the list');
  await setValue('urlAddress','https://r-smoke.openai.azure.com/openai/v1/embeddings');
  await click('urlCheck');
  await until(()=>run('document.getElementById("urlPreview").textContent.includes("known API path")&&document.getElementById("urlAdd").disabled'),'unknown path refused');
  await setValue('urlAddress','https://r-smoke.openai.azure.com/openai/deployments/dep-1/chat/completions?api-version=2024-10-21');
  await click('urlCheck');
  await until(()=>run('document.getElementById("urlPreview").textContent.includes("Chat Completions")&&document.getElementById("urlPreview").textContent.includes("r-smoke.openai.azure.com")&&!document.getElementById("urlAdd").disabled'),'format and host shown');
  assert.equal(await run('document.getElementById("urlName").value'),'dep-1');
  assert.equal(await run('JSON.stringify([document.getElementById("urlKindNote").textContent,[...document.getElementById("urlKind").options].map(o=>o.value).join(",")])'),
    JSON.stringify(['Type: Chat (guessed from the name and API format). Change it here if it is wrong.',',chat,stt']),'the guessed type and the allowed types');
  await click('urlAdd');
  await until(()=>run('window.bridge.call("providers").then(v=>v.providers.some(p=>p.resource==="r-smoke"&&p.models["dep-1"]&&p.modelMode==="chosen"))'),'model added to a new Azure server');
  assert.equal(demoRequests.some(x=>x.includes('azure')),false,'adding by URL sent no request to the new host');
  for(const id of ['r-smoke-openai-azure-com','demo-catalog'])await run('window.bridge.call("removeProvider",{id:'+JSON.stringify(id)+'})');
  await run('loadProviders()');
  await until(async()=>!await dialogOpen()&&await run('document.getElementById("urlForm").hidden&&document.getElementById("modelChecklist").hidden&&[...document.querySelectorAll("#providerList .serverGroup")].map(g=>g.dataset.group).join()==="chatgpt,demo-server,demo-speech"'),'back to the list');
  // New server: type tiles first; the two key-only cloud types have a fixed address. Closing the popup saves nothing.
  await click('addProvider');
  await until(async()=>await dialogOpen()&&await run('!!document.getElementById("providerKind")'),'new server popup');
  assert.equal(await run('[...document.querySelectorAll("#providerKind [data-preset]")].map(t=>t.dataset.preset).join()'),'openai,anthropic,gemini,azure,openrouter,groq,deepgram,ollama,lmstudio,llamacpp,vllm,litellm,other');
  await queryClick('#providerKind [data-preset=anthropic]');
  await click('providerNext');
  await until(()=>run('!!document.getElementById("providerURL")'),'new server, step 2');
  assert.equal(await run('JSON.stringify([document.getElementById("providerURL").parentElement.hidden,document.getElementById("providerLabel").value,document.querySelector("#providerForm .providerNote").textContent.includes("api.anthropic.com")])'),'[true,"Anthropic",true]');
  await screen('prefs-models-new-server');
  await click('modelsDialogClose');
  await until(async()=>!await dialogOpen()&&await run('document.getElementById("providerForm").hidden'),'new server popup closed');
  assert.equal(await run('window.bridge.call("providers").then(v=>v.providers.map(p=>p.id).join())'),'demo-server,demo-speech','closing the new server popup saved nothing');
  await screen('prefs-models');
  // Compact context at and Screen capture rate apply on change; there is no Save button. A wrong number is not saved.
  assert.equal(await run('JSON.stringify(["save","settingsFooter","saveStatus"].filter(id=>document.getElementById(id)))'),'[]','the Save button is gone');
  const change=(id,v)=>run('(()=>{const e=document.getElementById('+JSON.stringify(id)+');e.value='+JSON.stringify(v)+';e.dispatchEvent(new Event("change",{bubbles:true}));})()');
  const threshold=await run('document.querySelector("#threshold").value');
  await change('threshold','5000');
  await until(()=>agent.state.threshold===5000,'threshold saved on change');
  await until(()=>run('document.querySelector("#contextStatus").textContent==="Saved."'),'saved note');
  await change('threshold','100');
  await until(()=>run('document.querySelector("#contextStatus").textContent.includes("4,000")'),'range check');
  assert.equal(agent.state.threshold,5000,'a wrong number is not saved');
  // Enter in the box saves the value and does not send the form (a real key; the value set by script fires no change, so this is the submit path).
  await run('(()=>{const t=document.getElementById("threshold");t.value="6000";t.focus();})()');
  win.webContents.focus();
  for(const [type,keyCode] of [['keyDown','Enter'],['char','\r'],['keyUp','Enter']])win.webContents.sendInputEvent({type,keyCode});
  await until(()=>agent.state.threshold===6000,'Enter saves the threshold');
  assert.equal(await run('document.getElementById("panel").open&&!document.getElementById("sec-models").hidden&&location.search===""'),true,'Enter keeps Preferences open on Models');
  await change('threshold',threshold);
  await until(()=>agent.state.threshold===Number(threshold),'threshold restored');
  const fps=String(agent.state.fps),fps2=await run('[...document.querySelectorAll("#fps option")].map(o=>o.value).find(v=>v!=='+JSON.stringify(fps)+')');
  await change('fps',fps2);
  await until(()=>String(agent.state.fps)===fps2&&agent.state.threshold===Number(threshold),'capture rate saved on change; the context size is kept');
  await until(()=>run('document.querySelector("#fpsStatus").textContent==="Saved."'),'capture rate saved note');
  await change('fps',fps);
  await until(()=>String(agent.state.fps)===fps,'capture rate restored');
  // Use models for (Phase 1): one page to choose a model per job. The moved controls keep their ids; the old places are gone.
  await tab('roles');
  assert.equal(await sections(),'sec-roles');
  assert.equal(await run('JSON.stringify([["roleChat","roleChips","sttSelect","spokenReplies","liveModelSelect","liveVoice","liveTranscribe","liveDelegateHelp","liveEcho","liveLimit"].filter(id=>!document.querySelector("#sec-roles #"+id)),["liveProvider","chooseModel","modelSettings","liveBackend"].filter(id=>document.getElementById(id))])'),'[[],[]]');
  assert.equal(await run('["sttSelect","liveModelSelect","liveEcho"].map(id=>document.querySelector("label[for="+id+"]").textContent).join("|")'),'Speech-to-text|Live voice model|Microphone during replies');
  assert.equal(await run('[...document.querySelectorAll("#liveEcho option")].map(o=>o.textContent).join("|")'),'Muted while it speaks (speakers)|Always open (headset)');
  await until(()=>run('(()=>{const c=document.getElementById("roleChips").textContent;return c.includes("Chat: ready")&&c.includes("Speech-to-text: on this PC")&&c.includes("Live: ready")})()'),'status chips');
  await until(async()=>await run('JSON.stringify([...document.getElementById("roleChat").options].map(o=>o.value))')===JSON.stringify(agent.state.models.map(m=>m.id)),'the Chat list has the chat models only');
  assert.equal(await run('[...document.getElementById("roleChat").options].some(o=>o.value.includes("demo-transcribe"))'),false);
  assert.equal(await run('document.getElementById("roleChat").value'),agent.state.model);
  const chatBefore=agent.state.model;
  await run('(()=>{const s=document.getElementById("roleChat");s.value="demo-server/demo-chat";s.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>agent.state.model==='demo-server/demo-chat','Chat model chosen in Use models for');
  await until(()=>run('!document.getElementById("roleChat").disabled'),'the Chat list is usable again after a change (no Save needed)');
  await run('(()=>{const s=document.getElementById("roleChat");s.value='+JSON.stringify(chatBefore)+';s.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>agent.state.model===chatBefore,'Chat model restored');
  await until(()=>run('!document.getElementById("roleChat").disabled'),'the Chat list is usable again after the second change');
  // Use this model: the chosen Live voice model switched off is never shown (not in the list; there is no Other…); the empty choice is selected and the page says why.
  const liveNow=agent.state.liveOptions.find(o=>o.id===agent.state.livePrefs.provider),liveId=liveNow.id+'/'+liveNow.model;
  await run('window.bridge.call("setPicker",{models:['+JSON.stringify(liveId)+']})');
  await until(()=>run('(renderLive(),renderRoles(),(()=>{const s=document.getElementById("liveModelSelect");return s.value===""&&![...s.options].some(o=>o.value==='+JSON.stringify(liveNow.id+'\n'+liveNow.model)+')&&!document.getElementById("liveModelOther")&&document.getElementById("liveChoices").hidden'+
    '&&document.getElementById("liveModel").textContent.startsWith("Live voice model "+'+JSON.stringify(liveNow.model)+'+" is off, so Live cannot start.")&&document.getElementById("roleChips").textContent.includes("Live: model "+'+JSON.stringify(liveNow.model)+'+" is off")})())'),'an off Live voice model is not shown; the page says why');
  await run('window.bridge.call("setPicker",{models:[]})');
  await until(()=>agent.state.picker.models.length===0&&!agent.state.liveOptions.some(o=>o.modelOff),'Live voice model on again');
  await screen('prefs-roles');
  await tab('voice');
  assert.equal(await sections(),'sec-voice');
  await until(()=>run('Array.from(document.querySelector("#voiceLanguage").options).some(o=>o.value==="en")'),'bundled local languages in settings');
  await run('(()=>{let s=document.querySelector("#voiceLanguage");s.value="en";s.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>agent.state.voiceLanguage==='en','pinned voice language');
  // Speech-to-text (Phase 2): the old speech server form is gone; the select on Use models for lists Whisper and the speech-to-text models of the servers.
  assert.equal(await run('["addStt","sttList","sttForm","sttProvider"].filter(id=>document.getElementById(id)).join()'),'');
  // In the migrated profile the old demo server is an Other server, which has a transcription API, so its speech-to-text model is a choice too.
  const sttChoices='whisper=Whisper base · on this PC,'+(process.argv.includes('--migrated')?'demo-server/demo-transcribe=demo-transcribe · Demo server,':'')+'demo-speech/demo-whisper=demo-whisper · Demo speech server';
  await until(async()=>await run('[...document.getElementById("sttSelect").options].map(o=>o.value+"="+o.textContent).join()')===sttChoices,'speech select lists the demo speech model');
  assert.equal(await run('document.getElementById("sttSelect").value==="whisper"&&document.getElementById("sttNote").textContent.includes("microphone audio")&&document.getElementById("sttNote").textContent.includes("Not used by Live")&&document.getElementById("sttServersLink").textContent'),'Add a speech-to-text model under Models & servers');
  // A MAI-Transcribe model cannot be used yet: it is listed but disabled, with "(not supported yet)". The demo servers have none, so it is added to the page's list for one draw.
  assert.equal(await run('(()=>{const keep=providerData.sttModels;providerData.sttModels=[...keep,{id:"demo-speech/MAI-Transcribe-2",label:"MAI-Transcribe-2 · Demo speech server"}];renderSttSelect();const o=[...document.getElementById("sttSelect").options].at(-1),r=JSON.stringify([o.textContent,o.disabled,document.getElementById("sttSelect").value]);providerData.sttModels=keep;renderSttSelect();return r;})()'),
    '["MAI-Transcribe-2 · Demo speech server (not supported yet)",true,"whisper"]');
  await run('(()=>{const s=document.getElementById("sttSelect");s.value="demo-speech/demo-whisper";s.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>agent.state.sttProvider==='demo-speech/demo-whisper','speech-to-text model chosen');
  // Check model on a speech-to-text model sends half a second of silence (the demo server answers offline).
  await click('sttServersLink');
  await until(()=>run('!document.getElementById("sec-models").hidden&&!!document.querySelector("#providerList [data-model=\'demo-speech/demo-whisper\'] .kindPill")'),'the link opens Models & servers');
  assert.equal(await run('(()=>{const r=document.querySelector("#providerList [data-model=\'demo-speech/demo-whisper\']");return JSON.stringify([r.querySelector(".kindPill").textContent,r.querySelector(".modelName small").textContent.includes("Audio transcriptions")])})()'),'["Speech-to-text",true]');
  await run('window.bridge.call("checkModels",{id:"demo-speech",models:["demo-whisper"]})');
  await until(()=>run('document.querySelector("#providerList [data-model=\'demo-speech/demo-whisper\'] .checkPill")?.textContent==="Works"'),'speech-to-text model check');
  // Use this model: off models are never shown. The chosen speech-to-text model switched off leaves the list; the empty choice is selected with a warning
  // (#sttStatus and a chip); it is not changed to Whisper and cannot be chosen again.
  await queryClick('[data-switch="demo-speech/demo-whisper"]');
  await until(()=>agent.state.picker.models.includes('demo-speech/demo-whisper'),'speech-to-text model switched off');
  await until(()=>run('(renderSttSelect(),renderRoles(),(()=>{const s=document.getElementById("sttSelect");return ![...s.options].some(o=>o.value==="demo-speech/demo-whisper")&&s.value===""&&s.selectedOptions[0].textContent==="Choose a speech-to-text model"&&[...s.options].some(o=>o.value==="whisper")})()&&document.getElementById("sttStatus").textContent==="demo-whisper · Demo speech server is off. Switch it on under Models & servers, or choose another speech-to-text model."&&document.getElementById("roleChips").textContent.includes("Speech-to-text: demo-whisper · Demo speech server is off"))'),'the off speech-to-text model is marked');
  assert.equal(agent.state.sttProvider,'demo-speech/demo-whisper','no silent switch to Whisper');
  assert.match(await run('window.bridge.call("setSttProvider",{id:"demo-speech/demo-whisper"}).then(()=>"chosen",e=>String(e?.message??e))'),/model is off/);
  await queryClick('[data-switch="demo-speech/demo-whisper"]');
  await until(()=>!agent.state.picker.models.includes('demo-speech/demo-whisper'),'speech-to-text model on again');
  // Model settings of a speech-to-text model (Phase 3): only Type, API format and Language; the chat fields are hidden.
  await queryClick('#providerList [data-model="demo-speech/demo-whisper"] .modelEditButton');
  await until(()=>run('document.getElementById("modelsDialog").open&&!document.getElementById("modelForm").hidden&&!!document.getElementById("modelChatFields")'),'speech-to-text model settings');
  assert.equal(await run('JSON.stringify([document.getElementById("modelChatFields").hidden,!!document.getElementById("modelLanguage").closest("[hidden]"),!!document.getElementById("modelKind").closest("[hidden]")])'),'[true,false,false]');
  await click('modelsDialogClose');
  await until(async()=>!await dialogOpen(),'speech-to-text model settings closed');
  await run('(()=>{const s=document.getElementById("sttSelect");s.value="whisper";s.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>agent.state.sttProvider==='whisper','back to Whisper');
  // On this PC (Phase 3): Whisper base is built in; Whisper large-v3-turbo is the one opt-in download. The demo serves a small fake file offline with its own pin,
  // so the real size and SHA-256 checks and the rename run. Turbo is a Speech-to-text choice only after the check; Delete goes back to base.
  const localRows='JSON.stringify([...document.querySelectorAll("#localModelList .modelRow")].map(r=>[r.querySelector(".modelName").firstChild.textContent,r.querySelector(".kindPill").textContent,r.querySelector("button")?.textContent??r.querySelector(".checkPill")?.textContent??null]))';
  await until(async()=>await run(localRows)==='[["Whisper base","Speech-to-text","Installed"],["Whisper large-v3-turbo","Speech-to-text","Download 8 MB"],["Windows voices","Read aloud",null]]','On this PC card');
  assert.equal(await run('[...document.getElementById("sttSelect").options].some(o=>o.value==="whisper:large-v3-turbo")||document.getElementById("sttLocalHint").hidden'),false,'turbo is not a choice yet; the hint shows');
  assert.match(await run('window.bridge.call("setSttProvider",{id:"whisper:large-v3-turbo"}).then(()=>"chosen",e=>String(e?.message??e))'),/Download Whisper large-v3-turbo/);
  await queryClick('#localModelList [data-key="local:download"]');
  await until(()=>run('!!document.querySelector("#localModelList progress")&&!!document.querySelector("#localModelList [data-key=\'local:cancel\']")'),'download progress and Cancel');
  await until(()=>run('document.getElementById("localModelStatus").textContent.startsWith("Downloaded and checked")'),'downloaded and checked');
  assert.deepEqual(readdirSync(join(dir,'models','whisper')).sort(),['ggml-large-v3-turbo-q5_0.bin','ggml-large-v3-turbo-q5_0.bin.verified.json'],'the file is in the profile, no .part');
  assert.equal(await run('[...document.getElementById("sttSelect").options].find(o=>o.value==="whisper:large-v3-turbo")?.textContent+"|"+document.getElementById("sttLocalHint").hidden'),'Whisper large-v3-turbo · on this PC|true');
  await run('(()=>{const s=document.getElementById("sttSelect");s.value="whisper:large-v3-turbo";s.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await until(()=>agent.state.sttProvider==='whisper:large-v3-turbo','turbo chosen');
  await until(()=>run('document.getElementById("roleChips").textContent.includes("Speech-to-text: on this PC (turbo)")'),'turbo status chip');
  await queryClick('#localModelList [data-key="local:delete"]');
  await queryClick('#localModelList [data-key="local:sure"]');
  await until(()=>agent.state.sttProvider==='whisper'&&!existsSync(join(dir,'models','whisper','ggml-large-v3-turbo-q5_0.bin')),'delete goes back to base');
  await until(()=>run('document.getElementById("roleChips").textContent.includes("Speech-to-text: on this PC (base)")&&document.getElementById("localModelStatus").textContent.startsWith("Deleted")'),'base status chip');
  assert.ok(readFileSync(join(dir,'diagnostics.jsonl'),'utf8').includes('"stage":"model-download","phase":"done"'),'content-free download rows');
  await tab('voice');
  await screen('prefs-voice');
  await tab('desktop');
  assert.equal(await sections(),'sec-desktop');
  assert.equal(await run('!document.querySelector("#fps").closest("[hidden]")&&!document.querySelector("#toolSafety").closest("[hidden]")'),true);
  // #18: "Start desktop steps early" is off by default; turning it on is saved. It stays on, so the demo desktop batch below streams its steps.
  assert.equal(await run('(()=>{const s=document.getElementById("streamSteps");return !!s&&!s.closest("[hidden]")&&s.checked===false&&document.getElementById("streamStepsHelp").textContent.includes("before the model finishes")})()'),true);
  assert.equal(agent.state.streamSteps,false);
  await queryClick('#streamSteps');
  await until(()=>agent.state.streamSteps===true,'early desktop steps turned on');
  assert.equal(JSON.parse(readFileSync(agent.settingsPath,'utf8')).streamSteps,true);
  await until(()=>run('document.getElementById("streamSteps").checked'),'toggle shows the saved value');
  // Blue screen border: on by default (nothing saved). Smoke has no overlay windows; main still tracks the mode (app/overlay.mjs).
  assert.equal(await run('(()=>{const s=document.getElementById("screenGlow");return !!s&&!s.closest("[hidden]")&&s.checked===true&&document.getElementById("screenGlowHelp").textContent.includes("do not show it")})()'),true);
  assert.equal(agent.state.screenGlow,true);
  assert.equal(glow().mode,'off');
  agent.setActing(true);
  await until(()=>glow().mode==='act','the border is strong while a batch runs');
  agent.restoreCursor();
  await until(()=>glow().mode==='off'&&agent.state.acting===false,'the border goes away after the batch');
  await queryClick('#screenGlow');
  await until(()=>agent.state.screenGlow===false&&JSON.parse(readFileSync(agent.settingsPath,'utf8')).screenGlow===false,'border turned off and saved');
  agent.setActing(true);
  assert.equal(glow().mode,'off','no border while the preference is off');
  agent.restoreCursor();
  await queryClick('#screenGlow');
  await until(()=>agent.state.screenGlow===true&&!('screenGlow' in JSON.parse(readFileSync(agent.settingsPath,'utf8'))),'border on again');
  await screen('prefs-desktop');
  // MCP server (Preferences → MCP server): off by default. Port, key and On apply on change; a real MCP client lists the models and runs
  // one job on the demo, which is a normal chat named "mcp: …" and does not open; then the chat is deleted and the server is turned off.
  await tab('mcp');
  assert.equal(await sections(),'sec-mcp');
  const mcpStatus=()=>run('document.getElementById("mcpStatus").textContent');
  assert.equal(await run('(()=>{const $=id=>document.getElementById(id);return [$("mcpOn").checked,$("mcpHost").value,$("mcpPort").value,$("mcpMaxJobs").value,$("mcpModel").value,$("mcpCopyKey").disabled,$("mcpNetworkWarning").hidden].join()})()'),'false,127.0.0.1,7777,2,,true,true');
  assert.equal(await mcpStatus(),'Off. Make a key first.');
  assert.equal(existsSync(join(dir,'mcp.json')),false,'nothing is saved before a change');
  const {createServer:netServer}=await import('node:net');
  const freePort=await new Promise((resolve,reject)=>{const s=netServer();s.once('error',reject);s.listen(0,'127.0.0.1',()=>{const {port}=s.address();s.close(()=>resolve(port));});});
  const setPort=v=>run('(()=>{const p=document.getElementById("mcpPort");p.value='+JSON.stringify(String(v))+';p.dispatchEvent(new Event("change",{bubbles:true}));})()');
  await setPort(80);
  await until(()=>run('document.getElementById("mcpSaveStatus").textContent.includes("1024 to 65535")'),'a bad port is not saved');
  await setPort(freePort);
  await until(()=>agent.state.mcp.port===freePort&&run('document.getElementById("mcpSaveStatus").textContent==="Saved."'),'port saved');
  assert.deepEqual(JSON.parse(readFileSync(join(dir,'mcp.json'),'utf8')),{enabled:false,host:'127.0.0.1',port:freePort,maxJobs:2,defaultModel:null});
  await click('mcpNewKey');
  await until(()=>agent.state.mcp.hasKey&&run('!document.getElementById("mcpCopyKey").disabled&&document.getElementById("mcpKeyConfirm").hidden'),'first key made without a question');
  await click('mcpNewKey');
  await until(()=>run('!document.getElementById("mcpKeyConfirm").hidden&&document.activeElement.id==="mcpKeyCancel"'),'a second key asks first');
  await click('mcpKeyCancel');
  await until(()=>run('document.getElementById("mcpKeyConfirm").hidden'),'cancel keeps the key');
  await queryClick('#mcpOn');
  const mcpURL='http://127.0.0.1:'+freePort+'/mcp';
  await until(async()=>agent.state.mcp.running&&(await mcpStatus())==='Running at '+mcpURL+' · 0 jobs running','server running');
  assert.equal(JSON.stringify(agent.snapshot()).includes('gb_'),false,'the key never goes to the page');
  const {clipboard:board}=await import('electron'),boardBefore=board.readText();
  let mcpKeyText='';
  try{
    await click('mcpCopyKey');
    await until(()=>board.readText().startsWith('gb_'),'key copied');
    mcpKeyText=board.readText();
    await run('(()=>{const c=document.getElementById("mcpClient");c.value="vscode";c.dispatchEvent(new Event("change",{bubbles:true}));})()');
    await click('mcpCopyConfig');
    await until(()=>board.readText().includes('"type": "http"'),'app setup copied');
    const setup=JSON.parse(board.readText()).servers.glidebridge;
    assert.deepEqual(setup,{type:'http',url:mcpURL,headers:{Authorization:'Bearer '+mcpKeyText}});
  }finally{board.writeText(boardBefore);}
  await screen('prefs-mcp');
  const {Client}=await import('@modelcontextprotocol/sdk/client/index.js');
  const {StreamableHTTPClientTransport}=await import('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const mcpClient=new Client({name:'glidebridge-smoke',version:'1.0.0'});
  await mcpClient.connect(new StreamableHTTPClientTransport(new URL(mcpURL),{requestInit:{headers:{Authorization:'Bearer '+mcpKeyText}}}));
  try{
    const listed=(await mcpClient.callTool({name:'list_models',arguments:{}})).structuredContent.models;
    assert.ok(listed.some(m=>m.id==='demo-vision'&&m.default),'the chat model is the default');
    const openChat=agent.state.sessionId;
    const job=(await mcpClient.callTool({name:'ask',arguments:{text:'Summarize the sample notes'}})).structuredContent;
    assert.equal(job.status,'done');assert.match(job.reply,/offline demo/);
    assert.equal(agent.state.sessionId,openChat,'the open chat stays open');
    await until(()=>agent.state.sessions.some(e=>e.id===job.session_id&&/^mcp: /.test(e.label)),'the job is a chat named mcp: …');
    assert.equal(agent.messages.some(m=>m.text==='Summarize the sample notes'),false,'the window chat did not get the job');
    // The busy dot of a chat with an MCP job (drawn from state.mcp.busy; set here for a moment, then put back).
    assert.equal(await run('(()=>{const keep=state.mcp;state.mcp={...keep,busy:['+JSON.stringify(job.session_id)+']};sessionSignature="";renderSessions();const dot=document.querySelector(\'#sessionList [data-session-id='+JSON.stringify(job.session_id)+'] .mcpBusy\');const r=dot?dot.getAttribute("aria-label"):null;state.mcp=keep;sessionSignature="";renderSessions();return r+","+document.querySelectorAll("#sessionList .mcpBusy").length})()'),'MCP job running,0');
    assert.equal((await mcpClient.callTool({name:'delete_session',arguments:{session_id:job.session_id}})).structuredContent.deleted,true);
    await until(()=>!agent.state.sessions.some(e=>e.id===job.session_id),'the MCP chat is deleted');
  }finally{await mcpClient.close();}
  assert.match(readFileSync(join(dir,'diagnostics.jsonl'),'utf8'),/"stage":"mcp"[^\n]*"tool":"ask"/);
  assert.doesNotMatch(readFileSync(join(dir,'diagnostics.jsonl'),'utf8'),new RegExp(mcpKeyText.slice(3,20).replace(/[-]/g,'\\-')+'|Summarize the sample'));
  await queryClick('#mcpOn');
  await until(async()=>!agent.state.mcp.running&&(await mcpStatus())==='Off','server off');
  assert.equal(JSON.parse(readFileSync(join(dir,'mcp.json'),'utf8')).enabled,false);
  await tab('privacy');
  assert.equal(await sections(),'sec-privacy');
  await click('openLog');
  await until(()=>run('document.querySelector("#traceStatus").textContent==="Off"&&!document.querySelector("#traceOn").checked&&document.querySelector("#traceOpen").disabled'),'trace defaults off');
  await queryClick('#traceOn');
  await until(()=>agent.snapshot().trace.on,'local tracing starts only after user action');
  assert.equal(JSON.parse(readFileSync(agent.settingsPath,'utf8')).requestTrace,true);
  await until(()=>run('document.querySelector("#traceStatus").textContent.startsWith("On — recording all chats")'),'trace switch shows On');
  await screen('trace');
  assert.match(readFileSync(join(dir,'diagnostics.jsonl'),'utf8'),/app-start/);
  await screen('prefs-privacy');
  assert.equal(await run('localStorage.getItem("gb.prefSection")'),'privacy');
  await click('close');
  await click('preferences');
  assert.equal(await sections(),'sec-privacy','the last section is remembered after close and reopen');
  await click('close');
  await ask('Delegate a file review to a worker.');
  await until(()=>agent.main&&agent.draft?.text.startsWith('I’ll')&&!agent.messages.some(m=>m.role==='assistant')&&
    run('document.querySelector(".assistant .reply")?.textContent?.includes("I’ll")'),'first reply visible while the draft is still streaming');
  await until(()=>agent.pool.size&&agent.activeWorkers()===0&&!agent.main,'worker result');
  assert.equal([...agent.pool.values()][0].status,'done');
  assert.equal(agent.state.skillChips.length,0);
  assert.equal(agent.attachments.chips.length,0);
  assert.equal(agent.history.current.events.find(e=>e.role==='user')?.attachments?.[0].name,'sample-note.md');
  await click('preferences');
  await tab('privacy');
  await queryClick('#traceOn');
  await until(()=>!agent.snapshot().trace.on&&agent.snapshot().trace.hasFile,'trace off keeps the local file');
  assert.equal('requestTrace' in JSON.parse(readFileSync(agent.settingsPath,'utf8')),false);
  const traces=readFileSync(join(dir,'request-trace','request-trace.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(traces.some(r=>r.event==='request'&&r.route==='offline'&&r.chat===agent.sessionId),'request rows carry the chat ID');
  assert.ok(traces.some(r=>r.event==='request'&&r.prefix?.sharedItems>=2));
  assert.ok(traces.some(r=>r.event==='completed'));
  assert.equal(traces[0].event,'trace-start');assert.equal(traces.at(-1).event,'trace-end');
  assert.ok(traces.every(r=>r.period===traces[0].period));
  assert.match(JSON.stringify(traces),/Delegate a file review/,'On records the redacted chat text');
  await click('traceOpen');
  await until(()=>run('!document.querySelector("#traceClear").disabled'),'trace file action idle');
  await click('traceClear');
  await until(()=>run('!document.querySelector("#traceConfirmDelete").closest("#traceClearConfirm").hidden'),'explicit trace deletion confirmation');
  await click('traceConfirmDelete');
  await until(()=>!agent.snapshot().trace.hasFile,'trace cleared locally');
  assert.equal(existsSync(join(dir,'request-trace','request-trace.jsonl')),false);
  await click('close');

  // Tool rows (tool-status): label and length only, visible while the call is written or runs, gone after the turn.
  const toolEvents=[],emitTool=agent.emit;
  agent.emit=e=>{if(e.type==='tool-status')toolEvents.push(e.status);emitTool(e);};
  await run('window.__toolRows=[];window.__toolObserver=new MutationObserver(()=>{const t=document.getElementById("toolStatus");if(!t.hidden)window.__toolRows.push(t.textContent);});'+
    'window.__toolObserver.observe(document.getElementById("toolStatus"),{childList:true,subtree:true,attributes:true});true');
  await ask('Inspect the default local folder without changing files.');
  await until(()=>!agent.main,'default folder inspection');
  agent.emit=emitTool;
  assert.ok(toolEvents.some(s=>s?.calls?.[0]?.label==='PowerShell'&&s.calls[0].phase==='writing'),'a preparing row while the demo writes the call');
  assert.ok(toolEvents.some(s=>s?.calls?.[0]?.phase==='running'),'a running row while the demo tool runs');
  assert.equal(JSON.stringify(toolEvents).includes('Get-ChildItem'),false,'tool rows never carry the command');
  assert.equal(agent.snapshot().toolStatus,null);
  const toolRows=await run('window.__toolObserver.disconnect();window.__toolRows');
  assert.ok(toolRows.some(t=>t.startsWith('ToolPowerShell — preparing…')),'the preparing row was shown: '+JSON.stringify(toolRows));
  await until(()=>run('document.getElementById("toolStatus").hidden'),'tool rows hidden after the turn');
  assert.match(agent.messages.at(-1).text,/simulated workspace/);
  assert.equal(agent.state.sendScreen,false);
  await click('compact');await until(()=>agent.state.compact,'compact window');
  await ask('Select the sample tab.');
  await until(()=>!agent.main,'desktop response');
  assert.match(agent.messages.at(-1).text,/simulated click/);
  assert.ok(seen('Captured once after the ordered steps'));
  assert.ok(seen('sample-2'));
  assert.equal(agent.state.sendScreen,false);
  assert.equal(agent.snapshot().timing.status,'completed');
  assert.ok(Number.isSafeInteger(agent.snapshot().timing.firstDesktopMs));
  assert.ok(Number.isSafeInteger(agent.snapshot().timing.firstViewMs));
  await click('activity');
  await until(()=>run('document.querySelector("#timingMilestones").textContent.includes("First desktop input sent")'),'outcome-neutral desktop timing');
  await screen('timing');
  await click('close');
  await screen('compact');

  assert.equal(agent.snapshot().retainedImages,2);
  await ask('Find a sample public source.');
  await until(()=>!agent.main,'simulated web-search result');
  await until(()=>run('document.querySelector(".messageSources button")?.textContent.includes("Sample source")'),'clickable search citation');
  await until(()=>run('document.querySelector(".assistant .reply .sourceRef")?.getAttribute("aria-label").includes("example.com")'),'clickable inline citation');
  await queryClick('.assistant .reply .sourceRef');
  const allowedSource=agent.messages.at(-1);
  assert.equal(allowedSource.citations[0].url,'https://example.com/');
  // The ask tool: the turn waits for the question card, a click answers it inside the same turn.
  await ask('Ask me a sample question.');
  await until(()=>run('!document.querySelector("#askCard").hidden&&document.querySelectorAll("#askOptions input[type=radio]").length===3'),'question card');
  await screen('question');
  assert.equal(await run('[...document.querySelectorAll("#askOptions .askNum")].map(b=>b.textContent).join()'),'1,2,3');
  // Number keys pick an option inside the main window; Enter sends it.
  await run('document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"2",code:"Digit2",bubbles:true}))');
  assert.equal(await run('document.querySelector("#askOptions input[value=\\"1\\"]").checked&&!document.querySelector("#askSend").disabled'),true);
  await run('document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",code:"Enter",bubbles:true}))');
  await until(()=>!agent.main&&!agent.state.ask,'answered question');
  assert.ok(seen('"choices":["Green"]'));assert.match(agent.messages.at(-1).text,/simulated answer/);
  await until(()=>run('document.querySelector("#askCard").hidden&&[...document.querySelectorAll(".message.tool summary")].some(s=>s.textContent.includes("your answer: Green"))'),'answer shown in chat');
  await ask('Locate the sample tab; let me steer.');
  await until(()=>run('!document.querySelector("#stop").hidden'),'stop replaces send');
  await ask('Steer to a different tab.');
  await until(()=>!agent.main,'steered response');
  assert.ok(seen('ended at a safe boundary'));

  await draft('Draft should remain');
  await click('attachFiles');
  await until(()=>agent.attachments.chips.length===1,'draft attachment');
  // Main-app dictation records first (record bar with a waveform), then Add turns the whole recording into text in the composer.
  await click('microphone');
  assert.equal(await run('document.querySelector("#panel").open'),false);
  await until(()=>run('!document.querySelector("#recordBar").hidden&&!document.querySelector("#recordAdd").disabled'),'record bar with Add');
  assert.equal(agent.state.voiceDetail.culture,'en');
  assert.equal(await run('document.querySelector("#voicePill").hidden&&document.querySelector("#liveHint").hidden&&document.querySelector("#microphone").disabled&&document.querySelector("#handsfreeEntry").title'),'Finish the recording first (Add or Cancel)');
  if(!agent.main&&!agent.workers?.size)assert.equal(await run('document.querySelector("#stop").hidden'),true);
  assert.ok(await run('document.querySelector("#recordWave").width>0'));
  await screen('dictation-record');
  await click('recordAdd');
  await until(()=>run('document.querySelector("#composer").value.includes("Select the sample tab by voice")&&document.querySelector("#recordBar").hidden')&&agent.state.voice==='off','Add puts the recording into the draft');
  assert.ok((await run('document.querySelector("#composer").value')).startsWith('Draft should remain'));
  assert.equal(agent.attachments.chips.length,1);
  assert.ok(!userTexts().includes('Select the sample tab by voice.'));
  const dictated=await run('document.querySelector("#composer").value');
  // Record again: Esc discards it, and so does Cancel. The draft does not change.
  await click('microphone');
  await until(()=>run('!document.querySelector("#recordBar").hidden&&!document.querySelector("#recordAdd").disabled'),'second recording');
  await run('document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",code:"Escape",bubbles:true}))');
  await until(()=>run('document.querySelector("#recordBar").hidden')&&agent.state.voice==='off'&&!agent.dictation,'Esc cancels the recording');
  await click('microphone');
  await until(()=>run('!document.querySelector("#recordBar").hidden&&!document.querySelector("#recordAdd").disabled'),'third recording');
  await click('recordCancel');
  await until(()=>run('document.querySelector("#recordBar").hidden')&&agent.state.voice==='off'&&!agent.dictation,'Cancel discards the recording');
  assert.equal(await run('document.querySelector("#composer").value'),dictated);
  // A speech-to-text failure is shown with the model name and is not read as silence. The same failure again shows the notice again, also after Dismiss.
  {
    const transcribe=agent.voice.transcribeRecording;
    agent.voice.transcribeRecording=async()=>{const e=Error('The model "demo-transcribe" was not found on Demo server (HTTP 404). Check that it is deployed there and takes audio files.');e.stt=true;e.code='bad-response';e.status=404;throw e;};
    for(const round of [1,2]){
      await click('microphone');
      await until(()=>run('!document.querySelector("#recordBar").hidden&&!document.querySelector("#recordAdd").disabled'),'failing recording '+round);
      await click('recordAdd');
      await until(async()=>agent.state.voice==='off'&&await run('!document.getElementById("feedback").hidden&&document.getElementById("notice").textContent==='+JSON.stringify('Speech-to-text failed: The model "demo-transcribe" was not found on Demo server (HTTP 404). Check that it is deployed there and takes audio files. Nothing was added.')),'speech-to-text failure shown '+round);
      await click('dismiss');
      await until(()=>run('document.getElementById("feedback").hidden'),'notice dismissed '+round);
    }
    agent.voice.transcribeRecording=transcribe;
    assert.equal(await run('document.querySelector("#composer").value'),dictated,'a failed conversion does not change the draft');
  }
  await draft('Keep this manual draft');

  if(!win.isVisible())win.show();
  let captureCount=0;
  const capture=agent.windows.capture;
  agent.windows.capture=async options=>{captureCount++;return capture(options);};
  // The demo hears speech for only 480 ms (app/demo.mjs voice.start). After its first level, the next demo events wait until both meters were checked, so a slow widget load cannot miss the level. Only this first hands-free start is held.
  const demoVoiceStart=agent.voice.start;let releaseVoice=()=>{};
  agent.voice.start=options=>{
    agent.voice.start=demoVoiceStart;
    let held=null,released=false;
    const gate=fn=>(...args)=>{if(held)held.push(()=>fn(...args));else return fn(...args);};
    releaseVoice=()=>{released=true;const queue=held??[];held=null;for(const next of queue)next();};
    return demoVoiceStart({...options,onStatus:gate(s=>{options.onStatus?.(s);if(!released&&s?.status==='audio'&&s.level>0)held=[];}),onText:gate(options.onText)});
  };
  await click('handsfreeEntry');
  await until(()=>run('!document.querySelector("#handsfreePanel").hidden&&document.querySelector("#panel").open'),'first hands-free confirmation');
  await screen('handsfree-disclosure');
  assert.equal(captureCount,0);
  await click('confirmHandsfree');
  await until(()=>!!widget()&&win.isMinimized()&&agent.state.voice==='handsfree','visible widget and minimized main');
  const widgetRun=js=>widget().webContents.executeJavaScript(js);
  assert.ok(widget().isVisible());
  assert.equal(captureCount,0);
  assert.equal(await widgetRun('typeof process'),'undefined');
  assert.equal(await widgetRun('window.bridge.call("send",{text:"must fail"}).then(()=>false,e=>e.message.includes("only controls"))'),true);
  assert.equal(await widgetRun('window.bridge.call("answerAsk",{id:"q99",choices:[0]}).then(()=>false,e=>e.message.includes("no longer open"))'),true);
  const state=await widgetRun('window.bridge.call("state")');
  assert.equal(state.shortcut,'F9');assert.equal(state.messages,undefined);
  await until(()=>agent.state.voiceDetail.level>0,'simulated native audio level');
  await until(()=>widgetRun('!document.querySelector("#widgetLevel").hidden&&document.querySelector("#widgetLevel").value>0'),'visible widget meter');
  releaseVoice();
  assert.equal(await widgetRun('document.querySelector("#widgetTimer").hidden'),false);
  await screen('widget',widget());
  await until(()=>userTexts().includes('Select the sample tab by voice.')&&captureCount>=1,'hands-free auto-send with first screenshot');
  assert.equal(await run('document.querySelector("#composer").value'),'Keep this manual draft');
  assert.equal(agent.attachments.chips.length,1);
  let restoreBeforeAbort=false;
  const originalShow=win.show.bind(win);
  win.show=()=>{if(agent.main&&!agent.main.hard.signal.aborted)restoreBeforeAbort=true;return originalShow();};
  await widgetRun('document.querySelector("#widgetStop").click()');
  await until(()=>!widget()&&win.isVisible()&&!win.isMinimized()&&!agent.main&&!agent.state.desktop&&agent.state.voice==='off','widget Stop restores main');
  assert.equal(restoreBeforeAbort,false);win.show=originalShow;
  await click('handsfreeEntry');
  await until(()=>!!widget()&&win.isMinimized(),'subsequent widget activation');
  await widgetRun('document.querySelector("#widgetRestore").click()');
  await until(()=>!widget()&&win.isVisible()&&!win.isMinimized()&&agent.state.voice==='off','second widget restores without active microphone');
  await screen('voice');
  const startVoice=agent.voice.start;
  // Exercise visible expired/backlogged states and the local command via
  // the real two-window IPC entry, with scripted mic events only.
  let scripted;
  agent.voice.start=async options=>{
    scripted=options;
    options.onReady('en');
    options.onStatus({status:'queued',depth:2,expiresAt:Date.now()+290000});
    await new Promise(resolve=>{scripted.expire=resolve;options.signal.addEventListener('abort',resolve,{once:true});});
    if(!options.signal.aborted)options.onStatus({status:'stopped',code:'expired'});
  };
  await click('handsfreeEntry');
  await until(()=>!!widget()&&scripted?.expire&&agent.state.voiceDetail.status==='queued','queued voice fixture');
  await until(()=>widgetRun('document.querySelector("#widget").dataset.status==="queued"'),'queued voice shown');
  scripted.expire();
  await until(()=>widgetRun('document.querySelector("#widget").dataset.status==="expired"'),'expired voice shown');
  await widgetRun('document.querySelector("#widgetRestore").click()');
  await until(()=>!widget()&&win.isVisible()&&!win.isMinimized()&&agent.state.voice==='off','expired widget restore');
  const previous=scripted,turns=userTexts().length,prior=captureCount;
  await click('handsfreeEntry');
  await until(()=>!!widget()&&scripted!==previous&&agent.state.voice==='handsfree','local voice Stop ready');
  scripted.onText('Stop.');
  await until(()=>!widget()&&win.isVisible()&&!win.isMinimized()&&agent.state.voice==='off','local voice Stop restores main');
  assert.equal(userTexts().length,turns);
  assert.equal(captureCount,prior);
  // A hands-free question: numbered widget buttons, a number key in the widget, and a spoken number matched on this PC.
  const beforeAsk=scripted;
  await click('handsfreeEntry');
  await until(()=>!!widget()&&scripted!==beforeAsk&&agent.state.voice==='handsfree','hands-free question ready');
  const sampleAnswer=color=>new RegExp('^Answer to q\\d+ \\("Which sample color should I use\\?"\\): '+color+'$');
  // The first hands-free phrase carries a screenshot (the demo then clicks); the question comes on the next phrase.
  scripted.onText('Glide, hello.');
  await until(()=>!agent.main&&userTexts().includes('Glide, hello.'),'first hands-free phrase done');
  scripted.onText('Glide, ask me a sample question.');
  await until(()=>agent.state.ask&&!agent.main,'hands-free question shown');
  await until(()=>widgetRun('[...document.querySelectorAll("#widgetOptions button b")].map(b=>b.textContent).join()==="1,2,3"'),'numbered widget options');
  await widgetRun('document.dispatchEvent(new KeyboardEvent("keydown",{key:"2",code:"Digit2"}))');
  await until(()=>!agent.main&&!agent.state.ask&&sampleAnswer('Green').test(userTexts().at(-1)??''),'widget number key answer');
  scripted.onText('Glide, ask me a sample question.');
  await until(()=>agent.state.ask&&!agent.main,'second hands-free question shown');
  scripted.onText('three');
  await until(()=>!agent.main&&!agent.state.ask&&sampleAnswer('Orange').test(userTexts().at(-1)??''),'spoken number answer');
  assert.equal(agent.history.recent().filter(e=>e.role==='user').at(-1).via,'voice');
  await widgetRun('document.querySelector("#widgetRestore").click()');
  await until(()=>!widget()&&win.isVisible()&&!win.isMinimized()&&agent.state.voice==='off','question widget restore');
  agent.windows.capture=capture;
  // #19 Live in the demo: the offline Live provider is the only choice, so the button is ready. No real audio, key or network.
  await until(()=>run('!document.querySelector("#liveEntry").disabled'),'Live button ready');
  assert.deepEqual(agent.state.liveOptions.map(o=>o.id),['demo-live']);
  // The reason line shows only while the Live button is off; a ready button needs no hint.
  assert.equal(await run('document.querySelector("#liveHint").hidden'),true);
  // P6: the Live model and voice are chosen in Preferences → Use models for and saved with the provider. One list over all Live servers: "model · server (turn-based)".
  assert.equal(await run('document.querySelector("#liveModelSelect").value+"|"+document.querySelector("#liveVoice").value'),'demo-live\ngpt-realtime-2.1|marin');
  assert.equal(await run('[...document.querySelectorAll("#liveModelSelect option")].map(o=>o.textContent).join("|")'),'gpt-realtime-2.1 · Demo Live (offline) (turn-based)','only added Live models; no Other…');
  assert.equal(await run('[...document.querySelectorAll("#liveVoice option")].map(o=>o.textContent).join(",")'),'marin,cedar,alloy,ash,ballad,coral,echo,sage,shimmer,verse,Other…');
  // The transcription model shows for OpenAI Realtime only (the demo has no gpt-live or Gemini server, so the hidden case is a unit test).
  // Point 7: the list is Whisper on this PC first, named like in Speech-to-text (base here: turbo was deleted above), then the speech-to-text models of the same server
  // that are on as "model · server" (no fixed names, no Other…); nothing saved = the first server model.
  assert.equal(await run('JSON.stringify([document.querySelector("#liveTranscribeRow").hidden,document.querySelector("#liveTranscribe").value,[...document.querySelectorAll("#liveTranscribe option")].map(o=>o.textContent).join(","),document.querySelector("#liveTranscribeOther"),document.querySelector("#liveTranscribeHint").hidden,document.querySelector("#liveModel").textContent.includes("Transcription: gpt-4o-mini-transcribe")])'),
    '[false,"gpt-4o-mini-transcribe","Whisper base · on this PC,gpt-4o-mini-transcribe · Demo Live (offline),gpt-4o-transcribe · Demo Live (offline)",null,true,true]');
  await run('(()=>{const s=document.querySelector("#liveTranscribe");s.value="gpt-4o-transcribe";s.dispatchEvent(new Event("change"));})()');
  await until(()=>agent.state.liveOptions[0].transcribe==='gpt-4o-transcribe','Live transcription model saved');
  // Live choices draw only while Preferences is open, so draw them by hand here.
  await until(()=>run('(renderLive(),document.querySelector("#liveTranscribe").value==="gpt-4o-transcribe"&&document.querySelector("#liveModel").textContent.includes("Transcription: gpt-4o-transcribe"))'),'Live transcription model shown');
  // Whisper on this PC stays chosen, so the Live run below writes the words with the demo's local Whisper (the demo server then sends no transcript).
  await run('(()=>{const s=document.querySelector("#liveTranscribe");s.value="whisper:local";s.dispatchEvent(new Event("change"));})()');
  await until(()=>agent.state.liveOptions[0].transcribe==='whisper:local','Whisper on this PC saved');
  await until(()=>run('(renderLive(),document.querySelector("#liveTranscribe").value==="whisper:local"&&document.querySelector("#liveTranscribeHint").hidden&&document.querySelector("#liveModel").textContent.includes("Transcription: Whisper base on this PC."))'),'Whisper on this PC shown');
  // A MAI-Transcribe model is listed but disabled (main never uses it: unit test). The demo server has none, so it is added to the page's list for one draw.
  assert.equal(await run('(()=>{const o=state.liveOptions[0],keep=o.transcribeModels;o.transcribeModels=[...keep,"MAI-Transcribe-2-Streaming"];liveSignature="";renderLive();const m=[...document.querySelectorAll("#liveTranscribe option")].at(-1),r=JSON.stringify([m.textContent,m.disabled,document.querySelector("#liveTranscribe").value]);o.transcribeModels=keep;liveSignature="";renderLive();return r;})()'),
    '["MAI-Transcribe-2-Streaming · Demo Live (offline) (not supported yet)",true,"whisper:local"]');
  await run('(()=>{const s=document.querySelector("#liveVoice");s.value="cedar";s.dispatchEvent(new Event("change"));})()');
  await until(()=>agent.state.liveOptions[0].voice==='cedar','Live voice saved');
  await until(()=>run('document.querySelector("#liveVoice").value==="cedar"'),'Live voice shown');
  assert.equal(agent.liveFactory.list()[0].voice,'cedar');
  // gpt-live: the echo guard is fixed to Headset with a note, the saved choice is kept (the demo has no gpt-live server, so the format is set by hand for one draw).
  assert.equal(await run('(()=>{const q=s=>document.querySelector(s),o=state.liveOptions[0],f=o.format,saved=state.livePrefs?.echo==="headset"?"headset":"speakers";'+
    'o.format="gpt-live";liveSignature="";renderLive();const r=[q("#liveEcho").value,q("#liveEcho").disabled,q("#liveEchoHelp").textContent,q("#liveDelegateHelp").hidden,q("#liveDelegateHelp").textContent];'+
    'o.format=f;liveSignature="";renderLive();return JSON.stringify([...r,q("#liveEcho").value===saved,q("#liveEcho").disabled,q("#liveEchoHelp").textContent.startsWith("With speakers"),q("#liveDelegateHelp").hidden]);})()'),
    '["headset",true,"gpt-live listens while it talks, so the microphone stays open. Use headphones.",false,"Tasks run with the chat model selected on the main page.",true,false,true,true]');
  await run('(()=>{const s=document.querySelector("#liveVoice");s.value="\\u0000other";s.dispatchEvent(new Event("change"));})()');
  await until(()=>run('!document.querySelector("#liveVoiceOther").hidden'),'Other voice box shown');
  await run('(()=>{const t=document.querySelector("#liveVoiceOther");t.value="bad voice!";t.dispatchEvent(new Event("change"));})()');
  await until(()=>run('document.querySelector("#liveVoice").value==="cedar"&&document.querySelector("#liveVoiceOther").hidden'),'a bad voice is refused');
  assert.equal(agent.state.liveOptions[0].voice,'cedar');
  await click('liveEntry');
  await until(()=>run('!document.querySelector("#livePanel").hidden&&document.querySelector("#panel").open'),'Live disclosure');
  assert.match(await run('document.querySelector("#livePanel").textContent'),/Demo Live[\s\S]*per minute[\s\S]*10 minutes/);
  assert.equal(agent.state.voice,'off');
  await screen('live-disclosure');
  await click('confirmLive');
  await until(()=>!!widget()&&agent.state.voice==='live'&&!!agent.live,'Live started with the widget');
  await until(()=>widgetRun('document.querySelector("#widget").dataset.live==="true"&&document.querySelector("#widgetStatus").textContent.startsWith("Live")'),'widget shows a Live label');
  await until(()=>run('document.querySelector("#voiceInline").textContent.startsWith("Live")||document.querySelector("#voiceInline").textContent.startsWith("Connecting")'),'status shows Live');
  assert.equal(await run('document.querySelector("#liveEntry").getAttribute("aria-pressed")'),'true');
  assert.equal(await widgetRun('window.bridge.call("send",{text:"must fail"}).then(()=>false,e=>e.message.includes("only controls"))'),true);
  await until(()=>userTexts().includes('Show me the files in the sample folder.'),'Live transcript saved');
  await until(()=>run('document.querySelectorAll(".liveTag").length>0'),'Live label on the saved transcript');
  await screen('live-widget',widget());
  await widgetRun('document.querySelector("#widgetStop").click()');
  await until(()=>!widget()&&win.isVisible()&&!win.isMinimized()&&!agent.live&&!agent.state.live&&!agent.voiceControl&&agent.state.voice==='off','Live Stop ends Live and the microphone');
  assert.equal(await run('document.querySelector("#liveEntry").getAttribute("aria-pressed")'),'false');
  assert.ok(current().messages.some(m=>m.role==='system'&&m.text.startsWith('Live session ended')));
  const recordVoice=agent.voice.record;
  agent.voice.record=async ({onStatus})=>{
    onStatus?.({status:'error',code:'microphone'});
    throw Object.assign(Error('Default microphone not available.'),{code:'microphone'});
  };
  await click('microphone');
  await until(()=>agent.state.voice==='off'&&agent.state.voiceDetail.status==='error'&&!agent.dictation,'persistent mic fault');
  if(await run('document.querySelector("#panel").open'))await click('close');
  await until(()=>run('document.querySelector("#recordBar").hidden&&!document.querySelector("#microphone").disabled&&document.querySelector("#notice").textContent.includes("microphone")'),'microphone fault notice at the composer');
  agent.voice.record=recordVoice;agent.voice.start=startVoice;
  const initialId=agent.sessionId;
  await queryClick('.removeAttachment');
  await until(()=>agent.attachments.chips.length===0,'remove staged attachment before switching');
  await click('sessions');
  await until(()=>run('document.querySelector("#panel.drawer")&&document.querySelector("#sessionsPanel")?.hidden===false'),'right chat drawer');
  await click('newSession');
  await until(()=>current().sessionId!==initialId,'new chat');
  const created=current();
  assert.equal(created.history.recent().length,0);assert.equal(created.state.desktop,false);assert.equal(created.state.sendScreen,false);
  if(await run('document.querySelector("#panel").open'))await click('close');
  await draft('A disposable chat');await click('send');
  await until(()=>created.messages.some(m=>m.text==='A disposable chat')&&!created.main,'new chat history');
  assert.equal(created.state.sessions.find(chat=>chat.id===created.sessionId).label,'A disposable chat');
  await run('document.dispatchEvent(new KeyboardEvent("keydown",{ctrlKey:true,key:"k",bubbles:true}))');
  await until(()=>run('document.activeElement.id==="sessionQuery"'),'Ctrl+K focuses local chat search');
  await run('(()=>{const q=document.querySelector("#sessionQuery");q.value="disposable";q.dispatchEvent(new Event("input",{bubbles:true}));})()');
  assert.equal(await run('document.querySelectorAll("#sessionList button:not([hidden])").length'),1);
  await click('renameSession');
  await run('(()=>{const s=document.querySelector("#sessionTitle");s.value="Local reviewed title";s.dispatchEvent(new Event("input",{bubbles:true}));})()');
  await click('saveSessionTitle');
  await until(()=>created.state.sessions.find(row=>row.id===created.sessionId)?.label==='Local reviewed title','manual chat title');
  // Copy chat ID: main puts the open chat's full ID on the clipboard; another ID is refused. The old clipboard text is put back.
  const {clipboard}=await import('electron');const clipboardBefore=clipboard.readText();
  try{
    await click('copySessionId');
    await until(()=>run('document.querySelector("#copySessionId").textContent==="Chat ID copied"'),'chat ID copied');
    assert.equal(clipboard.readText(),created.sessionId);
    assert.equal(await run('window.bridge.call("copyChatId",{id:"00000000-0000-4000-8000-000000000000"}).then(()=>"copied",e=>e.message)'),'Open the chat first, then copy its ID.');
  }finally{clipboard.writeText(clipboardBefore);}
  await click('clearSession');
  await until(()=>current()!==created,'reset current');
  assert.equal(current().sessionId,created.sessionId);assert.equal(current().history.recent().length,0);
  if(await run('document.querySelector("#panel").open'))await click('close');
  await click('sessions');
  await screen('chats');
  await run('window.bridge.call("switchSession",{id:'+JSON.stringify(initialId)+'})');
  await until(()=>current().sessionId===initialId,'switch oldest chat');
  assert.ok(current().messages.some(m=>m.text==='A hands-free message.'||m.text==='Select the sample tab by voice.'));
  assert.equal(current().messages.some(m=>m.text==='A disposable chat'),false);
  if(await run('document.querySelector("#panel").open'))await click('close');
  await click('activity');
  await screen('usage');
  console.log('PASS: real Electron Offline Demo: isolated Device check and Stop, first live reply chunk, run timing, built-in folder inspection, explicit screenshot with auto off, worker, attachments, Skills, monitor selection, ordered desktop batch, question card, steering, record-then-Add dictation with Esc/Cancel, hands-free widget Stop/Restore, Live disclosure/widget/transcript/Stop, first screenshot, retained images, search citations, configurable shortcut, private chat switching/reset + titles, previews, right drawer, three usage scopes, redacted log and opt-in request trace switch. Captures: '+dir);
}
