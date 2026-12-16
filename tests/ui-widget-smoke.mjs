import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const {chromium} = createRequire(import.meta.url)('playwright');
const browser = await chromium.launch({executablePath:process.env.CHROMIUM,headless:true,args:['--disable-gpu']});
try {
  const page = await browser.newPage({viewport:{width:360,height:76}});
  const errors = [];
  page.on('pageerror',err=>errors.push(String(err)));
  page.on('console',message=>{if(message.type()==='error')errors.push(message.text());});
  await page.addInitScript(()=>{
    let cb;
    window.testCalls = [];
    window.testState = state => cb({type:'state',state});
    window.bridge = {
      listen(fn){cb=fn;return ()=>{}},
      async call(name) {
        window.testCalls.push(name);
        if (name === 'state') return {active:true,status:'starting',shortcut:'F9'};
        if (name === 'stopHandsfree' || name === 'restoreMain') return {ok:true};
        throw Error('Unexpected widget method');
      }
    };
  });
  await page.goto(new URL('../ui/widget.html',import.meta.url).href);
  await page.waitForFunction(()=>document.querySelector('#widgetStatus').textContent.startsWith('Starting'));
  assert(!(await page.locator('#widgetLevel').isVisible()));
  const next = values=>page.evaluate(values=>window.testState(values),values);
  await next({active:true,status:'listening',level:0,shortcut:'F9'});
  assert.equal(await page.locator('#widget.signal').count(),0);
  await next({active:true,status:'listening',level:54,shortcut:'F9',detail:'On-device microphone'});
  assert.equal(await page.locator('#widget.signal').count(),1);
  assert.equal(await page.locator('#widgetLevel').evaluate(el=>el.value),54);
  assert.equal(await page.locator('#widgetStop').getAttribute('aria-keyshortcuts'),'Escape F9');
  if(process.env.SCREENSHOTS) await page.screenshot({path:process.env.SCREENSHOTS+'/widget-listening.png'});
  await next({active:true,status:'transcribing',detail:'Finishing last phrase'});
  assert.equal(await page.locator('#widgetStatus').textContent(),'Transcribing locally…');
  assert.equal(await page.locator('#widgetDetail').textContent(),'Finishing last phrase');
  await next({active:true,status:'acting',detail:'A task is in progress'});
  assert.equal(await page.locator('#widgetStatus').textContent(),'Working…');
  await next({active:true,status:'rejected',detail:'No text was sent. Try a shorter phrase.'});
  assert.match(await page.locator('#widgetStatus').textContent(),/Not recognized/);
  await next({active:true,status:'acting',detail:'Working',heard:'پنجره را باز کن',reply:'پنجره باز شد.',replying:true});
  assert.equal(await page.locator('#widgetReply').evaluate(el=>getComputedStyle(el).direction),'rtl');
  assert.equal(await page.locator('#widgetDetail').textContent(),'Working','reply never mixes into the status line');
  await next({active:true,status:'listening',detail:'Listening'});
  assert(await page.locator('#widgetTalk').isHidden(),'no phrase means no conversation area');
  await next({active:false,status:'error',detail:'Microphone is unavailable'});
  assert.match(await page.locator('#widgetDetail').textContent(),/Microphone/);
  await page.locator('#widgetRestore').click();
  await page.locator('#widgetStop').click();
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(()=>window.testCalls),['state','restoreMain','stopHandsfree','stopHandsfree']);
  assert.equal(await page.evaluate(()=>document.body.scrollWidth),360);
  assert.equal(await page.evaluate(()=>document.body.scrollHeight),76);
  await page.setViewportSize({width:390,height:82});
  const shortcut = 'Ctrl+Alt+Backspace';
  const deadline = Date.now()+120000;
  for (const level of [0,12,38,23,50,88,30,52,14]) {
    await next({active:true,status:'speech',level,shortcut,detail:'Speak, then pause.',expiresAt:deadline});
  }
  assert.equal(await page.locator('#wave').isVisible(),true);
  assert.equal(await page.locator('#wave path').count(),9);
  assert.equal(await page.locator('#widgetShortcut').textContent(),shortcut);
  assert(await page.locator('#widgetTimer').isVisible());
  if(process.env.SCREENSHOTS) await page.screenshot({path:process.env.SCREENSHOTS+'/widget-speech.png'});
  await next({active:true,status:'queued',depth:3,level:0,shortcut,detail:'Paused for local decoding.',expiresAt:deadline});
  assert.equal(await page.locator('#widgetStatus').textContent(),'3 phrases queued');
  assert.equal(await page.locator('#widget.signal').count(),0,'no new level means no current signal');
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});
  if(process.env.SCREENSHOTS) await page.screenshot({path:process.env.SCREENSHOTS+'/widget-queue.png'});
  await next({active:true,status:'expired',level:77,shortcut,detail:'Start the microphone again when you are ready.'});
  assert(await page.locator('#widgetTimer').isHidden());
  assert(await page.locator('#widgetLevel').isHidden());
  assert(await page.locator('#wave').isHidden());
  assert.match(await page.locator('#widgetStatus').textContent(),/20-minute limit/);
  await next({active:false,status:'stopped',code:'queue-full',level:53,detail:'Check for missing phrases.'});
  assert.match(await page.locator('#widgetStatus').textContent(),/queue full/);
  assert.equal(await page.evaluate(()=>document.body.scrollWidth),390);
  assert.equal(await page.evaluate(()=>document.body.scrollHeight),82);
  await page.setViewportSize({width:560,height:214});
  await next({active:true,status:'acting',detail:'Working',heard:'Open Notepad and type hello',reply:'',replying:false});
  assert(await page.locator('#widgetTalk').isVisible());
  assert.equal(await page.locator('#widgetReply').textContent(),'Thinking…','a new phrase starts with an empty reply');
  await next({active:true,status:'acting',detail:'Working',heard:'Open Notepad and type hello',reply:'I opened Notepad. '.repeat(30),replying:true});
  assert.equal(await page.locator('#widgetReply.streaming').count(),1);
  assert(await page.locator('#widgetReply').evaluate(el=>el.scrollTop>0),'long reply scrolls to the newest text');
  if(process.env.SCREENSHOTS) await page.screenshot({path:process.env.SCREENSHOTS+'/widget-talk.png'});
  assert.equal(await page.evaluate(()=>document.body.scrollWidth),560);
  assert.equal(await page.evaluate(()=>document.body.scrollHeight),214);
  assert.deepEqual(errors,[]);
  console.log('PASS: v025 waveform, shortcut, limits, 390×82, 560×214 conversation, filtered widget state, actual signal and status, Escape/Stop/Restore, 360×76 fit');
} finally {await browser.close();}
