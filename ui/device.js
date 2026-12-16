'use strict';

// Renderer for metadata-only screen checks and an ephemeral local mic sample.
// Nothing on this surface sends a prompt or dispatches a Windows action.
function mountDeviceCheck({bridge,appState,appIdle}) {
  const $ = id => document.getElementById(id);
  const dialog = $('deviceDialog');
  const language = $('deviceMicLanguage');
  const oneLine = (value,max) => typeof value === 'string' ?
    value.slice(0,max).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/gu,' ').trim() : '';
  const seconds = value => value < 1000 ? (value && value < 1 ? '<1' : Math.round(value)) + ' ms' : (value/1000).toFixed(1) + ' s';
  const duration = value => Number.isFinite(value) && value >= 0 && value <= 86400000 ? value : null;
  const whole = (value,min,max) => Number.isSafeInteger(value) && value >= min && value <= max ? value : null;
  const languages = ['auto','en','fa'];
  const captureStates = ['idle','checking','pass','error'];
  const micLabels = {
    idle:['Not checked','neutral'],
    starting:['Starting…','active'],
    listening:['Listening','active'],
    speech:['Hearing you','active'],
    transcribing:['Transcribing…','active'],
    queued:['Phrases queued','active'],
    heard:['Transcript ready','positive'],
    'no-match':['Not recognized','warning'],
    'no-signal':['No mic signal','warning'],
    expired:['Check timed out','warning'],
    stopped:['Mic off','neutral'],
    error:['Check failed','warning']
  };
  let snapshot = null, error = '', inFlight = null, opener, exitWaiting = false;
  let lastIdle = false, viewRegistered = false, epoch = 0, published = 0;

  function parse(value) {
    if (typeof value?.demo !== 'boolean' || typeof value.canRun !== 'boolean') return null;
    const {capture:c,mic:m} = value;
    return {
      demo:value.demo,
      canRun:value.canRun,
      shortcut:oneLine(value.shortcut,60),
      capture:{
        state:captureStates.includes(c?.state) ? c.state : 'idle',
        displays:whole(c?.displays,1,128),
        width:whole(c?.width,1,65536),
        height:whole(c?.height,1,65536),
        ms:duration(c?.ms),
        message:oneLine(c?.message,400)
      },
      mic:{
        state:Object.hasOwn(micLabels,m?.state) ? m.state : 'idle',
        level:Number.isFinite(m?.level) ? Math.min(100,Math.max(0,m.level)) : null,
        depth:whole(m?.depth,1,64),
        text:oneLine(m?.text,800),
        ms:duration(m?.ms),
        elapsedMs:duration(m?.elapsedMs),
        message:oneLine(m?.message,400),
        language:languages.includes(m?.language) ? m.language : null
      }
    };
  }
  function text(id,value) {
    if ($(id).textContent !== value) $(id).textContent = value;
  }
  function show(id,visible) { $(id).hidden = !visible; }
  function badge(id,label,tone='neutral') {
    text(id,label);
    $(id).dataset.tone = tone;
  }
  function stopIsPending() { return inFlight === 'stopDeviceCheck' || exitWaiting; }
  function render() {
    if (!dialog.open) return;
    const demo = snapshot?.demo === true || appState()?.demo === true;
    const capture = snapshot?.capture || {state:'idle'};
    const mic = snapshot?.mic || {state:'idle'};
    const appReady = appIdle();
    const startingScreen = inFlight === 'checkDesktop';
    const startingMic = inFlight === 'startMicCheck';
    const screenBusy = capture.state === 'checking' || startingScreen;
    const micBusy = startingMic || ['starting','listening','speech','transcribing','queued'].includes(mic.state) ||
      (['no-match','no-signal'].includes(mic.state) && snapshot?.canRun === false && appReady && !screenBusy);
    const canRun = snapshot?.canRun === true && appReady && !screenBusy && !micBusy && !inFlight && !exitWaiting;
    text('deviceMode',demo ? 'Demo · Simulated' : 'On this PC');
    $('deviceMode').classList.toggle('simulated',demo);
    text('deviceIntro',demo ? 'Simulate a screen and mic check. No devices or account are used.' :
      'Check the screen and microphone without signing in. Nothing here goes to ChatGPT.');
    const problem = error || (!appReady ? 'Finish any chat, dictation, or hands-free work before running a device check.' :
      !snapshot && !stopIsPending() ? 'Reading check status…' :
      snapshot?.canRun === false && !micBusy && !screenBusy && !stopIsPending() ? 'A device check isn’t available right now.' : '');
    text('deviceProblem',problem);
    show('deviceProblem',Boolean(problem));

    badge('deviceScreenStatus', screenBusy ? 'Checking…' : capture.state === 'pass' ? (demo ? 'Simulated' : 'Captured') :
      capture.state === 'error' ? 'Check failed' : 'Not checked',
    screenBusy ? 'active' : capture.state === 'pass' ? 'positive' : capture.state === 'error' ? 'warning' : 'neutral');
    text('deviceScreenNote',capture.state === 'error' && !screenBusy ? capture.message || 'Could not check the screen. Make sure the Windows desktop is unlocked.' :
      demo ? 'Uses a sample result. It doesn’t take a screenshot.' : 'Checks a tiny screen sample without saving it or moving your mouse.');
    const screenFacts = capture.state === 'pass' && !screenBusy ? [
      capture.width && capture.height ? capture.width + ' × ' + capture.height + ' sample' : '',
      capture.displays ? capture.displays + (capture.displays === 1 ? ' display' : ' displays') + ' detected' : '',
      !demo && capture.ms != null ? seconds(capture.ms) + ' check time' : ''
    ].filter(Boolean).join(' · ') : '';
    text('deviceScreenResult',screenFacts);
    show('deviceScreenResult',Boolean(screenFacts));
    $('deviceScreenRun').disabled = !canRun;
    text('deviceScreenRun',demo ? 'Simulate screen check' : capture.state === 'idle' || screenBusy ? 'Check screen' : 'Check screen again');

    let [headline,tone] = micLabels[mic.state];
    if (mic.state === 'queued' && mic.depth) headline = mic.depth + (mic.depth === 1 ? ' phrase queued' : ' phrases queued');
    if (startingMic && mic.state === 'idle') { headline = 'Starting…'; tone = 'active'; }
    if (stopIsPending()) { headline = 'Stopping…'; tone = 'active'; }
    badge('deviceMicStatus',headline,tone);
    const micHint = ({
      idle:demo ? 'Uses a sample transcript. It doesn’t listen to the microphone.' : 'Speak one short phrase, then pause. It won’t be sent as a chat.',
      starting:demo ? 'Preparing a sample transcript.' : 'Loading the local recognizer.',
      listening:'Speak one short phrase, then pause.',
      speech:'Your mic is picking up speech.',
      transcribing:'Converting the phrase to text on this PC.',
      queued:'Pause while the recognizer catches up.',
      heard:demo ? 'Sample only. No microphone was used.' : 'The mic is off. Review what the local model heard.',
      'no-match':'Try a shorter phrase or switch from Automatic to your language.',
      'no-signal':'Check the default Windows input and microphone access for desktop apps.',
      expired:'The check reached its time limit. Start another when you’re ready.',
      stopped:'The microphone is off. You can run another test.',
      error:'Could not start the local mic check. Check your input in Windows Sound settings.'
    })[mic.state];
    text('deviceMicNote',stopIsPending() ? 'Ending the local check.' : mic.message || micHint);
    show('deviceSample',!demo && !stopIsPending() && !['heard','error','expired'].includes(mic.state));
    show('deviceEnglishSample',language.value !== 'fa');
    show('devicePersianSample',language.value === 'fa');
    show('deviceMicSignal',!demo && micBusy && !stopIsPending() && mic.level != null);
    $('deviceMicLevel').value = mic.level ?? 0;
    const transcript = !stopIsPending() && mic.state === 'heard' ? mic.text : '';
    text('deviceTranscript',transcript);
    show('deviceTranscriptWrap',Boolean(transcript));
    const micTime = !stopIsPending() && !demo ? (
      mic.state === 'heard' && mic.ms != null ? 'Recognized ' + seconds(mic.ms) + ' after detecting the pause.' :
      mic.elapsedMs != null ? seconds(mic.elapsedMs) + ' to start the recognizer.' : ''
    ) : '';
    text('deviceMicTime',micTime);
    show('deviceMicTime',Boolean(micTime));
    $('deviceMicRun').disabled = !canRun;
    language.disabled = !canRun;
    text('deviceMicRun',demo ? 'Simulate mic check' : mic.state === 'idle' || micBusy ? 'Check mic' : 'Check mic again');
    show('deviceStop',screenBusy || micBusy);
    show('deviceMicRun',!micBusy);
    $('deviceStop').disabled = stopIsPending();
    $('deviceClose').disabled = exitWaiting;
    const shortcut = snapshot ? snapshot.shortcut : oneLine(appState()?.stopHotkey?.effective,60);
    text('deviceShortcut','Esc closes this window and stops the check.' + (shortcut ? ' Global Stop: ' + shortcut + '.' : ''));
  }
  function accept(detail) {
    if (!dialog.open || exitWaiting) return;
    const next = parse(detail);
    if (!next) return;
    published++;
    snapshot = next;
    render();
  }
  async function run(name,payload) {
    if (!dialog.open || inFlight || exitWaiting) return;
    const request = epoch, revision = published;
    inFlight = name;
    error = '';
    if ((name === 'startMicCheck' || name === 'checkDesktop') && snapshot) snapshot.mic.text = '';
    render();
    try {
      const result = await bridge.call(name,payload);
      if (request !== epoch || !dialog.open) return;
      if (result?.ok === false) throw Error(result.error);
      if (revision === published) {
        const next = parse(result);
        if (!next) throw Error('The device check returned an unreadable result.');
        snapshot = next;
      }
    } catch (problem) {
      if (request === epoch && dialog.open) {
        error = oneLine(problem?.message,400) || 'The device check isn’t available. Try opening it again.';
      }
    } finally {
      if (request === epoch && dialog.open) {
        inFlight = null;
        render();
        if (name === 'startMicCheck' && document.activeElement === document.body && !$('deviceStop').hidden) $('deviceStop').focus();
      }
    }
  }
  async function stop(close=false) {
    if (!dialog.open || stopIsPending()) return;
    const request = ++epoch, revision = published;
    if (snapshot) snapshot.mic.text = '';
    inFlight = 'stopDeviceCheck';
    exitWaiting = close;
    error = '';
    render();
    try {
      const result = await bridge.call('stopDeviceCheck',{close});
      if (request !== epoch || !dialog.open) return;
      if (result?.ok === false) throw Error(result.error);
      if (close) {
        viewRegistered = false;
        dialog.close();
      } else {
        const next = revision === published ? parse(result) : snapshot;
        if (!next) throw Error('No status returned.');
        snapshot = next;
      }
    } catch {
      if (request === epoch && dialog.open) {
        error = 'Couldn’t confirm the check stopped. Try Stop again or use your global Stop shortcut.';
      }
    } finally {
      if (request === epoch && dialog.open) {
        inFlight = null;
        exitWaiting = false;
        render();
        if (!$('deviceMicRun').disabled) $('deviceMicRun').focus({preventScroll:true});
      }
    }
  }
  function open(event) {
    if (dialog.open || !appState()) return;
    epoch++;
    snapshot = inFlight = null;
    lastIdle = appIdle();
    viewRegistered = true;
    exitWaiting = false;
    error = '';
    opener = event.currentTarget;
    language.value = languages.includes(appState().voiceLanguage) ? appState().voiceLanguage : 'auto';
    const fromPreferences = opener.id === 'openDeviceCheck';
    $('deviceClose').setAttribute('aria-label',fromPreferences ? 'Back to Preferences' : 'Close device check');
    dialog.showModal();
    $('deviceTitle').focus({preventScroll:true});
    dialog.querySelector('.deviceBody').scrollTop = 0;
    void run('readDeviceCheck');
  }
  for (const trigger of document.querySelectorAll('[data-device-check]')) trigger.addEventListener('click',open);
  language.onchange = render;
  $('deviceScreenRun').onclick = () => run('checkDesktop');
  $('deviceMicRun').onclick = () => run('startMicCheck',{language:language.value});
  $('deviceStop').onclick = () => stop();
  $('deviceClose').onclick = () => stop(true);
  dialog.oncancel = event => { event.preventDefault(); void stop(true); };
  dialog.onclick = event => {
    if (event.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) void stop(true);
  };
  dialog.onclose = () => {
    if (dialog.open) return;
    // Also cover a browser/native close that did not go through the buttons.
    if (viewRegistered) void bridge.call('stopDeviceCheck',{close:true}).catch(()=>{});
    epoch++;
    snapshot = inFlight = null;
    error = '';
    exitWaiting = viewRegistered = false;
    text('deviceTranscript','');
    $('deviceMicLevel').value = 0;
    show('deviceTranscriptWrap',false);
    if (opener?.getClientRects().length && !opener.disabled) opener.focus({preventScroll:true});
    else $('preferences').focus({preventScroll:true});
    opener = null;
  };
  return {
    get open(){ return dialog.open; },
    stop,
    accept,
    refresh() {
      if (!dialog.open) return;
      const now = appIdle();
      const unlocked = now && !lastIdle;
      lastIdle = now;
      if (unlocked && !inFlight && !exitWaiting) void run('readDeviceCheck');
      else render();
    }
  };
}
