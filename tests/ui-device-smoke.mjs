// Optional local check: CHROMIUM=/path/to/chromium node tests/ui-device-smoke.mjs
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium} = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({executablePath:process.env.CHROMIUM,headless:true,args:['--disable-gpu']});
try {
  const page = await browser.newPage({viewport:{width:900,height:760}});
  page.setDefaultTimeout(6000);
  const errors = [];
  const remote = [];
  page.on('pageerror',error=>errors.push(String(error)));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  page.on('request',req=>{if(/^https?:/u.test(req.url()))remote.push(req.url());});
  await page.addInitScript(()=>{
    let cb, screenResolve, micResolve;
    const app = {demo:false,connected:false,busy:false,desktop:false,authBusy:false,compact:false,notice:'',voice:'off',
      voiceLanguage:'auto',voiceDetail:{status:'stopped'},fps:1,threshold:50000,
      stopHotkey:{requested:'F9',effective:'F9'},models:[],model:'',messages:[],workers:[],
      sessionId:'test',sessions:[{id:'test',label:'New Chat'}]};
    const check = {demo:false,shortcut:'F9',canRun:true,capture:{state:'idle'},mic:{state:'idle'}};
    const snapshot = () => structuredClone({...check,demo:app.demo,canRun:!app.busy && check.canRun});
    const push = () => cb({type:'state',state:structuredClone(app)});
    const sendDevice = () => cb({type:'device-check',detail:snapshot()});
    window.calls = [];
    window.appChange = input => {Object.assign(app,input);push();};
    window.stopError = false;
    window.delayStart = false;
    window.screenDone = data => {
      check.capture = data;
      check.canRun = true;
      sendDevice();
      screenResolve?.(snapshot());
      screenResolve = null;
    };
    window.micChange = (data,canRun=false) => {
      check.mic = data;
      check.canRun = canRun;
      sendDevice();
    };
    window.lateStart = () => {
      micResolve?.({...snapshot(),canRun:false,mic:{state:'listening',text:'Never show stale text'}});
      micResolve = null;
    };
    window.bridge = {
      listen(fn) {cb=fn; return ()=>{};},
      async call(name,payload) {
        window.calls.push({name,payload});
        switch (name) {
          case 'state':return structuredClone(app);
          case 'readDeviceCheck':return snapshot();
          case 'checkDesktop':
            if (app.demo) {
              window.screenDone({state:'pass',width:32,height:32,displays:1,ms:11});
              return snapshot();
            }
            check.capture={state:'checking'};
            check.canRun=false;
            sendDevice();
            return new Promise(resolve=>{screenResolve=resolve;});
          case 'startMicCheck':
            if (app.demo) {
              window.micChange({state:'heard',text:'Sample transcript.',language:payload.language,level:55,ms:123},true);
              return snapshot();
            }
            window.micChange({state:'listening',level:0,elapsedMs:150,language:payload.language});
            if (window.delayStart) return new Promise(resolve=>{micResolve=resolve;});
            return snapshot();
          case 'stopDeviceCheck':
            if (window.stopError) {window.stopError=false;return {ok:false,error:'Simulated stop error.'};}
            check.canRun=true;
            if (check.capture.state==='checking') check.capture={state:'idle'};
            check.mic={state:'stopped'};
            sendDevice();
            return snapshot();
          case 'traceStatus':return {active:false};
          case 'listVoiceLanguages':return {cultures:['auto','en','fa']};
          default:throw Error('Unexpected bridge action: '+name);
        }
      }
    };
  });
  const q = id => page.locator('#'+id);
  const click = id => q(id).click();
  const text = id => q(id).textContent();
  const evaluate = (fn,args) => page.evaluate(fn,args);
  const closed = () => page.waitForFunction(()=>!document.querySelector('#deviceDialog').open);
  const shot = async name => {if (process.env.SCREENSHOTS) await page.screenshot({path:process.env.SCREENSHOTS+'/'+name+'.png'});};
  await page.goto(new URL('../ui/index.html',import.meta.url).href);
  await q('tryDeviceCheck').waitFor();
  assert(await q('signIn').isVisible());
  await shot('device-entry');
  await click('tryDeviceCheck');
  await q('deviceScreenRun').waitFor();
  assert.equal(await evaluate(()=>document.activeElement.id),'deviceTitle');
  assert.deepEqual(await evaluate(()=>window.calls.map(c=>c.name)),['state','readDeviceCheck']);
  assert.equal(await text('deviceMode'),'On this PC');
  assert.match(await text('deviceIntro'),/Nothing here goes to ChatGPT/);
  await click('deviceScreenRun');
  assert.match(await text('deviceScreenStatus'),/Checking/);
  assert(await q('deviceMicRun').isDisabled());
  assert(await q('deviceStop').isVisible());

  await evaluate(()=>window.screenDone({state:'error',message:'Windows desktop is locked.'}));
  assert.equal(await text('deviceScreenStatus'),'Check failed');
  assert.match(await text('deviceScreenNote'),/Windows desktop is locked/);
  await click('deviceScreenRun');
  await evaluate(()=>window.screenDone({state:'pass',width:32,height:32,displays:2,ms:122,pixels:'Never show pixels'}));
  assert.equal(await text('deviceScreenStatus'),'Captured');
  assert.match(await text('deviceScreenResult'),/32 × 32 sample.*2 displays.*122 ms check time/);
  assert.equal(await q('deviceDialog').locator('img').count(),0);

  await q('deviceMicLanguage').selectOption('fa');
  assert(await q('devicePersianSample').isVisible());
  await click('deviceMicRun');
  assert.equal(await text('deviceMicStatus'),'Listening');
  assert(await q('deviceMicLanguage').isDisabled());
  assert(await q('deviceMicSignal').isVisible());
  assert.match(await text('deviceMicTime'),/150 ms to start/);
  assert(await q('deviceScreenRun').isDisabled());
  await evaluate(()=>window.micChange({state:'speech',level:180,language:'fa'}));
  assert.equal(await q('deviceMicLevel').evaluate(el=>el.value),100,'clamped live meter');
  assert.equal(await text('deviceMicStatus'),'Hearing you');
  await shot('device-listening');
  await evaluate(()=>window.micChange({state:'transcribing',level:40,text:'Discard this partial'}));
  assert(await q('deviceTranscriptWrap').isHidden());
  await evaluate(()=>window.micChange({state:'queued',depth:2}));
  assert.equal(await text('deviceMicStatus'),'2 phrases queued');
  await evaluate(()=>window.micChange({state:'no-signal',level:0},false));
  assert(await q('deviceStop').isVisible());
  assert.match(await text('deviceMicNote'),/default Windows input/);
  await evaluate(()=>window.micChange({state:'heard',text:'این یک آزمایش میکروفون است. <img src="unused">',ms:487,language:'fa'},true));
  assert.equal(await text('deviceMicStatus'),'Transcript ready');
  assert.equal(await q('deviceTranscript').evaluate(el=>getComputedStyle(el).direction),'rtl');
  assert.match(await text('deviceTranscript'),/<img src=/,'raw text, not HTML');
  assert.equal(await q('deviceDialog').locator('img').count(),0);
  assert.match(await text('deviceMicTime'),/487 ms after detecting the pause/);
  assert(await q('deviceMicSignal').isHidden(),'the mic is no longer on');
  assert.equal(await q('composer').inputValue(),'','no chat side effect');
  assert.equal((await evaluate(()=>window.calls.find(c=>c.name==='startMicCheck'))).payload.language,'fa');
  await evaluate(()=>window.micChange({state:'heard',text:'این یک آزمایش میکروفون است.',ms:487,language:'fa'},true));
  await shot('device-transcript');

  await click('deviceClose');
  await closed();
  assert.equal(await evaluate(()=>document.activeElement.id),'tryDeviceCheck');
  assert.equal(await text('deviceTranscript'),'');
  assert.deepEqual(await evaluate(()=>window.calls.at(-1)),{name:'stopDeviceCheck',payload:{close:true}});
  await click('tryDeviceCheck');
  await click('deviceClose');
  await closed();
  assert.deepEqual(await evaluate(()=>window.calls.at(-1)),{name:'stopDeviceCheck',payload:{close:true}},'even a read-only open closes the IPC viewer');
  await evaluate(()=>window.appChange({busy:true}));
  await click('preferences');
  await q('tab-voice').click();
  await click('openDeviceCheck');
  assert.equal(await q('deviceClose').getAttribute('aria-label'),'Back to Preferences');
  assert(await q('deviceMicRun').isDisabled(),'never starts mid-task');
  assert(await q('deviceScreenRun').isDisabled());
  assert.match(await text('deviceProblem'),/Finish any chat/);
  await evaluate(()=>window.appChange({busy:false}));
  await page.waitForFunction(()=>!document.querySelector('#deviceScreenRun').disabled);
  await evaluate(()=>window.delayStart = true);
  await click('deviceMicRun');
  await q('deviceStop').waitFor();
  await page.keyboard.press('Escape');
  await closed();
  await evaluate(()=>window.lateStart());
  assert.equal(await text('deviceTranscript'),'');
  assert(await q('panel').isVisible(),'Esc goes back to Preferences');
  assert.equal(await evaluate(()=>document.activeElement.id),'openDeviceCheck');
  await click('close');

  await click('tryDeviceCheck');
  await evaluate(()=>window.delayStart=false);
  await click('deviceMicRun');
  await evaluate(()=>window.stopError=true);
  await page.keyboard.press('F9');
  await page.waitForFunction(()=>document.querySelector('#deviceProblem').textContent.includes('confirm'));
  await click('deviceStop');
  assert(await q('deviceMicRun').isEnabled());
  assert.equal(await text('deviceMicStatus'),'Mic off');
  assert(await q('deviceDialog').isVisible());
  assert.deepEqual(await evaluate(()=>window.calls.at(-1)),{name:'stopDeviceCheck',payload:{close:false}});
  await click('deviceClose');
  await closed();

  await evaluate(()=>window.appChange({demo:true,connected:true}));
  await click('tryDeviceCheck');
  assert.equal(await text('deviceMode'),'Demo · Simulated');
  await click('deviceScreenRun');
  assert.equal(await text('deviceScreenStatus'),'Simulated');
  assert.doesNotMatch(await text('deviceScreenResult'),/ms check time/,'demo time is not a measured hardware result');
  await click('deviceMicRun');
  assert.equal(await text('deviceTranscript'),'Sample transcript.');
  assert.match(await text('deviceMicNote'),/No microphone was used/);
  assert(await q('deviceMicTime').isHidden());
  await page.setViewportSize({width:360,height:390});
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
  await shot('device-compact');
  assert.equal(await evaluate(()=>document.body.scrollWidth),360);
  assert.equal(await q('deviceDialog').evaluate(el=>el.scrollWidth-el.clientWidth),0);
  await click('deviceClose');

  await page.setViewportSize({width:900,height:760});
  await evaluate(()=>window.appChange({timing:{status:'steered',elapsedMs:1420,
    requestMs:312,firstTextMs:865,firstDesktopMs:1090,firstViewMs:1604,voiceDecodeMs:240}}));
  await click('activity');
  assert(await q('runTiming').isVisible());
  assert.equal(await text('timingStatus'),'Demo · Steered');
  assert.match(await text('timingMilestones'),/865 ms/);
  assert.match(await text('timingMilestones'),/Speech decode240 ms/);
  assert.doesNotMatch(await text('timingMilestones'),/First post-action view/,'not a valid turn-relative time');
  assert.match(await text('runTiming'),/doesn’t confirm the requested change/);
  await shot('run-timing');
  await page.setViewportSize({width:430,height:600});
  assert.equal(await q('messageStats').evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),3);
  await shot('run-timing-compact');

  await evaluate(()=>window.appChange({timing:null}));
  assert(await q('runTiming').isHidden(),'no inference about unavailable milestone data');
  assert.deepEqual(remote,[],'no network requests');
  assert.deepEqual(errors,[]);
  assert(await evaluate(()=>window.calls.every(c=>['state','readDeviceCheck','checkDesktop','startMicCheck','stopDeviceCheck','traceStatus','listVoiceLanguages'].includes(c.name))));
  console.log('PASS: device onboarding offline, opt-in metadata-only screen checks, no assistant conflicts, mic rehearsal states and ephemeral RTL transcript, nested Escape/focus, cancellation races, hotkey stop/retry, simulated privacy boundary, compact fit, and measured run timing');
} finally {await browser.close();}
