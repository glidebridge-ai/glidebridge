// Optional local UI check. Requires Playwright and a Chromium binary.
// CHROMIUM=/path/to/chromium node tests/ui-smoke.mjs
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium} = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({
  executablePath: process.env.CHROMIUM, headless:true, args:['--disable-gpu']
});
try {
  const page = await browser.newPage({viewport:{width:900,height:760}});
  page.setDefaultTimeout(2400);
  const errors = [];
  page.on('pageerror', err => errors.push(String(err)));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await page.addInitScript(() => {
    const state = {
      connected:true, authBusy:false, demo:true, desktop:false, compact:false, busy:false, enabled:false, desktopPermission:false, sendScreen:false, voiceDetail:null,
      workspace:'C:\\Users\\Demo\\Glidebridge', model:'demo-vision', models:[{id:'demo-vision',label:'Glidebridge Demo Vision',images:true,stream:true,context:32768,webSearchPotential:true}],
      messages:[], workers:[], usage:null, fps:1, threshold:50000, notice:'',
      sessionId:'s-home',sessions:[
        {id:'s-home',label:'Home chat',created:'2026-12-10T00:00:00Z'},
        {id:'s-old',label:'Saved prototype',created:'2026-12-11T00:00:00Z'}
      ],
      usageStats:{
        message:{input:100,output:25,cacheRead:0,cacheWrite:0,requests:1,partial:false},
        session:{input:1200,output:150,cacheRead:200,cacheWrite:null,requests:4,partial:true},
        hour:{input:300,output:45,cacheRead:null,cacheWrite:null,requests:1,partial:true},
        legacy:true
      },
      displayId:'s-1', displays:[
        {id:'s-1',label:'Internal screen',width:1920,height:1080,primary:true},
        {id:'s-2',label:'Studio ultrawide',width:3440,height:1440,primary:false},
      ],
      stopHotkey:{requested:'Ctrl+Alt+Backspace',effective:'Ctrl+Alt+Backspace',registered:true}, voice:'off', voiceLanguage:'auto', voiceLanguages:null, trace:{active:false,mode:null,expiresAt:null,hasFile:false,maxBytes:524288,maxEvents:200}, steering:false, attachments:[], skillsFolder:null, skillChips:[], skills:[
        {id:'report',name:'file-review',description:'Summarize the attached source.',scope:'project'},
        {id:'calendar',name:'meeting-notes',description:'Extract decisions and owners.',scope:'user'}
      ]
    };
    let callback;
    const update = change => {
      Object.assign(state, change);
      callback({type:'state',state:structuredClone(state)});
    };
    window.testUpdate = update;
    window.testEvent = data => callback(data);
    window.testCalls = [];
    const assertLocal = value => { if (!value) throw Error('Invalid trace request'); };
    window.bridge = {
      listen(fn){callback = fn;return ()=>{};},
      async call(name, payload){
        window.testCalls.push({name,payload});
        switch(name) {
          case 'state': return structuredClone(state);
          case 'newSession':
            update({sessionId:'s-new',messages:[],attachments:[],skillChips:[],sessions:[
              ...state.sessions,{id:'s-new',label:'Fresh chat',created:'2026-12-15T00:00:00Z'}]});break;
          case 'switchSession':
            update({sessionId:payload.id,messages:[],attachments:[],skillChips:[]});break;
          case 'clearSession':
            if (!window.testConfirmClear) return {cleared:false};
            update({messages:[],attachments:[],skillChips:[]});return {cleared:true};
          case 'previewAttachment':
            if (payload.id === 'a') return {kind:'image',name:'sample.png',
              dataUrl:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9V8AAAAASUVORK5CYII='};
            return {kind:'markdown',name:'notes.md',text:'# Notes\n\n- [x] Review\n\n<img src="https://example.org/preview-marker" onerror="alert(1)">\n\n~~~suggestion\nDo not offer a composer button from attachments.\n~~~'};

          case 'compact':update({compact:payload.on});break;
          case 'renameSession':update({sessions:state.sessions.map(s=>s.id===payload.id?{...s,label:payload.label}:s)});break;
          case 'copyChatId':return {copied:true};
          case 'setStopHotkey': {
            const requested = payload.accelerator;
            const stopHotkey = {requested,effective:requested==='F9'?'Ctrl+Alt+Backspace':requested,registered:true};
            update({stopHotkey}); return stopHotkey;
          }
          case 'openCitation':case 'openLink':break;
          case 'renderDiagram':return 'data:image/svg+xml;base64,'+btoa('<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20"/></svg>');
          case 'attachFiles':
            update({attachments:[{id:'a',name:'sample.png',kind:'image',bytes:17410},{id:'b',name:'<notice>.txt',kind:'file',bytes:102}].filter(a=>!state.attachments.some(b=>b.id===a.id))});
            break;
          case 'removeFile':update({attachments:state.attachments.filter(a=>a.id!==payload.id)});break;
          case 'traceStatus': return structuredClone(state.trace);
          case 'traceStart':
            assertLocal(payload.mode==='metadata' || (payload.mode==='detailed' && payload.acknowledged===true));
            update({trace:{...state.trace,active:true,hasFile:true,mode:payload.mode,expiresAt:Date.now()+600000}});
            return structuredClone(state.trace);
          case 'traceStop':
            update({trace:{...state.trace,active:false,mode:null,endReason:'user-stop',endedAt:Date.now()}});return structuredClone(state.trace);
          case 'traceOpen':return structuredClone(state.trace);
          case 'traceClear':
            assertLocal(payload.confirmed===true && !state.trace.active);
            update({trace:{...state.trace,active:false,hasFile:false,expiresAt:null}});return structuredClone(state.trace);
          case 'listVoiceLanguages': {
            const list = {cultures:['auto','en','fa'],defaultCulture:'auto'};
            update({voiceLanguages:list});return list;
          }
          case 'setVoiceLanguage':update({voiceLanguage:payload.culture});break;
          case 'microphone':update({voice:payload.mode,voiceDetail:payload.mode === 'off' ? {status:'stopped'} :
            {status:'waiting',culture:state.voiceLanguage==='auto'?'en':state.voiceLanguage}});break;
          case 'listSkills':update({});break;
          case 'selectSkill':update({skillChips:payload.on ?
            [...state.skillChips,state.skills.find(s=>s.id===payload.id)] :
            state.skillChips.filter(s=>s.id!==payload.id)});break;
          case 'chooseSkillsFolder':update({skillsFolder:'C:\\Users\\Demo\\skills'});break;
          case 'resetSkillsFolder':update({skillsFolder:null});break;
          case 'send':
            update({busy:true,steering:state.busy,attachments:[],skillChips:[],messages:[...state.messages,{id:'m'+state.messages.length,role:'user',text:payload.text}]});
            break;
          case 'stopHandsfree':case 'stop':update({desktop:false,busy:false,voice:'off',voiceDetail:{status:'stopped'},steering:false,workers:[]});break;
        }
      }
    };
  });
  const path = new URL('../ui/index.html', import.meta.url).href;
  const q = id => page.locator('#'+id);
  const click = id => q(id).click();
  const text = id => q(id).innerText();
  const update = data => page.evaluate(data=>window.testUpdate(data),data);
  const wait = fn => page.waitForFunction(fn);
  const shot = async (name) => { if (process.env.SCREENSHOTS) await page.screenshot({path:process.env.SCREENSHOTS+'/'+name+'.png'}); };
  await page.goto(path);
  await wait(()=>!document.querySelector('#skills').disabled);
  assert.equal(await q('searchWeb').count(),0);
  assert.equal(await q('sendScreen').count(),0);
  assert.equal(await q('display').count(),0);
  assert.equal(await q('workspace').count(),0);
  assert.equal(await q('desktop').count(),0);
  assert.equal(await q('run').count(),0);
  await page.setViewportSize({width:1920,height:1080});
  await shot('desktop-1080');
  assert(await q('handsfreeLabel').isVisible());
  await page.setViewportSize({width:900,height:760});
  await q('composer').press('Control+k');
  await wait(()=>document.activeElement.id==='sessionQuery');
  await q('sessionQuery').fill('no matches');
  assert(await q('sessionEmpty').isVisible());
  await q('sessionQuery').fill('pRoTo');
  assert.equal(await q('sessionList').locator('button:visible').count(),1);
  await q('sessionQuery').press('ArrowDown');
  assert.equal(await page.evaluate(()=>document.activeElement.dataset.sessionId),'s-old');
  await page.keyboard.press('ArrowUp');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'sessionQuery');
  await page.keyboard.press('Escape');
  await wait(()=>!document.querySelector('#panel').open);
  await page.keyboard.press('Control+l');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'composer');
  await click('preferences');
  const visible = () => page.evaluate(()=>[...document.querySelectorAll('#settingsPages [role=tabpanel]')].filter(p=>!p.hidden).map(p=>p.id).join());
  const nav = key => page.keyboard.press(key);
  await page.locator('[data-jump="voiceSetup"]').click();
  assert.equal(await visible(),'sec-voice');
  assert(await q('voiceSetup').isVisible());
  assert.equal(await page.evaluate(()=>document.activeElement.id),'tab-voice','a tab click keeps focus on the tab');
  await page.locator('[data-jump="login"]').click();
  assert.equal(await visible(),'sec-general');
  assert(await q('login').isVisible());
  assert(await q('voiceSetup').isHidden());
  await nav('ArrowDown');
  assert.equal(await visible(),'sec-roles');
  await nav('End');
  assert.equal(await visible(),'sec-privacy');
  await nav('ArrowDown');
  assert.equal(await visible(),'sec-general');
  await nav('Home');
  assert.equal(await page.evaluate(()=>document.activeElement.id),'tab-general');
  // The ChatGPT group is always drawn in #providerList; the popup forms stay empty.
  const [providerGroups,...forms]=await page.evaluate(()=>['providerList','providerForm'].map(id=>document.getElementById(id).children.length));
  assert.ok(providerGroups>=1);assert.deepEqual(forms,[0]);
  assert.equal(await page.evaluate(()=>['addStt','sttList','sttForm','sttProvider'].filter(id=>document.getElementById(id)).length),0,'the old speech server form is gone');
  await q('tab-models').click();
  await q('threshold').fill('100');
  await click('save');
  assert.match(await text('saveStatus'),/4,000/);
  assert.equal(await page.evaluate(()=>window.testCalls.filter(c=>c.name==='settings').length),0,'an invalid range is not sent');
  await q('threshold').fill('5000');
  await click('save');
  await wait(()=>document.querySelector('#saveStatus').textContent==='Preferences saved.');
  assert(await q('panel').isVisible(),'Save keeps Preferences open');
  assert.equal(await page.evaluate(()=>{const c=window.testCalls.filter(x=>x.name==='settings').at(-1);return Object.keys(c.payload).sort().join()}),'fps,threshold');
  await q('tab-general').click();
  assert.equal(await q('grantDesktop').count(),0);
  assert.equal(await q('enable').count(),0);
  assert.match(await text('toolSafety'),/does not capture the screen in the background/);
  assert.match(await text('toolSafety'),/ask for a screenshot/);
  await q('stopHotkey').selectOption('F9');
  await wait(()=>document.querySelector('#stopHotkeyStatus').textContent.includes('Still using Ctrl+Alt+Backspace'));
  await q('stopHotkey').selectOption('Ctrl+Alt+Space');
  await wait(()=>document.querySelector('#stopHotkeyStatus').textContent === 'Active: Ctrl+Alt+Space.');
  await q('tab-privacy').click();
  await click('openLog');
  assert(await page.evaluate(()=>window.testCalls.some(c=>c.name==='openLog')));
  await wait(()=>window.testCalls.some(({name})=>name==='traceStatus'));
  assert.equal(await q('traceMode').inputValue(),'metadata');
  assert.equal(await text('traceStatus'),'Off');
  assert(await q('traceOpen').isDisabled());
  await click('traceStart');
  await wait(()=>document.querySelector('#traceStatus').textContent==='Recording · Metadata only');
  assert(await q('traceClear').isDisabled());
  assert.match(await text('traceExpiry'),/Time until file is deleted:/);
  assert.match(await text('traceLimits'),/200 events/);
  await click('traceOpen');
  await click('traceStop');
  await wait(()=>document.querySelector('#traceStatus').textContent==='Off · File saved');
  assert.match(await text('traceEnded'),/Stopped by you/);
  assert(!(await q('traceStart').isVisible()),'stopped file is not silently replaced');
  await click('traceClear');
  await click('traceCancelClear');
  assert(await q('traceOpen').isEnabled());
  await click('traceClear');
  await click('traceConfirmDelete');
  await wait(()=>document.querySelector('#traceStatus').textContent==='Off');
  await q('traceMode').selectOption('detailed');
  assert(await q('traceStart').isDisabled());
  assert.match(await text('traceWarning'),/chats, skill instructions, file paths/);
  await q('traceAcknowledge').check();
  await shot('trace-consent');
  await click('traceStart');
  await wait(()=>document.querySelector('#traceStatus').textContent==='Recording · Detailed text');
  await shot('trace-recording');
  assert.deepEqual(await page.evaluate(()=>window.testCalls.filter(c=>c.name==='traceStart').map(c=>c.payload)),[
    {mode:'metadata',acknowledged:false},{mode:'detailed',acknowledged:true},
  ]);
  await click('traceStop');
  await click('traceClear');
  await click('traceConfirmDelete');
  await wait(()=>document.querySelector('#traceStatus').textContent==='Off');
  await click('close');
  await click('preferences');
  assert.equal(await visible(),'sec-privacy','the last section is remembered');
  await click('close');
  assert.match(await text('usageInline'),/1\.4K tokens/);
  await shot('wide');
  await click('activity');
  assert.equal(await text('inputTokens'),'1,200');
  assert.equal(await text('cachedTokens'),'200');
  assert.equal(await text('writtenTokens'),'Not reported');
  assert.equal(await text('messageWrite'),'0');
  assert.equal(await text('messageRead'),'0');
  assert.equal(await text('hourInput'),'300');
  assert.equal(await text('hourRequests'),'1');
  assert(await q('sessionPartial').isVisible());
  assert(await q('cacheView').isHidden(),'no rate when coverage is unknown');
  await shot('usage');
  const usage = await page.evaluate(async()=>(await window.bridge.call('state')).usageStats);
  const session = {...usage.session,reported:{input:4,cacheRead:4,cacheWrite:0}};
  await update({usageStats:{...usage,session}});
  assert.equal(await text('cacheRate'),'16.7%','missing writes alone should not hide read coverage');
  assert.equal(await text('writtenTokens'),'Not reported');
  await shot('cache');
  await update({usageStats:{...usage,session:{...session,reported:{input:4,cacheRead:3}}}});
  assert(await q('cacheView').isHidden(),'partial read receipts cannot establish a rate');
  await update({usageStats:usage});
  await click('close');
  await click('attachFiles');
  assert.equal(await q('attachments').locator('li').count(),2);
  assert.equal(await q('attachments').locator('li img').count(),0);
  await page.getByRole('button',{name:'Preview sample.png'}).press('Enter');
  await wait(()=>document.querySelector('#preview img')?.naturalWidth===1);
  await click('closePreview');
  await page.getByRole('button',{name:'Remove <notice>.txt'}).click();
  assert.equal(await q('attachments').locator('li').count(),1);
  assert(await q('send').isDisabled(),'attachments alone are not sent');
  assert.match(await text('attachmentNote'),/may be reused in this chat/);
  await q('composer').fill('Describe the attached image');
  await q('composer').press('Enter');
  await wait(()=>document.querySelector('#composer').value==='');
  assert.equal(await q('send').getAttribute('aria-label'),'Steer current task');
  assert(!(await q('send').isVisible()),'empty busy composer replaces Send with Stop');
  assert(await q('stop').isVisible());
  await q('composer').fill('Use a shorter reply');
  assert(!(await q('send').isDisabled()));
  assert(await q('send').isVisible());
  assert(await q('stop').isVisible());
  await q('composer').press('Enter');
  await wait(()=>document.querySelector('#steering').innerText.includes('Steering queued'));
  await wait(()=>document.querySelector('#composer').value==='');
  assert.equal(await page.evaluate(()=>window.testCalls.filter(c=>c.name==='send').length),2);
  await update({busy:false,steering:false});
  assert(!(await q('stop').isVisible()));
  assert.deepEqual(await page.evaluate(()=>window.testCalls.filter(c=>c.name==='send').map(c=>c.payload.webSearch)),[undefined,undefined]);
  await click('preferences');
  await q('tab-voice').click();
  await wait(()=>document.querySelector('#voiceLanguage').options.length===3);
  assert.equal(await q('voiceLanguage').locator('option[value="auto"]').textContent(), 'Automatic');
  await q('voiceLanguage').selectOption('fa');
  await wait(()=>window.testCalls.some(({name,payload})=>name==='setVoiceLanguage'&&payload.culture==='fa'));
  await shot('language');
  await click('close');
  await update({connected:false,models:[],model:''});
  assert(await q('microphone').isEnabled(),'local dictation is independent of account');
  assert(await q('handsfreeEntry').isDisabled(),'hands-free needs a connected model');
  await click('microphone');
  assert(!(await q('panel').isVisible()),'dictation is a direct toggle');
  await update({connected:true,model:'demo-vision',models:[{id:'demo-vision',label:'Demo Vision',images:true,tools:true}]});
  await wait(()=>document.querySelector('#voiceInline').textContent.includes('waiting'));
  await update({demo:false});
  await page.evaluate(()=>window.testEvent({type:'voice',detail:{status:'no-signal'}}));
  assert.equal(await text('voiceInline'),'No microphone signal');
  await click('voicePill');
  assert.equal(await visible(),'sec-voice','the voice pill opens the Voice section');
  assert.match(await text('voiceHint'),/default input/);
  await page.evaluate(()=>window.testEvent({type:'voice',detail:{status:'audio',level:71}}));
  assert.equal(await text('voiceInline'),'Audio detected');
  assert(await q('voiceMeter').isVisible());
  assert.equal(await q('voiceMeter').evaluate(el=>el.value),71);
  assert(await q('voiceLanguage').isDisabled());
  assert.match(await text('voiceCulture'),/Persian/);
  await page.evaluate(()=>window.testEvent({type:'voice',detail:{status:'transcribing',culture:'fa'}}));
  assert.equal(await text('voiceStatus'),'Transcribing locally…');
  await shot('transcribing');
  await page.evaluate(()=>window.testEvent({type:'voice',detail:{status:'queued',depth:2,
    backend:'resident',decodeMs:543,expiresAt:Date.now()+28000}}));
  assert.equal(await text('voiceInline'),'2 phrases queued');
  assert.match(await text('decoderStatus'),/warm decoder.*543 ms/);
  assert(await q('voiceTimer').isVisible());
  assert.equal(await page.locator('#voiceTimer.lowTime').count(),1);
  await shot('voice-queue');
  await page.evaluate(()=>{
    window.testEvent({type:'voice',detail:{status:'rejected',code:'too-long',rejections:1}});
    window.testEvent({type:'voice',detail:{status:'audio',level:0}});
  });
  assert.equal(await text('voiceInline'),'Phrase too long','meter data must not erase the cause');
  await page.evaluate(()=>{
    window.testEvent({type:'voice',detail:{status:'rejected',code:'low-confidence'}});
    window.testEvent({type:'voice',detail:{status:'rejected',code:'low-confidence'}});
  });
  assert.match(await text('voiceHint'),/change the language from Persian/);
  await page.evaluate(()=>window.testEvent({type:'voice',detail:{status:'waiting',rejections:2}}));
  assert.match(await text('voiceHint'),/change the language from Persian/);
  assert.equal(await page.evaluate(()=>window.testCalls.filter(c=>c.name==='send').length),2);
  await shot('voice-level');
  await click('close');
  await page.evaluate(()=>window.testEvent({type:'voice',detail:{status:'recognized'}}));
  await page.evaluate(()=>window.testEvent({type:'voice',detail:{status:'audio',level:25}}));
  assert.equal(await text('voiceInline'),'Speech recognized');
  await update({demo:true});
  await q('composer').fill('Draft still here.');
  await page.evaluate(()=>window.testEvent({type:'dictation',text:'This text was dictated.'}));
  assert.equal(await q('composer').inputValue(),'Draft still here. This text was dictated.');
  await wait(()=>document.querySelector('#stop').checkVisibility());
  assert(await q('stop').isVisible(),'microphone alone is stoppable');
  await q('composer').press('Control+Alt+Space');
  await wait(()=>!document.querySelector('#stop').checkVisibility());
  assert(!(await q('desktopLive').isVisible()));
  assert(await page.evaluate(()=>window.testCalls.every(c=>!['grantDesktop','enable'].includes(c.name))));
  await update({voice:'off',voiceDetail:{status:'stopped',code:'expired'}});
  assert.match(await text('voiceInline'),/20-minute limit/);
  assert(await q('voiceTimer').isHidden());
  await update({voice:'off',voiceDetail:{status:'stopped',code:'queue-full'}});
  assert.match(await text('voiceInline'),/queue full/);
  await click('voicePill');
  assert.equal(await visible(),'sec-voice','the voice pill opens the Voice section');
  assert.match(await text('voiceHint'),/repeat only missing/);
  await click('close');
  await update({voice:'off',voiceDetail:{status:'stopped'}});
  await click('handsfreeEntry');
  assert.match(await text('handsfreePanel'),/first finalized voice message/);
  assert.match(await text('handsfreePanel'),/can send it again/);
  assert.match(await text('handsfreePanel'),/mic and active task stop/);
  assert.equal(await q('handsfreePanel').locator('bdi[lang=fa][dir=rtl]').textContent(),'توقف');
  await shot('handsfree-disclosure');
  await click('confirmHandsfree');
  await wait(()=>window.testCalls.some(call=>call.name==='microphone' && call.payload.mode==='handsfree' && call.payload.screenshotAcknowledged===true));
  await click('attachFiles');
  await click('skills');
  await page.getByRole('button',{name:/file-review.*Project/}).click();
  await page.waitForFunction(()=>document.querySelector('#skillList button[aria-pressed=true]'));
  await click('chooseSkillsFolder');
  assert.match(await text('skillsFolder'),/skills$/);
  await shot('skills');
  await click('resetSkillsFolder');
  await wait(()=>document.querySelector('#skillsFolder').textContent==='Default folder');
  await click('close');
  await update({messages:[{id:'hand',role:'user',text:'Hands-free input'}],busy:true});
  assert.equal(await q('attachments').locator('li').count(),2);
  assert.equal(await q('skillChips').locator('li').count(),1);
  assert.equal(await q('composer').inputValue(),'Draft still here. This text was dictated.');
  await page.setViewportSize({width:360,height:390});
  await click('compact');
  await shot('compact');
  const boxes = await Promise.all(['model','skills','attachFiles','microphone','handsfreeEntry','stop','send'].map(id=>q(id).boundingBox()));
  for (let i=1;i<boxes.length;i++) assert(boxes[i-1].x + boxes[i-1].width <= boxes[i].x + 1,'action controls do not overlap');
  assert.equal(await page.evaluate(()=>document.body.scrollWidth),360);
  assert((await q('send').boundingBox()).x+35 <=360);
  assert((await q('stop').boundingBox()).y <390);
  await shot('voice');
  await page.getByRole('button',{name:'Remove skill file-review'}).click();
  await wait(()=>!document.querySelector('#skillChips').checkVisibility());
  await q('composer').press('Escape');
  await wait(()=>!document.querySelector('#stop').checkVisibility());
  await click('sessions');
  await wait(()=>document.querySelector('#panel').classList.contains('drawer') && Math.abs(document.querySelector('#panel').getBoundingClientRect().right - innerWidth) < 1);
  assert(await q('newSession').isEnabled());
  assert(await q('clearSession').isEnabled());
  await click('renameSession');
  await q('sessionTitle').fill('New home chat');
  await click('saveSessionTitle');
  assert.match(await text('sessionList'),/New home chat/);
  await update({authBusy:true});
  assert(await q('newSession').isDisabled());
  await update({authBusy:false,workers:[{id:'worker',model:'demo-vision',status:'running'}]});
  assert(await q('clearSession').isDisabled());
  await update({workers:[],voice:'dictate'});
  assert(await q('sessionList').getByRole('button',{name:/Saved prototype/}).isDisabled());
  await update({voice:'off'});
  await shot('sessions');
  await click('newSession');
  await wait(()=>document.querySelector('#composer').value==='');
  await q('composer').fill('Fresh chat draft');
  await click('sessions');
  await q('sessionQuery').fill('New home chat');
  await q('sessionQuery').press('Enter');
  await wait(()=>document.activeElement.id==='composer');
  await wait(()=>document.querySelector('#composer').value.includes('Draft still here'));
  await click('sessions');
  await q('sessionList').getByRole('button',{name:/Fresh chat/}).click();
  await wait(()=>document.querySelector('#composer').value==='Fresh chat draft');
  await click('sessions');
  await click('clearSession');
  await wait(()=>!document.querySelector('#clearSession').disabled);
  assert.equal(await q('composer').inputValue(),'Fresh chat draft','cancelled native clear keeps draft');
  await page.evaluate(()=>window.testConfirmClear=true);
  await click('clearSession');
  await wait(()=>document.querySelector('#composer').value==='');
  await q('composer').fill('یک پوشه به نام test بساز.');
  assert.equal(await q('composer').evaluate(el=>getComputedStyle(el).direction),'rtl');
  await q('composer').fill('');
  await update({messages:[
    {id:'question-fa',role:'user',text:'برنامه را باز کن.'},
    {id:'response-fa',role:'assistant',text:'## نتیجه\n\nبرنامه باز شد.\n\nNext step: check the active tab.\n\n~~~text\nC:/example\n~~~'}
  ]});
  const dir = selector => page.locator(selector).evaluateAll(elements=>elements.map(el=>getComputedStyle(el).direction));
  assert.deepEqual(await dir('.message.user .reply'),['rtl']);
  assert.deepEqual(await dir('.message.assistant .reply :is(h4,p,pre)'),['rtl','rtl','ltr','ltr']);
  assert.deepEqual(await dir('.message.assistant button.copy'),['ltr']);
  await shot('rtl-chat');
  const answer = [
    '## Review status','','- [x] Indexed **files**','- [ ] Confirm follow-up',
    '', '<img src="https://example.org/model-marker" onerror="alert(1)">',
    '', '~~~suggestion', 'Summarize the data.', '~~~',
    '', '~~~mermaid', 'flowchart LR', 'A-->B', '~~~',
    '', '| Name | Size |', '|:--|--:|', '| `a|b` | 2 |',
    '', 'Read [the docs](https://example.org/docs) or [bad](javascript:alert(1)).',
    '', '- parent', '  - child',
    '', '~~~powershell', 'Get-ChildItem -Path $env:TEMP # list', '~~~'
  ].join('\n');
  await update({messages:[
    {id:'msg-local',role:'user',text:'Preview a local file',attachments:[
      {id:'saved-md',name:'notes.md',kind:'file',bytes:153}]},
    {id:'reply-rich',role:'assistant',text:answer,citations:[
      {url:'https://example.org/docs',title:'Primary source',start:0,end:10},
      {url:'javascript:alert(1)',title:'Not a source',start:0,end:5}
    ]}
  ]});
  await page.getByRole('button',{name:'Preview notes.md'}).press('Enter');
  await wait(()=>document.querySelector('#preview h3')?.textContent==='Notes');
  assert.equal(await q('preview').locator('img,a,.suggestion').count(),0);
  assert.match(await text('preview'),/<img src=/);
  await shot('preview');
  await page.keyboard.press('Escape');
  await wait(()=>!document.querySelector('#previewDialog').open);
  assert.equal(await page.locator('.reply .checkmark').count(),2);
  assert.equal(await page.locator('.reply input,.reply a,.reply img:not(.diagramView img)').count(),0);
  await page.locator('.diagramView img').waitFor();
  assert.deepEqual(await page.evaluate(()=>window.testCalls.find(c=>c.name==='renderDiagram')?.payload.source),'flowchart LR\nA-->B');
  await page.getByRole('button',{name:'Show source'}).click();
  assert.match(await page.locator('.diagram pre').innerText(),/A-->B/);
  assert.equal(await page.locator('.messageSources button').count(),1);
  await page.getByRole('button',{name:/Primary source/}).click();
  assert.deepEqual(await page.evaluate(()=>window.testCalls.find(c=>c.name==='openCitation')?.payload),{messageId:'reply-rich',index:0});
  await page.getByRole('button',{name:'Use suggestion in draft'}).click();
  assert.equal(await q('composer').inputValue(),'Summarize the data.');
  assert.equal(await page.evaluate(()=>window.testCalls.filter(c=>c.name==='send').length),2,'suggestion only edits the draft');
  assert.deepEqual(await page.locator('.reply table td').allInnerTexts(),['a|b','2']);
  assert.equal(await page.locator('.reply ul ul li').innerText(),'child');
  assert.equal(await page.locator('.reply .tokCommand').first().innerText(),'Get-ChildItem');
  assert.equal(await page.locator('.reply .inlineLink').count(),1,'only https links become buttons');
  await page.getByRole('button',{name:/Open link the docs on example\.org/}).click();
  assert.deepEqual(await page.evaluate(()=>window.testCalls.find(c=>c.name==='openLink')?.payload),{messageId:'reply-rich',url:'https://example.org/docs'});
  assert.equal(await page.evaluate(()=>document.body.scrollWidth),360);
  await page.setViewportSize({width:1050,height:760});
  await update({busy:true,compact:false});
  assert(await q('handsfreeEntry').isDisabled(),'cannot start hands-free mid-task');
  assert(await q('taskProgress').isVisible());
  await shot('busy');
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
  await shot('dark-busy');
  await update({messages:[],busy:false});
  await q('composer').fill('');
  await shot('dark-home');
  await page.setViewportSize({width:360,height:390});
  await shot('dark-compact-home');
  await page.setViewportSize({width:900,height:760});
  const receipt = {
    status:'complete',completed:5,unstarted:0,
    results:['click','check','type','key','screenshot'].map((kind,i)=>({
      index:i+1,kind,ok:true,...([0,2,3].includes(i)?{dispatch:'sent',effect:'unverified'}:{})
    })),
    shot:{frame:'last-view',observation:{change:'changed'}}
  };
  const toolMessage = (id,body) => ({id,role:'tool',text:'Desktop batch\n'+JSON.stringify(body)});
  const desktop = toolMessage('tool-preview',receipt);
  await update({demo:false,messages:[desktop]});
  const summary = page.locator('details.tool summary span').first();
  assert.equal(await summary.textContent(),'Desktop · 3 inputs sent · screen changed');
  await summary.click();
  assert.match(await page.locator('details.tool .receiptHint').innerText(),/do not confirm/);
  assert.equal(await page.locator('details.tool .reply').textContent(),desktop.text);
  await shot('desktop-receipt');
  await summary.click();
  receipt.shot.observation.change='unchanged';
  await update({messages:[toolMessage('tool-preview',receipt)]});
  assert.equal(await summary.textContent(),'Desktop · 3 inputs sent · no visible change');
  const paused = toolMessage('tool-preview',{...receipt,status:'failed',completed:2,unstarted:2,shot:null,
    results:[...receipt.results.slice(0,2),{kind:'type',index:3,ok:false,effect:'unverified'}]});
  paused.text+='\nA recovery note follows.';
  await update({messages:[paused]});
  assert.equal(await summary.textContent(),'Desktop · 2 of 5 steps · paused');
  assert.match(await page.locator('details.tool .receiptHint').textContent(),/before retrying/);
  await update({messages:[
    {id:'tool-preview',role:'tool',text:'Desktop batch\n{incomplete'},
    toolMessage('unknown',{status:'complete',results:[]}),
    toolMessage('opaque',{...receipt,results:[...receipt.results.slice(0,4),{index:5,kind:'unknown',ok:true}]}),
    {...desktop,id:'other',role:'worker'}
  ]});
  assert.deepEqual(await page.locator('#messages details summary span').allTextContents(),Array(4).fill('Desktop batch'));
  assert.equal(await page.locator('.receiptHint').count(),0);
  await update({demo:true,messages:[desktop]});
  assert.match(await summary.textContent(),/3 inputs simulated/);
  await page.setViewportSize({width:360,height:390});
  assert.equal(await page.evaluate(()=>document.body.scrollWidth),360);
  assert.equal(errors.length, 0, errors.join('\n'));
  console.log('PASS: v025 local desktop receipts, mixed RTL/LTR, queued and expired mic states, cache coverage, title search, keyboard focus, 1080p, dark mode, renderer citations/search, direct dictation and hands-free disclosure, configurable hotkey, chat rename, built-in Whisper languages, offline dictation, trace consent and deletion, and local microphone feedback, right-side drawer, attachments, busy steering, dictation, hands-free draft preservation, skills, sessions, usage, safe Markdown, local previews, Stop, and compact layout');
} finally {
  await browser.close();
}
