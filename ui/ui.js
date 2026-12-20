'use strict';

// No network access or arbitrary HTML. The isolated preload owns all app operations.
const $ = id => document.getElementById(id);
const app = window.bridge;
const composer = $('composer');
const chat = $('conversation');
const panel = $('panel');
const previewDialog = $('previewDialog');
const modelsDialog = $('modelsDialog');
const titles = {settings: 'Preferences', models: 'Choose a model', sessions: 'Chats', activity: 'Activity', handsfree: 'Hands-free', live: 'Live voice', skills: 'Skills'};
const pending = new Set();
const displayed = new Map();
let state;
let activePanel;
let prefSection = 'general';
const prefKey = 'gb.prefSection';
let follow = true;
let modelSignature = '';
let attachmentSignature = '';
let skillChipsSignature = '';
let skillsSignature = '';
let sessionSignature = '';
let previewSequence = 0;
let usageTimer;
let traceTimer;
let traceRefreshAt = 0;
const traceOps = ['traceSet','traceClear','traceOpen'];
const drafts = new Map();
const draftVoiceSources = new Map();
let dictatedFragments = [];
const sessionOps = ['newSession','switchSession','clearSession','renameSession'];
const defaultHotkey = 'Ctrl+Alt+Backspace';
let voiceModeRequested;
let handsfreeDisclosed = false;
let liveDisclosed = false;
let liveSignature = '';
// Preferences → MCP server: redraw signature and the open "Make a new key?" question.
let mcpSignature = '', mcpKeyAsk = false;
const liveOther = {voice: false};
// The list and Other… box of the Live voice. The Live voice model and the transcription model have no Other… (only added models).
const LIVE_IDS = {voice: ['liveVoice','liveVoiceOther']};
// The realtime transcription choice "Whisper on this PC" (LIVE_WHISPER in app/live.mjs).
const LIVE_WHISPER = 'whisper:local';
const liveAutoTried = new Set();
const voiceLabels = {off:'Microphone off', starting:'Starting microphone…', dictate:'Dictation on', handsfree:'Hands-free on', live:'Live on'};
let lastNotice = '';
let lastVoiceStatus = '';
let voiceCulture = '';
let lastVoiceFeedback = '';
let lastVoiceFeedbackUntil = 0;
let feedbackCode = '';
let timerTick;
let voiceReset;
let rejectedSpeech = 0;
let voiceLanguageSignature = '';
let lookedUpLanguages = false;
let frame;
let askKey = '';
const devices = mountDeviceCheck({
  bridge:app,
  appState:() => state,
  appIdle:() => Boolean(state) && !state.authBusy && !pending.has('signIn') &&
    !pending.has('disconnect') && !pending.has('send') && !active() && !state.steering &&
    !state.desktop && !handsfreeActive() && !liveActive() && state.voice === 'off'
});

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', '#' + name);
  svg.setAttribute('aria-hidden', 'true');
  svg.append(use);
  return svg;
}
function show(id, visible) { $(id).hidden = !visible; }
function setText(id, value) { if ($(id).textContent !== value) $(id).textContent = value; }
// A list redraw removes the focused row, and Chromium then moves the page around it (Models & servers jumped on every switch click).
// Call before the redraw; the returned function puts the page that holds the list back where it was.
function keepScroll(list) {
  const box = list.closest('#settingsPages, #panelBody'), top = box ? box.scrollTop : 0;
  return () => { if (box && box.scrollTop !== top) box.scrollTop = top; };
}
function guide(text, error = false) {
  $('panelNotice').textContent = text;
  $('panelNotice').classList.toggle('error', error);
  show('panelNotice', !!text && panel.open);
  // The Models popup makes Preferences inert, so its errors are shown in the popup too.
  if (text && modelsDialog.open) { $('modelsDialogStatus').textContent = text; $('modelsDialogStatus').classList.toggle('error', error); }
}
function notice(text, error = false, details = '') {
  $('feedback').classList.toggle('error', error);
  $('notice').textContent = text || '';
  $('noticeDetails').open = false;
  $('noticeDetailText').textContent = details;
  show('noticeDetails', Boolean(text && details));
  show('feedback', !!text);
  guide(text || '', error);
}
async function call(name, payload, onSuccess) {
  const key = name === 'microphone' && payload?.mode === 'off' ? 'micOff' : name;
  if (pending.has(key)) return false;
  pending.add(key);
  controls();
  try {
    const result = await app.call(name, payload);
    if (result?.ok === false) throw Error(result.error || 'The action could not be completed.');
    onSuccess?.(result);
    return true;
  } catch (error) {
    notice(error.message || String(error), true);
    return false;
  } finally {
    pending.delete(key);
    controls();
  }
}
// Models of another provider carry its name, so two servers with the same model name stay apart.
function modelTitle(model) {
  return model?.provider && model.provider !== 'chatgpt' && model.providerLabel ? model.label + ' · ' + model.providerLabel : model?.label;
}
function currentModel() {
  return state.models.find(model => model.id === state.model);
}
function liveActive() { return state?.voice === 'live' || Boolean(state?.live) ||
  (state?.voice === 'starting' && voiceModeRequested === 'live'); }
function handsfreeActive() { return !liveActive() && (state?.voice === 'handsfree' || state?.widget?.active === true ||
  (state?.voice === 'starting' && voiceModeRequested === 'handsfree')); }
function liveProvider() { return state?.liveOptions?.find(option => option.id === state?.livePrefs?.provider); }
// Main-app dictation (record first, then convert): the record bar shows it. A recording is not work, so it never shows the Stop button.
function dictationActive() { return state?.voice === 'dictate' || (state?.voice === 'starting' && state?.voiceDetail?.dictation === true); }
function hotkeyMatch(event) {
  const shortcut = state?.stopHotkey?.effective ?? (!state?.stopHotkey ? defaultHotkey : null);
  if (!shortcut) return false;
  const parts = shortcut.toLowerCase().split('+');
  const key = event.code === 'Space' || event.key === ' ' ? 'space' : event.key.toLowerCase();
  return key === parts.at(-1) && event.ctrlKey === parts.includes('ctrl') && event.altKey === parts.includes('alt') &&
    event.shiftKey === parts.includes('shift') && !event.metaKey;
}
function renderHotkey() {
  const configured = state?.stopHotkey;
  const requested = configured?.requested || defaultHotkey;
  const effective = configured?.effective;
  // The requested key may have failed but a prior key can still be active.
  const registered = Boolean(effective);
  const pendingSave = pending.has('setStopHotkey');
  const select = $('stopHotkey');
  if (!pendingSave && Array.from(select.options).some(option => option.value === requested)) select.value = requested;
  select.disabled = pendingSave;
  const status = pendingSave ? 'Updating shortcut…' :
    !configured ? 'Use Stop or Esc in Glidebridge while the global shortcut is checked.' :
    !registered ? 'No global shortcut registered. Use Stop or Esc in Glidebridge.' :
    effective !== requested ? 'That shortcut was unavailable. Still using ' + effective + '.' :
    'Active: ' + effective + '.';
  setText('stopHotkeyStatus',status);
  setText('handsfreeStopHint', registered ? 'To stop immediately, press ' + effective + ' or click Stop on the widget.' :
    'To stop immediately, click Stop on the widget.');
  $('stop').title = registered ? 'Stop (Esc or ' + effective + ')' : 'Stop (Esc)';
  $('stop').setAttribute('aria-keyshortcuts',registered ? 'Escape ' + effective.replace('Ctrl','Control') : 'Escape');
}
function active() { return state?.busy || state?.workers.some(w => w.status === 'running'); }
function canStop() { return state && (active() || state.desktop || (state.voice !== 'off' && !dictationActive()) || handsfreeActive() || liveActive()); }
function sessionLock() {
  if (sessionOps.some(key => pending.has(key))) return 'Updating chats…';
  if (state.authBusy || pending.has('signIn') || pending.has('disconnect')) return 'Finish the account change first.';
  if (active() || state.steering || pending.has('send')) return 'Stop the current tasks before changing chats.';
  if (state.voice !== 'off') return dictationActive() ? 'Add or cancel the recording before changing chats.' : 'Turn off the microphone before changing chats.';

  if (pending.has('attachFiles') || pending.has('removeFile') || pending.has('selectSkill')) return 'Wait for the draft to finish updating.';
  return '';
}
const languageNames = new Intl.DisplayNames(['en'],{type:'language',languageDisplay:'dialect'});
function speakingLanguage(culture) {
  if (!culture) return '';
  try {
    const name = languageNames.of(culture);
    return name && name !== culture ? name + ' (' + culture + ')' : culture;
  } catch { return culture; }
}
const voiceTrouble = {
  runtime:'Local Whisper needs Microsoft’s Visual C++ x64 Redistributable. See the README for the official installer.',
  cpu:'This processor does not support the local Whisper build. You can still type or use optional Win+H.',
  language:'Choose Automatic, English, or Persian, then try again.',
  model:'The bundled Whisper model could not be loaded. Check the local log or reinstall Glidebridge.',
  microphone:'Check your default device in Windows Settings → System → Sound → Input, then allow desktop apps under Privacy & security → Microphone.',
  'startup-timeout':'Local recognition took too long to start. Try again, or open the log in Preferences.',
  helper:'The local speech helper could not start. Open the log in Preferences for details.',
  engine:'Local recognition stopped unexpectedly. Try again, or open the log in Preferences.'
};
function showMicTime() {
  const expiresAt = state?.live?.expiresAt ?? state?.voiceDetail?.expiresAt;
  const seconds = Number.isFinite(expiresAt) ? Math.max(0,Math.ceil((expiresAt-Date.now())/1000)) : 0;
  const running = state && state.voice !== 'off' && seconds > 0;
  show('voiceTimer', running);
  if (running) {
    const time = Math.floor(seconds/60) + ':' + String(seconds%60).padStart(2,'0');
    setText('voiceTimer',time);
    $('voiceTimer').title = time + ' left before the microphone turns off';
    $('voiceTimer').classList.toggle('lowTime',seconds <= 30);
    if (timerTick == null) timerTick = setInterval(showMicTime,1000);
  } else {
    clearInterval(timerTick);
    timerTick = undefined;
  }
}
function renderVoice() {
  const {voice, voiceDetail:detail, demo} = state;
  const status = typeof detail?.status === 'string' ? detail.status : '';
  const listening = voice !== 'off';
  const stopped = !listening || status === 'stopped' || status === 'error';
  const expired = stopped && detail?.code === 'expired';
  const full = stopped && detail?.code === 'queue-full';
  const failed = status === 'error' && !expired && !full;
  const queued = !stopped && status === 'queued';
  const depth = Number.isInteger(detail?.depth) && detail.depth > 0 ? detail.depth : 0;
  const noSignal = listening && !demo && status === 'no-signal';
  const mode = voiceLabels[voice] || voiceLabels.off;
  const live = detail?.live === true || voice === 'live';
  const liveName = state.live?.provider?.label || liveProvider()?.label || 'the provider';
  const liveStep = state.live?.status;
  const liveLabel = failed ? 'Live stopped' : expired ? 'Live time limit · ended' : stopped ? 'Microphone off' :
    voice === 'starting' || liveStep === 'starting' ? 'Connecting to ' + liveName + '…' :
    liveStep === 'speaking' ? 'Live · speaking' : liveStep === 'thinking' || liveStep === 'acting' ? 'Live · working' :
    'Live · ' + liveName;
  const isLiveAudio = !stopped && (status==='audio'||detail?.levelObserved===true) && Number.isFinite(detail?.level);
  const level = isLiveAudio ? Math.max(0,Math.min(100,detail.level)) : 0;
  if (stopped) {
    clearTimeout(voiceReset);
    voiceCulture = '';
    rejectedSpeech = 0;
    lastVoiceFeedback = '';
    lastVoiceFeedbackUntil = 0;
  } else if (typeof detail?.culture === 'string' && detail.culture) voiceCulture = detail.culture;
  if (listening && status !== lastVoiceStatus && (status === 'recognized' || status === 'rejected')) {
    lastVoiceFeedback = status;
    feedbackCode = detail?.code;
    lastVoiceFeedbackUntil = performance.now() + 1400;
    clearTimeout(voiceReset);
    voiceReset = setTimeout(() => { if (state) renderVoice(); }, 1450);
  }
  lastVoiceStatus = status;
  const held = !stopped && status !== 'speech' && !queued && status !== 'transcribing' && performance.now() < lastVoiceFeedbackUntil ? lastVoiceFeedback : '';
  const heard = held === 'recognized';
  const rejected = held === 'rejected';
  const tooLong = rejected && feedbackCode === 'too-long';
  const label = live ? liveLabel :
    full ? 'Voice queue full · mic off' :
    expired ? '20-minute limit · mic off' :
    failed ? 'Local microphone unavailable' :
    stopped ? 'Microphone off' :
    queued ? (depth ? depth + (depth === 1 ? ' phrase' : ' phrases') + ' queued' : 'Speech queued') :
    voice === 'starting' || status === 'starting' ? 'Starting local microphone…' :
    status === 'transcribing' ? 'Transcribing locally…' :
    heard ? 'Speech recognized' :
    tooLong ? 'Phrase too long' :
    rejected ? 'Speech not recognized' :
    status === 'speech' ? 'Speech detected' :
    noSignal ? 'No microphone signal' :
    level > 0 ? 'Audio detected' : 'Ready · waiting for speech';
  const hint = live ? (stopped ? (failed || expired ? 'Live ended. Start it again when you are ready.' : '') : 'Your voice goes to ' + liveName + ' while Live is on.') :
    full ? 'Decoding fell behind. Check which messages arrived, then restart the microphone and repeat only missing phrases.' :
    expired ? 'The microphone turns off after 20 minutes. Start it again when you’re ready.' :
    queued ? 'Speech is waiting for local transcription. Pause until the queue clears.' :
    failed ? voiceTrouble[detail?.code] || 'Try restarting the microphone. You can still type in chat.' :
    status === 'transcribing' ? 'Whisper is converting speech to text on this computer.' :
    heard ? (voice === 'handsfree' ? 'Recognized speech is sent as a chat message.' : 'Recognized text is added to your draft for review.') :
    tooLong ? 'No partial text was sent. Pause, then try a shorter sentence.' :
    rejected ? 'No text was sent. Try speaking again or check the recognition language.' :
    noSignal ? 'Check the default input in Windows Settings → System → Sound, then allow desktop apps under Privacy & security → Microphone.' :
    '';
  const repeated = !stopped && !heard && rejectedSpeech >= 2 &&
    (rejected || ['waiting','audio','rejected'].includes(status));
  const decoder = detail?.backend === 'resident' ? 'Local Whisper · warm decoder' :
    detail?.backend === 'cli' ? 'Local Whisper · per-phrase decoder' : '';
  const decodeTime = Number.isFinite(detail?.decodeMs) && detail.decodeMs >= 0 ?
    'Last decode: ' + formatNumber(Math.round(detail.decodeMs)) + ' ms' : '';
  setText('decoderStatus',[decoder,decodeTime].filter(Boolean).join(' · '));
  show('decoderStatus',Boolean(decoder || decodeTime));
  showMicTime();
  const repeatedHint = state.voiceLanguage === 'auto' ?
    'No text was sent. Stop listening and choose English or Persian instead of Automatic.' :
    'No text was sent. Speak closer to the mic, or stop listening to change the language from ' + speakingLanguage(state.voiceLanguage) + '.';
  const shownHint = repeated && !tooLong ? repeatedHint : hint;
  setText('voiceCulture', voiceCulture ? 'Recognition language: ' + speakingLanguage(voiceCulture) : '');
  show('voiceCulture', Boolean(voiceCulture));
  setText('voiceStatus',label);
  setText('voiceInline', label);
  setText('voiceHint',shownHint);
  show('voiceHint', Boolean(shownHint));
  // Dictation has its own record bar and error notice, so the pill stays hidden for it.
  show('voicePill',!dictationActive() && detail?.dictation !== true && (listening || failed || expired || full));
  show('voiceMeter',isLiveAudio);
  $('voiceMeter').value = level;
  show('voiceMiniMeter',isLiveAudio);
  $('voiceMiniMeter').value=level;
  $('voicePill').classList.toggle('voiceHeard',heard || status === 'speech' || level > 0);
  $('voicePill').classList.toggle('voiceError',failed || full || expired || rejected || noSignal);
  $('voicePill').title = mode + ': ' + label + (voiceCulture ? ' · ' + speakingLanguage(voiceCulture) : '') +
    (repeated ? ' · Open microphone settings for speech help' : '');
  $('voicePill').setAttribute('aria-label', $('voicePill').title + ' · Open microphone settings');
  const dictating = dictationActive();
  $('microphone').classList.toggle('listening',dictating);
  $('microphone').setAttribute('aria-pressed',String(dictating));
  $('microphone').title = dictating ? 'Recording · use Add or Cancel' : 'Dictate and review';
  $('microphone').setAttribute('aria-label', $('microphone').title);
  renderRecordBar();
}
// The record bar: [Cancel] [waveform] [status] [time] [Add]. The waveform is the recent levels (ten a second), newest on the right.
const waveLevels = [];
let recordTick;
function recordTime() {
  const detail = state?.voiceDetail;
  const start = Number.isFinite(detail?.startedAt) ? detail.startedAt : 0;
  const end = Number.isFinite(detail?.stoppedAt) ? detail.stoppedAt : Date.now();
  const seconds = start ? Math.max(0,Math.floor((end - start) / 1000)) : 0;
  setText('recordTime', Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2,'0'));
}
function drawWave() {
  const canvas = $('recordWave');
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = window.devicePixelRatio || 1;
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const g = canvas.getContext('2d');
  if (!g) return;
  g.setTransform(ratio,0,0,ratio,0,0);
  g.clearRect(0,0,width,height);
  g.fillStyle = getComputedStyle(canvas).color;
  const step = 4, bars = Math.floor(width / step);
  for (let k = 0; k < bars; k++) {
    const index = waveLevels.length - 1 - k;
    const level = index >= 0 ? waveLevels[index] : 0;
    const bar = Math.max(2, Math.min(height, level / 100 * height));
    g.fillRect(width - (k + 1) * step, (height - bar) / 2, 2, bar);
  }
}
function renderRecordBar() {
  const on = Boolean(state) && dictationActive();
  show('recordBar', on);
  if (!on) {
    waveLevels.length = 0;
    clearInterval(recordTick);
    recordTick = undefined;
    return;
  }
  const detail = state.voiceDetail || {};
  const status = state.voice === 'starting' ? 'starting' : detail.status;
  const converting = status === 'transcribing' || pending.has('dictationAdd');
  const total = Number.isSafeInteger(detail.total) ? detail.total : 0;
  const done = Number.isSafeInteger(detail.done) ? detail.done : 0;
  $('recordBar').classList.toggle('converting', converting);
  setText('recordStatus', status === 'starting' ? 'Starting microphone…' :
    converting ? (total > 1 ? 'Converting… ' + Math.min(done + 1,total) + ' of ' + total : 'Converting…') :
    status === 'recorded' ? 'Time limit reached' : '');
  $('recordAdd').disabled = converting || !['recording','recorded'].includes(status) || pending.has('dictationCancel');
  $('recordCancel').disabled = pending.has('dictationCancel');
  $('recordCancel').title = converting ? 'Cancel converting (Esc)' : 'Cancel recording (Esc)';
  $('recordCancel').setAttribute('aria-label', converting ? 'Cancel converting' : 'Cancel recording');
  recordTime();
  drawWave();
  if (status === 'recording' && recordTick == null) recordTick = setInterval(recordTime,500);
  else if (status !== 'recording') { clearInterval(recordTick); recordTick = undefined; }
}
function renderVoiceLanguages() {
  const {voiceLanguage, voiceLanguages, voice} = state;
  const allowed = ['auto','en','fa'];
  const selected = allowed.includes(voiceLanguage) ? voiceLanguage : 'auto';
  const supported = Array.isArray(voiceLanguages?.cultures) ? voiceLanguages.cultures : ['en','fa'];
  const known = allowed.slice(1).filter(id => supported.includes(id) || selected === id);
  const list = $('voiceLanguage');
  const signature = JSON.stringify([known,selected]);
  if (signature !== voiceLanguageSignature) {
    voiceLanguageSignature = signature;
    list.replaceChildren();
    for (const [culture, label] of [['auto','Automatic'],...known.map(id => [id,id === 'en' ? 'English' : 'Persian'])]) {
      const option = node('option',label);
      option.value = culture;
      list.append(option);
    }
    list.value = selected;
  }
  const loading = pending.has('listVoiceLanguages');
  const saving = pending.has('setVoiceLanguage');
  const listening = voice !== 'off';
  list.disabled = listening || loading || saving;
  const hint = listening ? 'Stop listening before changing the language.' : loading ? 'Loading local language options…' :
    saving ? 'Saving recognition language…' :
    lookedUpLanguages && !known.length ? 'Local language options are unavailable in this build.' : '';
  setText('voiceLanguageHint',hint);
  show('voiceLanguageHint',Boolean(hint));
  $('spokenReplies').checked = state?.spokenReplies === true;
  $('spokenReplies').disabled = pending.has('setSpokenReplies');
  $('streamSteps').checked = state?.streamSteps === true;
  $('streamSteps').disabled = pending.has('setStreamSteps');
  $('screenGlow').checked = state?.screenGlow !== false;
  $('screenGlow').disabled = pending.has('setScreenGlow');
  $('allowCapture').checked = state?.allowCapture === true;
  $('allowCapture').disabled = pending.has('setAllowCapture');
}
async function loadVoiceLanguages() {
  if (!state || state.voice !== 'off') return;
  await call('listVoiceLanguages',undefined,result => {
    lookedUpLanguages = true;
    const data = result?.voiceLanguages || result;
    if (Array.isArray(data?.cultures)) state.voiceLanguages = data;
  });
}
function setTraceStatus(result) {
  const detail = result?.trace || result;
  if (detail && typeof detail.on === 'boolean') state.trace = detail;
}
// Request trace: one On/Off switch (main records all chats while on; the files stay until Clear trace).
function renderTrace() {
  const trace = state?.trace;
  const on = trace?.on === true;
  const hasFile = trace?.hasFile === true;
  const pendingAction = traceOps.some(key => pending.has(key));
  const size = hasFile && Number.isFinite(trace?.bytes) ? ' · ' + bytesLabel(trace.bytes) : '';
  setText('traceStatus',pendingAction ? 'Updating…' :
    (on ? 'On — recording all chats' : 'Off') + size + (on && trace?.writeFailed ? ' · Last write failed' : ''));
  $('traceStatus').classList.toggle('traceActive',on);
  if (!pendingAction) $('traceOn').checked = on;
  $('traceOn').disabled = pendingAction;
  $('traceOpen').disabled = !hasFile || pendingAction;
  $('traceClear').disabled = !hasFile || pendingAction;
  $('traceConfirmDelete').disabled = !hasFile || pendingAction;
  if (!hasFile) show('traceClearConfirm',false);
}
// MCP server page. The status line follows every state push (jobs change often); the controls redraw only when their inputs change.
function renderMcp() {
  const m = state?.mcp;
  if (!m) return;
  const busy = ['setMcp','newMcpKey','copyMcp'].some(key => pending.has(key));
  setText('mcpStatus', m.error ? m.error : m.running ? 'Running at ' + m.url + ' · ' + m.jobs + (m.jobs === 1 ? ' job' : ' jobs') + ' running' :
    m.enabled ? 'Starting…' : m.hasKey ? 'Off' : 'Off. Make a key first.');
  $('mcpStatus').classList.toggle('error', Boolean(m.error));
  // Chat models that are on (the picker's switched-off list is state.picker.models).
  const models = state.models.filter(x => !state.picker?.models?.includes(x.id));
  const signature = JSON.stringify([m.enabled, m.host, m.port, m.maxJobs, m.defaultModel, m.hasKey, models.map(x => [x.id, modelTitle(x)]), busy, mcpKeyAsk]);
  if (signature === mcpSignature) return;
  mcpSignature = signature;
  const restoreScroll = keepScroll($('mcpSetup'));
  $('mcpOn').checked = m.enabled === true;
  $('mcpHost').value = m.host;
  show('mcpNetworkWarning', m.host === '0.0.0.0');
  if (document.activeElement !== $('mcpPort')) $('mcpPort').value = String(m.port);
  $('mcpMaxJobs').value = String(m.maxJobs);
  const select = $('mcpModel'), first = node('option', 'Same as the chat model');
  first.value = '';
  const options = [first, ...models.map(x => { const o = node('option', modelTitle(x)); o.value = x.id; return o; })];
  if (m.defaultModel && !models.some(x => x.id === m.defaultModel)) {
    const o = node('option', m.defaultModel + ' (off or not available)'); o.value = m.defaultModel; options.push(o);
  }
  select.replaceChildren(...options);
  select.value = m.defaultModel ?? '';
  for (const id of ['mcpOn','mcpHost','mcpPort','mcpMaxJobs','mcpModel','mcpNewKey']) $(id).disabled = busy;
  $('mcpCopyKey').disabled = busy || !m.hasKey;
  $('mcpCopyConfig').disabled = busy || !m.hasKey;
  show('mcpKeyConfirm', mcpKeyAsk);
  restoreScroll();
}
async function refreshTrace(force = false) {
  if (!panel.open || activePanel !== 'settings') return;
  const now = Date.now();
  if ((!force && now - traceRefreshAt < 4500) || traceOps.some(key => pending.has(key))) return;
  traceRefreshAt = now;
  const current = state;
  try {
    const latest = await app.call('traceStatus');
    if (current === state && panel.open && activePanel === 'settings') {
      setTraceStatus(latest);
      renderTrace();
    }
  } catch { /* Keep the last known trace state. */ }
}
function controls() {
  if (!state) return;
  const {connected, busy, authBusy, desktop, demo, voice, steering, attachments} = state;
  const locked = busy || pending.has('send');
  const canSee = Boolean(currentModel()?.images);
  const ready = connected && !authBusy && !!currentModel();
  const editingChat = sessionOps.some(key => pending.has(key));
  const changing = editingChat || ['send','model','attachFiles','removeFile','selectSkill','stop'].some(key => pending.has(key));
  composer.readOnly = editingChat;
  const lock = sessionLock();
  for (const id of ['quickNewSession','newSession','clearSession']) {
    $(id).disabled = Boolean(lock);
    $(id).title = lock || (id === 'clearSession' ? 'Clear current chat' : 'New chat (Ctrl + Shift + O)');
  }
  $('sessionLock').textContent = lock;
  show('sessionLock', Boolean(lock));
  for (const button of $('sessionList').querySelectorAll('button')) button.disabled =
    Boolean(lock) && button.getAttribute('aria-pressed') !== 'true';
  const draftReady = Boolean(composer.value.trim());
  const showStop = canStop();
  show('send', !showStop || draftReady);
  $('send').disabled = !ready || !draftReady || changing;
  const sendAction = busy ? 'Steer current task' : 'Send';
  $('send').title = !connected ? 'Sign in to send' : !ready ? 'Choose a model first' : sendAction + ' (Enter)';
  $('send').setAttribute('aria-label', sendAction);
  $('send').classList.toggle('steerAction',busy);
  $('send').querySelector('use').setAttribute('href', busy ? '#steerIcon' : '#arrow');
  // A chat-mode question waits for the answer: Enter answers it instead of steering.
  const waitingAsk = Boolean(state.ask && !state.ask.expiresAt);
  show('steering', busy && (steering || draftReady));
  setText('steering', steering ? 'Steering queued' : waitingAsk ? 'Enter to answer the question' : 'Enter to steer this task');
  $('askSend').disabled = pending.has('answerAsk') || !askChoices().length;
  $('model').disabled = locked || !connected || pending.has('model');
  lockRoleChat();
  $('thinking').disabled = locked || !connected;
  if ($('thinking').disabled) closeThinking();
  $('attachFiles').disabled = !ready || editingChat || pending.has('send') || pending.has('attachFiles') || attachments.length >= 6;
  $('attachFiles').title = attachments.length >= 6 ? 'Attachment limit: 6 files' :
    'Attach up to 6 files, 16 MiB each (up to 3 images)';
  for (const button of $('attachments').querySelectorAll('button')) button.disabled =
    pending.has('send') || pending.has('removeFile') || pending.has('attachFiles');
  $('chooseSkillsFolder').disabled = pending.has('chooseSkillsFolder') || pending.has('resetSkillsFolder');
  $('resetSkillsFolder').disabled = pending.has('chooseSkillsFolder') || pending.has('resetSkillsFolder') || !state.skillsFolder;
  for (const button of $('skillChips').querySelectorAll('button')) button.disabled =
    pending.has('send') || pending.has('selectSkill');
  const voiceBusy = pending.has('microphone') || pending.has('micOff') || pending.has('stopHandsfree') ||
    pending.has('setVoiceLanguage') || authBusy || editingChat;
  const inHandsfree = handsfreeActive();
  const canHandsfree = ready && canSee;
  const blockedByTask = !inHandsfree && (active() || locked);
  const recording = dictationActive();
  const finishRecording = 'Finish the recording first (Add or Cancel)';
  $('microphone').disabled = voiceBusy || inHandsfree || recording;
  renderRecordBar();
  $('handsfreeEntry').disabled = voiceBusy || blockedByTask || (!inHandsfree && (voice !== 'off' || !canHandsfree));
  $('handsfreeEntry').setAttribute('aria-pressed',String(inHandsfree));
  setText('handsfreeLabel',inHandsfree ? 'End hands-free' : 'Hands-free');
  const handsfreeTitle = inHandsfree ? 'Stop hands-free' : blockedByTask ? 'Finish the current task before starting hands-free' :
    recording ? finishRecording : voice !== 'off' ? 'Stop dictation first' : !canHandsfree ?
    'Hands-free requires an image-capable model' :
    'Enter hands-free · Your first voice message sends a screenshot that this chat can reuse';
  $('handsfreeEntry').title = handsfreeTitle;
  $('handsfreeEntry').setAttribute('aria-label',handsfreeTitle);
  $('confirmHandsfree').disabled = voiceBusy || blockedByTask || voice !== 'off' || !canHandsfree;
  const inLive = liveActive();
  // One usable Live provider and no choice yet: choose it once. The user can change it in Preferences → Use models for.
  const onlyLive = state.liveOptions?.length === 1 && !liveProvider() ? state.liveOptions[0].id : '';
  if (onlyLive && state.voice === 'off' && !pending.has('setLive') && !liveAutoTried.has(onlyLive)) { liveAutoTried.add(onlyLive); void call('setLive',{provider:onlyLive}); }
  const liveBusy = voiceBusy || pending.has('setLive');
  const liveBlocked = !inLive && (active() || locked);
  const liveReason = inLive ? 'Stop Live' : liveBlocked ? 'Finish the current task before starting Live' :
    recording ? finishRecording : voice !== 'off' ? 'Turn off the microphone first' : !liveProvider() ?
    (state.liveOptions?.length ? 'Choose a Live voice model in Preferences → Use models for' : 'Live needs an OpenAI, Google Gemini or Azure key. Add one under Models & servers.') :
    'Start Live voice · talk to ' + liveProvider().label + ' · your audio is sent online';
  $('liveEntry').disabled = liveBusy || (!inLive && (liveBlocked || voice !== 'off' || !liveProvider()));
  $('liveEntry').setAttribute('aria-pressed',String(inLive));
  setText('liveLabel',inLive ? 'End Live' : 'Live');
  $('liveEntry').title = liveReason;
  $('liveEntry').setAttribute('aria-label',liveReason);
  // Why Live is off, without hovering. A running task already shows its own progress line; a recording shows its record bar.
  const liveHint = !inLive && !liveBusy && !active() && !recording && $('liveEntry').disabled ? (liveReason.startsWith('Live') ? liveReason : 'Live: ' + liveReason) : '';
  setText('liveHint',liveHint);
  show('liveHint',Boolean(liveHint));
  $('confirmLive').disabled = liveBusy || liveBlocked || voice !== 'off' || !liveProvider() || inLive;
  $('renameSession').disabled = Boolean(lock);
  $('copySessionId').disabled = Boolean(lock);
  $('saveSessionTitle').disabled = Boolean(lock);
  if (activePanel === 'settings') {
    renderVoiceLanguages();
    renderLive();
    renderTrace();
    renderMcp();
  }
  renderHotkey();
  $('openLog').disabled = pending.has('openLog');
  $('compact').disabled = pending.has('compact');
  $('disconnect').disabled = active() || locked || pending.has('disconnect');
  $('refresh').disabled = active() || pending.has('refresh') || pending.has('model');
  $('refresh').textContent = pending.has('refresh') ? 'Refreshing…' : 'Refresh';
  $('signIn').disabled = pending.has('signIn');
  $('cancelSignIn').disabled = pending.has('cancelSignIn');
  $('stop').disabled = pending.has('stop') || pending.has('stopHandsfree');
  $('stop').classList.toggle('secondaryStop',showStop && draftReady);
  $('stop').setAttribute('aria-label', pending.has('stop') ? 'Stopping…' : 'Stop');
  // As the old Save button: no capture-rate or context change while a task runs.
  $('fps').disabled = $('threshold').disabled = locked;
  show('account', connected);
  show('disconnect', connected && !demo);
  show('signIn', !connected && !authBusy);
  show('cancelSignIn', !connected && authBusy);
  show('stop', showStop);
  show('desktopLive', desktop);
  show('taskProgress',active() && !desktop && (voice === 'off' || dictationActive()));
  setText('taskLabel', pending.has('stop') ? 'Stopping…' : steering ? 'Updating task…' : busy ? 'Working…' : 'Worker active');
  show('composeHint', !active() && !desktop && ready && $('voicePill').hidden);
  devices.refresh();
}
// The open question from the ask tool (snapshot().ask). Rebuilt only when the question changes,
// so a choice in progress is kept. The answer goes to main as option indexes.
function renderAsk() {
  const ask = state.ask;
  const valid = typeof ask?.id === 'string' && typeof ask.question === 'string' && Array.isArray(ask.options) &&
    ask.options.every(option => typeof option === 'string');
  const key = valid ? JSON.stringify([ask.id, ask.question, ask.options, ask.multi === true]) : '';
  show('askCard', Boolean(key));
  if (key === askKey) return;
  askKey = key;
  $('askOptions').replaceChildren();
  if (!key) return;
  setText('askQuestion', ask.question);
  $('askOptions').setAttribute('role', ask.multi === true ? 'group' : 'radiogroup');
  const range = ask.options.length > 1 ? '1–' + ask.options.length : '1';
  setText('askHint', 'Choose or press ' + range + (ask.multi === true ? ', then Send' : ', then Enter') + ', or type your answer');
  ask.options.forEach((option, index) => {
    const label = node('label', null, 'askOption');
    const input = node('input');
    input.type = ask.multi === true ? 'checkbox' : 'radio';
    input.name = 'askChoice';
    input.value = String(index);
    input.onchange = controls;
    if (index < 9) input.setAttribute('aria-keyshortcuts', String(index + 1));
    const caption = node('span', option);
    caption.dir = 'auto';
    label.append(input, node('b', String(index + 1), 'askNum'), caption);
    $('askOptions').append(label);
  });
}
function askChoices() { return [...$('askOptions').querySelectorAll('input:checked')].map(input => Number(input.value)); }
// Keys 1-9 pick an option of the open question and Enter sends it. Only in this window, and not while
// the user types in a text field (the option inputs themselves are allowed). Returns true when handled.
function askKeydown(event) {
  if (event.ctrlKey || event.altKey || event.metaKey || event.isComposing || event.repeat || panel.open || previewDialog.open) return false;
  const target = event.target;
  const typing = target instanceof HTMLTextAreaElement || target?.isContentEditable ||
    target instanceof HTMLSelectElement || target instanceof HTMLInputElement && !target.closest('#askOptions');
  if (typing) return false;
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code || '');
  if (digit) {
    const input = $('askOptions').querySelector('input[value="' + (Number(digit[1]) - 1) + '"]');
    if (!input || input.disabled) return false;
    event.preventDefault();
    input.checked = input.type === 'checkbox' ? !input.checked : true;
    input.focus();
    controls();
    return true;
  }
  if (event.key === 'Enter' && !(target instanceof HTMLButtonElement) && !$('askSend').disabled) {
    event.preventDefault();
    $('askSend').click();
    return true;
  }
  return false;
}
$('askSend').onclick = () => {
  const id = state?.ask?.id, choices = askChoices();
  if (id && choices.length) call('answerAsk', {id, choices});
};
// The saved ask result (app/engine.mjs) as a short summary line in the chat.
function askReceipt(text) {
  if (!text.startsWith('Question\n')) return '';
  const body = text.split('\n', 2)[1];
  if (body.startsWith('Interrupted')) return 'Question · closed with no answer';
  let result;
  try { result = JSON.parse(body); } catch { return ''; }
  if (result?.status === 'shown') return 'Question · shown in the hands-free widget';
  if (result?.status !== 'answered') return '';
  const answer = Array.isArray(result.choices) ? result.choices.join(', ') : typeof result.text === 'string' ? result.text : '';
  return 'Question · your answer: ' + answer.slice(0, 200);
}
function formatNumber(value) {
  return Number.isFinite(value) ? value.toLocaleString('en-US') : '—';
}
const shortNumbers = new Intl.NumberFormat('en-US', {notation:'compact', maximumFractionDigits:1});
function compactNumber(value) { return shortNumbers.format(value); }
function render(next) {
  const previousId = state?.sessionId;
  state = {attachments:[], skills:[], skillChips:[], skillsFolder:null, voice:'off', sttProvider:'whisper', voiceDetail:null, steering:false,
    voiceLanguage:'auto', voiceLanguages:null, trace:null, stopHotkey:null, sessions:[], sessionId:null, usageStats:null, ...next};
  if (state.voice === 'off') voiceModeRequested = undefined;
  if (previousId && previousId !== state.sessionId) {
    drafts.set(previousId, composer.value);
    draftVoiceSources.set(previousId,dictatedFragments);
    composer.value = drafts.get(state.sessionId) || '';
    dictatedFragments = draftVoiceSources.get(state.sessionId) || [];
    follow = true;
  }
  show('sessions', Boolean(state.sessionId));
  show('quickNewSession', Boolean(state.sessionId));
  const {compact, demo, busy, connected, authBusy, messages, workers} = state;
  const empty = messages.length === 0 && !busy;
  for (const [key, value] of Object.entries({compact, demo, busy, empty})) document.body.classList.toggle(key, value);
  document.title = demo ? 'Glidebridge • Offline Demo' : 'Glidebridge';
  $('connection').textContent = demo ? 'Demo · Simulated' : 'Connected';
  $('account').title = demo ? 'Simulated responses only. No account or computer access.' : 'ChatGPT account';
  $('compact').setAttribute('aria-pressed', String(compact));
  $('compact').title = compact ? 'Exit compact mode' : 'Compact mode';
  $('compact').querySelector('use').setAttribute('href', compact ? '#large' : '#small');

  show('welcome', empty);
  show('starters', connected || demo);
  show('tryDeviceCheck', empty && !authBusy && (demo || !connected));
  $('greeting').textContent = authBusy ? 'Continue in your browser' : 'What can I help with?';
  $('intro').textContent = authBusy ? 'Return here after signing in to ChatGPT.' :
    !connected ? 'Sign in with ChatGPT to start a conversation.' :
    demo ? 'Try a simulated task. Nothing runs on your computer.' :
    'Type a message, dictate a draft or use hands-free on Windows.';
  $('modelName').textContent = connected ? modelTitle(currentModel()) || state.model || 'Model' : 'Model';
  $('model').title = currentModel() ? 'Choose a model · ' + state.model : 'Choose a model';
  renderThinking();
  const title = state.sessions.find(chat => chat.id === state.sessionId)?.label;
  $('sessions').title = 'Chats (Ctrl + K)';
  setText('chatTitle',title || '');
  $('chatTitle').title = title || '';
  show('chatTitle', !empty && Boolean(title));
  const usage = state.usageStats?.session;
  const tracked = Number.isFinite(usage?.input) && Number.isFinite(usage?.output);
  const total = tracked ? usage.input + usage.output : null;
  $('activityText').textContent = tracked ? '' :
    workers.length ? workers.length + (workers.length === 1 ? ' worker' : ' workers') : 'Activity';
  $('usageInline').textContent = tracked ? compactNumber(total) + ' tokens' : '';
  show('usageInline', tracked);
  const usageLabel = tracked ? formatNumber(total) + (usage.partial ? ' tracked tokens' : ' tokens') + ' in this chat' : 'Token usage';
  $('activity').setAttribute('aria-label', 'Activity · ' + usageLabel + (workers.length ? ' · ' + workers.length + ' workers' : ''));
  $('activity').title = usageLabel + ' · View usage and workers';
  composer.disabled = false;
  composer.placeholder = state.ask && !state.ask.expiresAt ? 'Type your answer…' : busy ? 'Add instructions to this task…' : demo ? 'Try a demo message…' : 'Message Glidebridge…';
  const noticeKey = JSON.stringify([state.notice,state.noticeKind,state.noticeDetails,state.noticeSeq]);
  if (noticeKey !== lastNotice) {
    lastNotice = noticeKey;
    notice(state.notice || '', state.noticeKind !== 'info', state.noticeDetails || '');
  }
  show('draftItems', Boolean(state.attachments.length || state.skillChips.length));
  renderAttachments();
  show('attachmentNote',state.attachments.some(file => file.kind === 'image'));
  renderSkillChips();
  setText('skillCount',String(state.skillChips.length));
  show('skillCount',Boolean(state.skillChips.length));
  $('skills').setAttribute('aria-label', state.skillChips.length ? 'Skills · ' + state.skillChips.length + ' selected' : 'Skills');
  renderVoice();
  renderAsk();
  controls();
  renderMessages(messages);
  renderToolStatus(state.toolStatus);
  if (panel.open) renderPanel();
  scrollAfterLayout();
}

// Small, text-only Markdown subset. No links, remote images, HTML or script are interpreted.
// Links are inert buttons: main re-checks the URL against the saved reply and asks before opening.
const inlinePattern = /`[^`\n]+`|\[[^[\]\n]{1,300}\]\([^()\s]{1,2048}\)|\*\*[^*\n]+\*\*|\*[^*\n]+\*|~~[^~\n]+~~|https:\/\/[^\s<>()[\]`"']+/g;
function safeLink(value) {
  if (typeof value !== 'string' || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) return null;
  try {
    const address = new URL(value);
    return address.protocol === 'https:' && !address.username && !address.password && address.hostname ? address : null;
  } catch { return null; }
}
function inlineLink(target, label, href, context) {
  const address = safeLink(href);
  if (!address || !context.messageId) {
    target.append(label === href ? href : label + ' (' + href + ')');
    return;
  }
  const button = node('button', label, 'inlineLink');
  button.type = 'button';
  button.title = address.href;
  button.setAttribute('aria-label', 'Open link ' + label + ' on ' + address.hostname);
  button.onclick = () => call('openLink', {messageId:context.messageId, url:href});
  target.append(button);
}
function inline(target, text, context = {}) {
  let at = 0;
  for (const match of text.matchAll(inlinePattern)) {
    const token = match[0];
    if (match.index > at) target.append(text.slice(at, match.index));
    at = match.index + token.length;
    if (token.startsWith('`')) target.append(node('code', token.slice(1,-1)));
    else if (token.startsWith('[')) {
      const split = token.indexOf('](');
      inlineLink(target, token.slice(1, split), token.slice(split + 2, -1), context);
    } else if (token.startsWith('https://')) {
      const href = token.replace(/[.,;:!?]+$/, '');
      inlineLink(target, href, href, context);
      if (href !== token) target.append(token.slice(href.length));
    } else {
      const [tag, size] = token.startsWith('**') ? ['strong', 2] : token.startsWith('~~') ? ['s', 2] : ['em', 1];
      const element = node(tag);
      inline(element, token.slice(size, -size), context);
      target.append(element);
    }
  }
  if (at < text.length) target.append(text.slice(at));
}
// Local, text-only syntax colours: each token becomes a span with textContent.
const codeAliases = {powershell:'ps', ps:'ps', ps1:'ps', pwsh:'ps', javascript:'js', js:'js', mjs:'js', cjs:'js', jsx:'js',
  typescript:'js', ts:'js', tsx:'js', json:'json', python:'py', py:'py', bash:'sh', sh:'sh', shell:'sh', zsh:'sh',
  csharp:'cs', cs:'cs', 'c#':'cs', cmd:'cmd', bat:'cmd', batch:'cmd'};
const words = list => new Set(list.split(' '));
const codeRules = {
  ps:{caseless:true, command:/^[A-Za-z]+-[A-Za-z]\w*$/,
    pattern:/(?<c><#[\s\S]*?#>|#[^\n]*)|(?<s>@"[\s\S]*?\n"@|@'[\s\S]*?\n'@|"(?:[^"`\n]|`.)*"|'(?:[^'\n]|'')*')|(?<v>\$(?:\{[^}\n]*\}|[\w:?^]+))|(?<p>(?<![\w$])-[A-Za-z]\w*)|(?<n>\b(?:0x[\da-f]+|\d+(?:\.\d+)?(?:[kmgtp]b)?)\b)|(?<w>\b[A-Za-z_][\w-]*)/gi,
    keywords:words('begin break catch class continue data do dynamicparam else elseif end enum exit filter finally for foreach function if in param process return switch throw trap try until using while')},
  js:{pattern:/(?<c>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<s>"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[\s\S])*`)|(?<n>\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)n?\b)|(?<w>\b[A-Za-z_$][\w$]*)/g,
    keywords:words('async await break case catch class const continue debugger default delete do else export extends false finally for from function if import in instanceof let new null of return static super switch this throw true try typeof undefined var void while yield')},
  cs:{pattern:/(?<c>\/\/[^\n]*|\/\*[\s\S]*?\*\/)|(?<s>\$?@"(?:[^"]|"")*"|\$?"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|(?<n>\b(?:0x[\da-fA-F]+|\d+(?:\.\d+)?)[fdmlu]?\b)|(?<w>\b[A-Za-z_]\w*)/gi,
    keywords:words('abstract async await base bool break byte case catch char class const continue decimal default delegate do double else enum event false finally float for foreach get if in int interface internal is lock long namespace new null object out override params private protected public readonly record ref return sealed set short static string struct switch this throw true try typeof uint ulong using var virtual void while yield')},
  py:{pattern:/(?<c>#[^\n]*)|(?<s>[rbfuRBFU]{0,2}(?:"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'))|(?<n>\b\d+(?:\.\d+)?\b)|(?<w>\b[A-Za-z_]\w*)/g,
    keywords:words('and as assert async await break class continue def del elif else except False finally for from global if import in is lambda None nonlocal not or pass raise return self True try while with yield')},
  json:{pattern:/(?<k>"(?:[^"\\\n]|\\.)*"(?=\s*:))|(?<s>"(?:[^"\\\n]|\\.)*")|(?<n>-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(?<w>\b[a-z]+\b)/g,
    keywords:words('true false null')},
  sh:{pattern:/(?<c>(?<![\w$])#[^\n]*)|(?<s>"(?:[^"\\]|\\[\s\S])*"|'[^']*')|(?<v>\$(?:\{[^}\n]*\}|\w+|[@#?*!$-]))|(?<p>(?<![\w-])--?[A-Za-z][\w-]*)|(?<n>\b\d+\b)|(?<w>\b[A-Za-z_][\w-]*)/g,
    keywords:words('case do done echo elif else esac exit export fi for function if in local readonly return set then unset until while')},
  cmd:{caseless:true,
    pattern:/(?<c>^[ \t@]*(?:rem\b|::)[^\n]*)|(?<s>"[^"\n]*")|(?<v>%~?\w+%?|!\w+!)|(?<p>(?<!\w)\/[A-Za-z?]+\b)|(?<n>\b\d+\b)|(?<w>\b[A-Za-z_][\w-]*)/gim,
    keywords:words('call defined do echo else endlocal equ errorlevel exist exit for geq goto gtr if in leq lss neq not set setlocal')}
};
const tokenClass = {c:'tokComment', s:'tokString', k:'tokKey', v:'tokVariable', p:'tokParam', n:'tokNumber'};
function highlight(target, language, value) {
  const rule = codeRules[codeAliases[language]];
  if (!rule || value.length > 50000) { target.textContent = value; return; }
  let at = 0;
  for (const match of value.matchAll(rule.pattern)) {
    const [token] = match;
    const group = Object.keys(tokenClass).find(name => match.groups[name] !== undefined);
    let cls = tokenClass[group];
    if (!cls && match.groups.w !== undefined) {
      cls = rule.keywords.has(rule.caseless ? token.toLowerCase() : token) ? 'tokKeyword' :
        rule.command?.test(token) ? 'tokCommand' : null;
    }
    if (!cls) continue;
    if (match.index > at) target.append(value.slice(at, match.index));
    target.append(node('span', token, cls));
    at = match.index + token.length;
  }
  if (at < value.length) target.append(value.slice(at));
}
function codeBlock(language, value, label, cls) {
  const figure = node('figure', null, cls ? 'codeBlock ' + cls : 'codeBlock');
  figure.dir = 'ltr';
  const head = node('figcaption');
  const copy = node('button', null, 'copyCode');
  const caption = node('span', 'Copy');
  copy.type = 'button';
  copy.append(icon('copy'), caption);
  copy.setAttribute('aria-label', 'Copy code');
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(value);
      caption.textContent = 'Copied';
      setTimeout(() => { caption.textContent = 'Copy'; }, 1600);
    } catch { notice('Copy was blocked. Select the text and press Ctrl+C.', true); }
  };
  head.append(node('span', label || language || 'code'), copy);
  const pre = node('pre');
  highlight(pre, language, value);
  figure.append(head, pre);
  return figure;
}
// Mermaid is drawn by main in a hidden, isolated window and comes back as an SVG image.
const diagramJobs = new Map();
function diagramImage(source, dark) {
  const key = (dark ? 'dark:' : 'light:') + source;
  let job = diagramJobs.get(key);
  if (!job) {
    job = app.call('renderDiagram', {source, dark});
    diagramJobs.set(key, job);
    job.catch(() => diagramJobs.delete(key));
    if (diagramJobs.size > 40) diagramJobs.delete(diagramJobs.keys().next().value);
  }
  return job;
}
function diagramBlock(value, closed) {
  const figure = codeBlock('mermaid', value, 'Mermaid diagram', 'diagram');
  // An unclosed fence may still be incomplete, so it stays as source text.
  if (!closed || !value.trim() || value.length > 20000) return figure;
  const pre = figure.querySelector('pre');
  const view = node('div', 'Drawing the diagram…', 'diagramView');
  const toggle = node('button', 'Show source', 'copyCode');
  toggle.type = 'button';
  toggle.hidden = true;
  toggle.onclick = () => {
    const source = pre.hidden;
    pre.hidden = !source;
    view.hidden = source;
    toggle.textContent = source ? 'Show diagram' : 'Show source';
  };
  figure.querySelector('.copyCode').before(toggle);
  pre.hidden = true;
  figure.append(view);
  diagramImage(value, matchMedia('(prefers-color-scheme: dark)').matches).then(src => {
    const image = node('img');
    image.alt = 'Diagram drawn from the Mermaid source';
    image.src = src;
    view.replaceChildren(image);
    toggle.hidden = false;
  }, err => {
    view.classList.add('diagramError');
    view.textContent = 'Could not draw this diagram. ' + (err?.message || '');
    pre.hidden = false;
  });
  return figure;
}
function blockCode(fragment, language, code, allowSuggestions, closed) {
  const value = code.join('\n');
  const text = value.trim();
  if (allowSuggestions && language === 'suggestion' && text && text.length <= 4000 && !/[\u0000-\u0008\u000b-\u001f]/.test(text)) {
    const suggestion = node('div', null, 'suggestionCard');
    const button = node('button', null, 'suggestion');
    button.append(icon('note'), node('span','Use suggestion'));
    button.setAttribute('aria-label', 'Use suggestion in draft');
    button.type = 'button';
    button.onclick = () => {
      if (composer.readOnly || composer.disabled) return;
      composer.value += (composer.value.trim() ? '\n\n' : '') + text;
      composer.focus();
      composer.setSelectionRange(composer.value.length, composer.value.length);
      controls();
    };
    suggestion.append(node('p',text), button);
    fragment.append(suggestion);
  } else if (language === 'mermaid') {
    fragment.append(diagramBlock(value, closed));
  } else fragment.append(codeBlock(language, value));
}
// GitHub-style pipe tables. A pipe inside `code` or written as \| stays in the cell.
const tableDelimiter = /^ {0,3}\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;
function tableCells(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|') && !text.endsWith('\\|')) text = text.slice(0, -1);
  const cells = [];
  let cell = '', code = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\\' && text[i+1] === '|') { cell += '|'; i++; continue; }
    if (ch === '`') code = !code;
    if (ch === '|' && !code) { cells.push(cell.trim()); cell = ''; continue; }
    cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}
function tableBlock(header, delimiter, rows, context) {
  const align = delimiter.map(cell => cell.startsWith(':') && cell.endsWith(':') ? 'alignCenter' : cell.endsWith(':') ? 'alignEnd' : null);
  const wrap = node('div', null, 'tableWrap');
  const table = node('table');
  table.dir = 'auto';
  const head = node('thead'), body = node('tbody');
  const row = (cells, tag) => {
    const tr = node('tr');
    align.forEach((cls, column) => {
      const cell = node(tag, null, cls);
      inline(cell, cells[column] ?? '', context);
      tr.append(cell);
    });
    return tr;
  };
  head.append(row(header, 'th'));
  for (const cells of rows) body.append(row(cells, 'td'));
  table.append(head);
  if (rows.length) table.append(body);
  wrap.append(table);
  return wrap;
}
// Small, text-only Markdown subset. No raw HTML, images or script are interpreted.
const fencePattern = /^ {0,3}(`{3,}|~{3,})[ \t]*([\w+#.-]*)[^`\n]*$/;
function formatReply(container, text, {suggestions = false, messageId = null} = {}) {
  const context = {messageId};
  const fragment = document.createDocumentFragment();
  const width = indent => indent.replace(/\t/g, '    ').length;
  let lists = [], paragraph = null, quote = null;
  const lines = text.replace(/\r\n?/g,'\n').split('\n');
  for (let index=0; index<lines.length; index++) {
    const line = lines[index];
    const fence = fencePattern.exec(line);
    if (fence) {
      lists = [];
      paragraph = quote = null;
      const code = [];
      const closing = new RegExp('^ {0,3}' + fence[1][0] + '{' + fence[1].length + ',}\\s*$');
      while (++index<lines.length && !closing.test(lines[index])) code.push(lines[index]);
      blockCode(fragment, fence[2].toLowerCase() || undefined, code, suggestions && index < lines.length, index < lines.length);
      continue;
    }
    if (!line.trim()) { paragraph = quote = null; continue; }
    const row = /^([ \t]*)(?:([-+*])|(\d{1,9})[.)])[ \t]+(.+)$/.exec(line);
    const indent = row ? width(row[1]) : 0;
    if (row && (lists.length || indent <= 3)) {
      paragraph = quote = null;
      const task = !row[3] && /^\[([ xX])\][ \t]+(.+)$/.exec(row[4]);
      const kind = row[3] ? 'ol' : task ? 'checklist' : 'ul';
      while (lists.length && indent < lists.at(-1).indent) lists.pop();
      let level = lists.at(-1), parent = fragment;
      if (level && indent >= level.indent + 2 && lists.length < 6) { parent = level.item; level = null; }
      else if (level && level.kind !== kind) { parent = level.parent; lists.pop(); level = null; }
      if (!level) {
        const list = node(kind === 'ol' ? 'ol' : 'ul', null, kind === 'checklist' ? kind : null);
        if (kind === 'ol') list.start = Number(row[3]);
        parent.append(list);
        level = {indent, kind, list, parent};
        lists.push(level);
      }
      const item = node('li');
      level.item = level.text = item;
      if (task) {
        const done = task[1].toLowerCase() === 'x';
        const mark = node('span', null, done ? 'checkmark done' : 'checkmark');
        mark.setAttribute('role','img');
        mark.setAttribute('aria-label',done ? 'Checked' : 'Not checked');
        if (done) mark.append(icon('check'));
        const body = node('span');
        inline(body,task[2],context);
        item.append(mark,body);
        level.text = body;
      } else inline(item,row[4],context);
      level.list.append(item);
      continue;
    }
    // An indented line under a list item continues that item.
    if (lists.length && /^(?: {2,}|\t)\S/.test(line)) {
      const indent = width(/^[ \t]*/.exec(line)[0]);
      while (lists.length > 1 && lists.at(-1).indent >= indent) lists.pop();
      const target = lists.at(-1).text;
      target.append('\n');
      inline(target,line.trim(),context);
      continue;
    }
    lists = [];
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*$/.exec(line);
    if (heading) {
      paragraph = quote = null;
      const element = node('h'+Math.min(6,heading[1].length+2));
      inline(element,heading[2],context);
      fragment.append(element);
    } else if (/^ {0,3}[-*_]{3,}\s*$/.test(line)) {
      paragraph = quote = null;
      fragment.append(node('hr'));
    } else if (line.includes('|') && tableDelimiter.test(lines[index+1] ?? '') && lines[index+1].includes('|') &&
        tableCells(line).length === tableCells(lines[index+1]).length && tableCells(line).length <= 24) {
      paragraph = quote = null;
      const header = tableCells(line), delimiter = tableCells(lines[++index]), rows = [];
      while (rows.length < 1000 && index+1 < lines.length && lines[index+1].trim() && lines[index+1].includes('|') &&
        !fencePattern.test(lines[index+1])) rows.push(tableCells(lines[++index]));
      fragment.append(tableBlock(header, delimiter, rows, context));
    } else if (/^ {0,3}>\s?/.test(line)) {
      paragraph = null;
      if (!quote) { quote = node('blockquote'); fragment.append(quote); }
      else quote.append('\n');
      inline(quote,line.replace(/^ {0,3}>\s?/,''),context);
    } else {
      quote = null;
      if (!paragraph) { paragraph = node('p'); fragment.append(paragraph); }
      else paragraph.append('\n');
      inline(paragraph,line,context);
    }
  }
  // Mixed-language turns keep the app controls LTR, independently of the
  // first paragraph. Code stays LTR even when nested in a Persian answer.
  for (const block of fragment.children) {
    if (block.matches('p,h3,h4,h5,h6,blockquote,ul,ol')) block.dir = 'auto';
  }
  container.classList.add('rich');
  container.replaceChildren(fragment);
}
function lineFor(message) {
  const {role, at} = message;
  const tool = role === 'tool' || role === 'worker';
  const line = node(tool ? 'details' : 'article', null, 'message ' + role);
  const label = role[0].toUpperCase() + role.slice(1);
  line.setAttribute('aria-label', label);
  line.title = at ? new Date(at).toLocaleTimeString() : '';
  const summary = node('span');
  if (tool) {
    const head = node('summary');
    head.append(node('b', label), summary);
    line.append(head);
  }
  const reply = node('div', null, 'reply');
  if (role === 'assistant' || role === 'user') reply.dir = 'auto';
  const entry = {line, summary, reply, text:null, formatted:false};
  if (role === 'assistant') {
    const copy = node('button', null, 'copy');
    const caption = node('span', 'Copy');
    copy.append(icon('copy'), caption);
    copy.setAttribute('aria-label', 'Copy response');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(entry.text);
        caption.textContent = 'Copied';
        setTimeout(() => { caption.textContent = 'Copy'; }, 1600);
      } catch { notice('Copy was blocked. Select the text and press Ctrl+C.', true); }
    };
    entry.copy = copy;
  }
  return entry;
}
// Provider offsets are advisory: if Markdown or credential redaction changed
// the phrase, do not pin the citation to the wrong clause. Keep a visible
// clickable reference in the reply as well as the source card.
function inlineCitations(reply,text,citations,messageId) {
  if(!Array.isArray(citations)||!citations.length)return;
  const fallback=node('span',null,'sourceRefs');
  fallback.setAttribute('aria-label','Sources for this answer');
  const walker=document.createTreeWalker(reply,NodeFilter.SHOW_TEXT);
  const nodes=[];
  while(walker.nextNode())nodes.push(walker.currentNode);
  citations.forEach((source,index)=>{
    let address;
    try{address=new URL(source.url);}catch{return;}
    if(address.protocol!=='https:'||address.username||address.password)return;
    const marker=node('button',String(index+1),'sourceRef');
    marker.type='button';
    marker.title=(source.title||address.hostname)+' · '+address.hostname;
    marker.setAttribute('aria-label','Open source '+(index+1)+' from '+address.hostname);
    marker.onclick=()=>call('openCitation',{messageId,index});
    const start=source?.start,end=source?.end;
    const excerpt=Number.isSafeInteger(start)&&Number.isSafeInteger(end)&&start>=0&&end>start&&end<=text.length?
      text.slice(Math.max(start,end-38),end):'';
    const matches=excerpt.length>=12?nodes.filter(n=>!n.parentElement?.closest('pre, code, button')&&n.data.includes(excerpt)):[];
    if(matches.length===1){
      const target=matches[0],indexAt=target.data.indexOf(excerpt);
      if(indexAt===target.data.lastIndexOf(excerpt)){
        const tail=target.splitText(indexAt+excerpt.length);
        tail.before(marker);nodes.push(tail);
        return;
      }
    }
    fallback.append(marker);
  });
  if(fallback.childElementCount)reply.append(fallback);
}
// Only native desktop tool results have this shape. The optional lines
// following the JSON are recovery notes, not part of the dispatch receipt.
// Show evidence, never turn sent inputs or a change in pixels into success.
function desktopReceipt(text, demo) {
  if (!text.startsWith('Desktop batch\n')) return null;
  let batch;
  try { batch = JSON.parse(text.split('\n',2)[1]); } catch { return null; }
  if (!batch || !['complete','interrupted','failed'].includes(batch.status)) return null;
  const {results,completed,unstarted,shot} = batch;
  if (!Array.isArray(results) || !Number.isSafeInteger(unstarted) || unstarted < 0) return null;
  const total = results.length + unstarted;
  if (total < 1 || total > 12 || completed !== results.filter(r=>r?.ok === true).length) return null;
  const actions = ['click','rightClick','doubleClick','move','drag','scroll','type','key'];
  const stopped = batch.status !== 'complete';
  if (!stopped && completed !== total) return null;
  let sent = 0;
  for (const [i,result] of results.entries()) {
    if (result?.index !== i+1 || typeof result.ok !== 'boolean' ||
        !result.ok && i !== results.length-1) return null;
    if (actions.includes(result.kind)) {
      // Older log formats don't explicitly confirm dispatch.
      if (result.ok && result.dispatch !== 'sent') return null;
      if (result.ok) sent++;
    } else if (!['check','wait','wait_until','screenshot'].includes(result.kind) ||
               result.kind === 'screenshot' && i !== total-1) return null;
  }
  const lead = demo ? 'Demo desktop · ' : 'Desktop · ';
  if (stopped) {
    return {summary:lead + completed + ' of ' + total + ' steps · ' +
      (batch.status === 'failed' ? 'paused' : 'interrupted'), stopped,
      hint:demo ? 'Simulation only. No input was sent to Windows.' :
        'Earlier input may already have taken effect. Check the app before retrying.'};
  }
  const count = sent ? sent + (sent === 1 ? ' input' : ' inputs') + (demo ? ' simulated' : ' sent') :
    completed + (completed === 1 ? ' step' : ' steps');
  const change = shot?.observation?.change;
  const captured = (results.at(-1)?.kind === 'screenshot' || batch.autoView) && typeof shot?.frame === 'string';
  const evidence = !captured ? 'not verified' : change === 'changed' ? 'screen changed' :
    change === 'unchanged' ? 'no visible change' : change === 'not-comparable' ? 'different view' : 'screen captured';
  return {summary:lead + count + ' · ' + evidence, stopped,
    hint:demo ? 'Simulation only. No input was sent to Windows.' :
      'Sent inputs and screen changes do not confirm the task succeeded. Check the result in the app.'};
}
function renderMessages(messages) {
  const ids = new Set(messages.map(m => m.id));
  for (const [id, entry] of displayed) {
    if (!ids.has(id)) { entry.line.remove(); displayed.delete(id); }
  }
  messages.forEach(({id, text, role, attachments = [], citations = [], ignored, live}, index) => {
    let item = displayed.get(id);
    if (!item) {
      item = lineFor(messages[index]);
      displayed.set(id, item);
      $('messages').insertBefore(item.line, $('messages').children[index] || null);
    }
    if (role === 'assistant' && ignored === true) {
      // The model decided the phrase was not for it: no reply bubble; grey the phrase it answered.
      item.line.hidden = true;
      const phrase = messages.slice(0, index).findLast(m => m.role === 'user');
      const line = phrase && displayed.get(phrase.id)?.line;
      if (line && !line.classList.contains('ignored')) {
        line.classList.add('ignored');
        line.append(node('small', 'Not for me', 'ignoredTag'));
      }
      return;
    }
    if (live === true && !item.line.querySelector('.liveTag')) item.line.append(node('small', 'Live', 'liveTag'));
    const signature = JSON.stringify(attachments);
    if (signature !== item.attachmentSignature) {
      item.attachmentSignature = signature;
      item.files?.remove();
      if (attachments.length) {
        item.files = node('ul', null, 'messageFiles');
        item.files.setAttribute('aria-label', 'Message attachments');
        for (const attachment of attachments) item.files.append(attachmentChip(attachment));
        item.line.append(item.files);
      }
    }
    const sources = Array.isArray(citations) ? citations : [];
    const citationSignature = JSON.stringify(sources);
    const sourcesChanged=citationSignature!==item.citationSignature;
    if (sourcesChanged) {
      item.citationSignature = citationSignature;
      item.sources?.remove();
      item.sources = null;
      if (role === 'assistant' && sources.length) {
        const section = node('section',null,'messageSources');
        section.setAttribute('aria-label','Sources');
        const list = node('ul');
        section.append(node('h4','Sources'),list);
        sources.forEach((entry, sourceIndex) => {
          let address;
          try { address = new URL(entry?.url); } catch { return; }
          if (address.protocol!=='https:' || address.username || address.password) return;
          const card = node('button');
          card.type = 'button';
          const details = node('span',entry.title || address.hostname);
          details.append(node('small',address.hostname));
          card.append(details,icon('linkIcon'));
          card.title = 'Open source from ' + address.hostname + ' in your browser';
          card.onclick = () => call('openCitation',{messageId:id,index:sourceIndex});
          const row = node('li');
          row.append(card);
          list.append(row);
        });
        if (list.children.length) {
          item.sources = section;
          item.line.append(section);
        }
      }
    }
    const format = role === 'assistant' && !!text && (!state.busy || index < messages.length - 1);
    if (item.text === text && item.formatted === format && !sourcesChanged) return;
    item.text = text;
    item.formatted = format;
    if (format) {
      formatReply(item.reply, text, {suggestions:true, messageId:id});
      inlineCitations(item.reply,text,sources,id);
    }
    else {
      item.reply.classList.remove('rich');
      item.reply.textContent = text;
    }
    if (role === 'tool' || role === 'worker') {
      const receipt = role === 'tool' ? desktopReceipt(text,state.demo) : null;
      item.summary.textContent = receipt?.summary || (role === 'tool' && askReceipt(text)) || text.split('\n', 1)[0].slice(0,240);
      item.line.classList.toggle('pausedBatch',Boolean(receipt?.stopped));
      item.receipt?.remove();
      if (receipt) {
        item.receipt = node('p',receipt.hint,'receiptHint');
        item.summary.parentElement.after(item.receipt);
      }
    }
    if (!item.reply.parentNode && text) item.line.insertBefore(item.reply, item.files?.parentNode ? item.files : (item.sources?.parentNode ? item.sources : null));
    if (item.copy && format) item.line.append(item.copy);
    else item.copy?.remove();
  });
}
function scrollAfterLayout() {
  if (frame) return;
  frame = requestAnimationFrame(() => {
    frame = null;
    if (follow) chat.scrollTop = state?.messages.length ? chat.scrollHeight : 0;
    show('latest', !follow && !!state?.messages.length && chat.scrollHeight - chat.clientHeight - chat.scrollTop > 40);
  });
}
// Temporary rows while the model writes a tool call or a tool runs (engine toolStatus).
// Not messages: never saved. Hidden during desktop actions.
let toolStatusKey = '';
function renderToolStatus(status) {
  const calls = state?.busy && !state.desktop && Array.isArray(status?.calls) ? status.calls.slice(0,6) : [];
  const key = JSON.stringify(calls);
  if (key === toolStatusKey) return;
  toolStatusKey = key;
  $('toolStatus').replaceChildren(...calls.map(c => {
    const row = node('div', null, 'toolStatusRow');
    const chars = Number.isSafeInteger(c?.chars) && c.chars > 0 ? ' ' + bytesLabel(c.chars) : '';
    row.append(node('i'), node('b', 'Tool'), node('span', String(c?.label ?? '').slice(0,60) +
      (c?.phase === 'running' ? ' — running…' : ' — preparing…' + chars)));
    return row;
  }));
  show('toolStatus', calls.length > 0);
  scrollAfterLayout();
}
function onEvent(event) {
  if (event.type === 'tool-status') { if (state) { state.toolStatus = event.status; renderToolStatus(event.status); } return; }
  if (event.type === 'device-check') { devices.accept(event.detail); return; }
  if (event.type === 'local-models') { if (state) acceptLocalModels(event.detail); return; }
  if (event.type === 'voice' && state) {
    state.voiceDetail = event.detail;
    if (event.detail?.dictation === true && event.detail.status === 'recording' && Number.isFinite(event.detail.level)) {
      waveLevels.push(Math.max(0,Math.min(100,event.detail.level)));
      if (waveLevels.length > 600) waveLevels.splice(0,waveLevels.length - 600);
    }
    if (Number.isSafeInteger(event.detail?.rejections)) rejectedSpeech = event.detail.rejections;
    else if (state.voice !== 'off' && event.detail?.status === 'rejected') rejectedSpeech++;
    else if (event.detail?.status === 'recognized' || event.detail?.status === 'starting') rejectedSpeech = 0;
    renderVoice();
    return;
  }
  if (event.type === 'state') render(event.state);
  if (event.type === 'dictation' && typeof event.text === 'string' && event.text.trim()) {
    const recognized = event.text.trim();
    composer.value += (composer.value && !/\s$/.test(composer.value) ? ' ' : '') + recognized;
    dictatedFragments = [...dictatedFragments,recognized].slice(-32);
    composer.setSelectionRange(composer.value.length,composer.value.length);
    controls();
    scrollAfterLayout();
  }
  if (event.type !== 'delta') return;
  const item = displayed.get(event.id);
  if (!item) return;
  item.text += event.text;
  if (item.formatted) {
    item.formatted = false;
    item.reply.classList.remove('rich');
    item.copy?.remove();
    item.reply.textContent = item.text;
  } else {
    if (!item.reply.parentNode) item.line.append(item.reply);
    if (item.reply.lastChild) item.reply.lastChild.appendData(event.text);
    else item.reply.append(event.text);
  }
  scrollAfterLayout();
}

function bytesLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return bytes + ' B';
  const magnitude = bytes < 1048576 ? 1024 : 1048576;
  return (bytes / magnitude).toLocaleString('en-US', {maximumFractionDigits:1}) + (magnitude === 1024 ? ' KiB' : ' MiB');
}
function attachmentChip(attachment, staged = false) {
  const {id, name, kind, bytes} = attachment;
  const item = node('li', null, 'attachment');
  item.title = [name, bytesLabel(bytes)].filter(Boolean).join(' · ');
  const image = kind === 'image';
  const previewable = typeof id === 'string' && (image || /\.(?:md|markdown)$/i.test(name));
  const fileIcon = icon(image ? 'imageIcon' : 'fileIcon');
  if (previewable) {
    const button = node('button', null, 'previewAttachment');
    button.type = 'button';
    button.setAttribute('aria-label', 'Preview ' + name);
    button.title = 'Preview ' + name;
    button.setAttribute('aria-haspopup', 'dialog');
    button.append(fileIcon, node('span',name), icon('eyeIcon'));
    button.onclick = () => previewAttachment(id, name);
    item.append(button);
  } else item.append(fileIcon,node('span',name));
  if (!staged) return item;
  const remove = node('button', null, 'removeAttachment');
  remove.title = 'Remove ' + name;
  remove.setAttribute('aria-label', remove.title);
  remove.append(icon('cross'));
  remove.onclick = async () => {
    if (await call('removeFile', {id}) && (document.activeElement === document.body || document.activeElement === remove)) {
      ($('attachments').querySelector('button') || $('attachFiles')).focus();
    }
  };
  item.append(remove);
  return item;
}
function renderAttachments() {
  const signature = JSON.stringify(state.attachments);
  if (signature === attachmentSignature) return;
  attachmentSignature = signature;
  const list = $('attachments');
  list.replaceChildren();
  show('attachments', Boolean(state.attachments.length));
  for (const attachment of state.attachments) list.append(attachmentChip(attachment, true));
}
function previewStatus(text, error = false) {
  const message = node('p',text,error ? 'previewError' : 'previewLoading');
  message.setAttribute('role','status');
  $('preview').replaceChildren(message);
}
async function previewAttachment(id, name) {
  if (panel.open || previewDialog.open) return;
  const sequence = ++previewSequence;
  $('previewTitle').textContent = name;
  previewStatus('Loading preview…');
  previewDialog.showModal();
  placeStop();
  try {
    const result = await app.call('previewAttachment',{id});
    if (!previewDialog.open || sequence !== previewSequence) return;
    const surface = $('preview');
    surface.scrollTop = 0;
    if (typeof result?.name === 'string') $('previewTitle').textContent = result.name;
    if (result?.kind === 'markdown' && typeof result.text === 'string') {
      const content = node('div',null,'previewMarkdown');
      formatReply(content, result.text.slice(0, 256000));
      surface.replaceChildren(content);
      if (result.text.length > 256000) surface.append(node('p','Preview truncated.'));
    } else if (result?.kind === 'image' && typeof result.dataUrl === 'string' && result.dataUrl.length < 27_962_100 &&
      /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(result.dataUrl)) {
      const img = node('img');
      img.alt = 'Preview of ' + name;
      img.onerror = () => {
        if (previewDialog.open && sequence === previewSequence) previewStatus('This image preview could not be decoded.', true);
      };
      img.src = result.dataUrl;
      surface.replaceChildren(img);
    } else previewStatus('No safe preview is available for this attachment.', true);
  } catch (error) {
    if (previewDialog.open && sequence === previewSequence) previewStatus(error.message || 'Preview is unavailable.', true);
  }
}
function renderSkillChips() {
  const signature = JSON.stringify(state.skillChips);
  if (signature === skillChipsSignature) return;
  skillChipsSignature = signature;
  const list = $('skillChips');
  list.replaceChildren();
  show('skillChips', Boolean(state.skillChips.length));
  for (const {id, name} of state.skillChips) {
    const item = node('li', null, 'attachment skillChip');
    item.title = name + ' · Next typed message';
    const label = node('span', name);
    const remove = node('button', null, 'removeSkill');
    remove.setAttribute('aria-label', 'Remove skill ' + name);
    remove.title = remove.getAttribute('aria-label');
    remove.append(icon('cross'));
    remove.onclick = async () => {
      if (await call('selectSkill', {id,on:false}) && (document.activeElement === document.body || document.activeElement === remove)) {
        (list.querySelector('button') || $('skills')).focus();
      }
    };
    item.append(icon('skillIcon'), label, remove);
    list.append(item);
  }
}
function renderSkills() {
  const {skills, skillChips, skillsFolder} = state;
  $('skillsFolder').textContent = skillsFolder || 'Default folder';
  const signature = JSON.stringify([skills, skillChips]);
  if (signature === skillsSignature) return;
  skillsSignature = signature;
  const list = $('skillList'), restoreScroll = keepScroll(list);
  const oldFocus = list.contains(document.activeElement) && document.activeElement.dataset.skillId;
  list.replaceChildren();
  if (!skills.length) list.append(node('p', 'No skills found. Choose a local folder containing skill subfolders with a SKILL.md file in each.'));
  const selectedIds = new Set(skillChips.map(skill => skill.id));
  for (const {id, name, description, scope, source} of skills) {
    const button = node('button');
    const selected = selectedIds.has(id);
    button.dataset.skillId = id;
    button.setAttribute('aria-pressed', String(selected));
    const details = node('span', name);
    const scopeLabel = {project:'Project', user:'User', configured:'Chosen folder'}[scope] || scope;
    if (scopeLabel) details.append(node('small', 'Source: ' + scopeLabel));
    if (source) button.title = source;
    button.disabled = !selected && skillChips.length >= 5;
    if (description) details.append(node('small', description));
    button.append(icon('skillIcon'), details);
    if (selected) button.append(icon('check'));
    button.onclick = () => call('selectSkill', {id,on:!selected});
    list.append(button);
    if (button.dataset.skillId === oldFocus) button.focus({preventScroll: true});
  }
  restoreScroll();
}
const levelLabels = {minimal:'Minimal', low:'Low', medium:'Medium', high:'High', xhigh:'Extra high', max:'Max'};
// Thinking level dial: icon only, hidden when the model has no levels; Auto sends nothing (the model's default).
// The needle angle is the level's place in all levels, so "High" looks the same on every model. A click opens the slider;
// drag, wheel or arrow keys on the dial change the level directly. thinkingDraft holds a level not saved yet (drag, wheel).
const thinkingOrder = Object.keys(levelLabels);
let thinkingDraft = null, thinkingTimer = 0, thinkingDrag = null, thinkingDragged = false;
function thinkingNow() {
  const model = currentModel(), info = model?.reasoning;
  if (!state.connected || !info?.levels?.length) return null;
  const chosen = thinkingDraft?.id === model.id ? thinkingDraft.value : state.reasoning?.[model.id];
  const value = info.levels.includes(chosen) ? chosen : 'auto';
  return {model, info, value, level:value === 'auto' ? (info.levels.includes(info.default) ? info.default : null) : value};
}
function renderThinking() {
  const now = thinkingNow(), dial = $('thinking');
  show('thinkingWrap', Boolean(now));
  if (!now) { closeThinking(); return; }
  const {model, info, value, level} = now, levels = info.levels, one = levels.length === 1;
  const signature = JSON.stringify([model.id, info, value]);
  if (dial.dataset.signature === signature) return;
  dial.dataset.signature = signature;
  dial.dataset.value = value;
  const label = l => levelLabels[l] || l;
  const name = value === 'auto' ? 'Auto (model default' + (level ? ': ' + label(level) : '') + ')' : label(value);
  dial.title = 'Thinking: ' + name + '. Click for the slider, or drag or scroll on it.';
  dial.setAttribute('aria-label', 'Thinking level: ' + name);
  dial.classList.toggle('auto', value === 'auto');
  $('thinkingNeedle').setAttribute('transform', 'rotate(' + (level ? Math.round(-60 + 120 * thinkingOrder.indexOf(level) / (thinkingOrder.length - 1)) : 0) + ' 12 12)');
  const index = level ? levels.indexOf(level) : Math.floor((levels.length - 1) / 2), range = $('thinkingRange');
  show('thinkingSlide', !one);
  range.max = String(levels.length - 1);
  range.value = String(index);
  range.setAttribute('aria-valuetext', level ? label(level) : 'Model default');
  $('thinkingTicks').style.setProperty('--fill', (level && !one ? index / (levels.length - 1) * 100 : 0) + '%');
  $('thinkingTicks').replaceChildren(...levels.map((l, i) => { const tick = node('span', null, level && i <= index ? 'on' : ''); tick.title = label(l); return tick; }));
  show('thinkingOne', one);
  $('thinkingOne').textContent = label(levels[0]);
  $('thinkingOne').setAttribute('aria-pressed', String(one && value === levels[0]));
  $('thinkingAuto').setAttribute('aria-pressed', String(value === 'auto'));
  $('thinkingPop').classList.toggle('auto', value === 'auto');
}
function openThinking() { $('thinkingPop').hidden = false; $('thinking').setAttribute('aria-expanded', 'true'); ($('thinkingRange').closest('[hidden]') ? $('thinkingAuto') : $('thinkingRange')).focus(); }
function closeThinking() { $('thinkingPop').hidden = true; $('thinking').setAttribute('aria-expanded', 'false'); }
// Show a level at once; save it now (commit) or after a short pause (wheel, keys), so fast steps send one request.
function draftThinking(value, wait) {
  const now = thinkingNow();
  if (!now || $('thinking').disabled) return;
  thinkingDraft = {id:now.model.id, value};
  renderThinking();
  clearTimeout(thinkingTimer);
  thinkingTimer = setTimeout(commitThinking, wait ?? 0);
}
function stepThinking(step) {
  const now = thinkingNow();
  if (!now) return null;
  const levels = now.info.levels, index = now.level ? levels.indexOf(now.level) + step : Math.floor((levels.length - 1) / 2);
  return levels[Math.max(0, Math.min(levels.length - 1, index))];
}
async function commitThinking() {
  clearTimeout(thinkingTimer);
  const draft = thinkingDraft;
  if (!draft) return;
  if (pending.has('reasoning')) { thinkingTimer = setTimeout(commitThinking, 150); return; }
  const ok = (state.reasoning?.[draft.id] ?? 'auto') === draft.value || await call('reasoning', {model:draft.id, level:draft.value});
  if (thinkingDraft === draft) thinkingDraft = null;
  if (!ok) $('thinking').dataset.signature = '';
  renderThinking();
}
// Model picker (E8): search, one group per server (status dot and a ⋯ menu with Manage and show/hide), the chosen model highlighted in place, about 50 rows per group, keyboard. Text only; nothing here uses HTML strings.
const PICK_PAGE = 50, PICK_SEARCH_MAX = 200;
let modelQuery = '';
const modelLimits = new Map();
const modelServer = model => model.provider || 'chatgpt';
function modelWords(model) {
  const warning = state.modelWarnings?.[model.id];
  return [model.label || '', model.id, model.providerLabel || (modelServer(model) === 'chatgpt' ? 'ChatGPT' : ''), model.images ? 'images' : 'text', 'text', 'tools', model.reasoning?.levels?.length ? 'thinking' : '', model.liveAudio || model.liveVideo ? 'live' : '', warning ? 'warning' : ''].join(' ').toLowerCase();
}
function pickerGroups() {
  const order = ['chatgpt', ...(state.providers || []).map(item => item.id), ...state.models.map(modelServer)], seen = new Set(), groups = [];
  for (const id of order) {
    if (seen.has(id)) continue;
    seen.add(id);
    const models = state.models.filter(model => modelServer(model) === id);
    if (!models.length && id === 'chatgpt') continue;
    const saved = providerData.providers.find(p => p.id === id);
    // A server with only speech-to-text (or other non-chat) models has nothing for the chat model picker (main marks it `nonChat`).
    if (!models.length && (state.providers || []).some(item => item.id === id && item.nonChat)) continue;
    groups.push({id, models, label: id === 'chatgpt' ? 'ChatGPT' : models[0]?.providerLabel || saved?.label || id,
      pill: id === 'chatgpt' ? chatgptState() : providerState(saved || {id, enabled: true}), warnings: models.filter(model => state.modelWarnings?.[model.id]).length});
  }
  return groups;
}
// 500K, 1.05M: the short context size on the right of a picker row (the full number is in the row tooltip).
const shortTokens = n => n >= 1e6 ? +(n / 1e6).toFixed(2) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'K' : String(n);
function modelButton(model) {
  const button = node('button', null, 'pickModel');
  const selected = state.model === model.id;
  button.type = 'button'; button.dataset.model = model.id;
  button.setAttribute('aria-pressed', String(selected));
  // The row shows only what differs between models (every model has tools; most stream); the tooltip keeps the full list.
  const chips = [model.images && 'Images', !model.stream && 'No streaming', model.reasoning?.levels?.length && 'Thinking', model.webSearchPotential === true && 'Web search', model.audioIn && 'Audio in', model.audioOut && 'Audio out',
    model.videoFile && 'Video files', model.liveAudio && 'Live audio', model.liveVideo && 'Live video'].filter(Boolean);
  const capabilities = [model.provider && model.provider !== 'chatgpt' && model.providerLabel, model.images ? 'Text + images' : 'Text only', model.stream ? 'Streaming' : 'No streaming',
    'Tools', model.reasoning?.levels?.length && 'Thinking', model.webSearchPotential === true && 'Web search', model.audioIn && 'Audio in', model.audioOut && 'Audio out', model.videoFile && 'Video files',
    model.liveAudio && 'Live audio', model.liveVideo && 'Live video',
    model.context && formatNumber(model.context) + ' tokens'];
  button.title = model.id + '\n' + capabilities.filter(Boolean).join(' · ');
  const mark = node('span', null, 'pickMark'), title = node('span', null, 'pickText'), caps = node('span', null, 'pickCaps');
  if (selected) mark.append(icon('check'));
  caps.append(...chips.map(text => node('span', text, 'pickCap')));
  title.append(node('span', model.label || model.id, 'pickName'), caps);
  const warning = state.modelWarnings?.[model.id];
  if (warning && warningText[warning]) title.append(node('small', '! ' + warningText[warning], 'checkPill warn'));
  button.append(mark, title);
  if (model.context) button.append(node('span', shortTokens(model.context), 'pickCtx'));
  button.onclick = async () => {
    if (pending.has('refresh') || pending.has('model') || state.authBusy) return;
    if (selected || await call('model', {id: model.id})) {
      if (activePanel === 'models') panel.close();
    }
  };
  return button;
}
function pickerTick(group, hidden) {
  const label = node('label', null, 'pickTick'), box = document.createElement('input');
  box.type = 'checkbox'; box.checked = !hidden; box.dataset.tick = group.id;
  box.setAttribute('aria-label', 'Show ' + group.label + ' in the picker');
  box.onchange = () => {
    const next = new Set(state.picker?.hidden || []);
    if (box.checked) next.delete(group.id); else next.add(group.id);
    void call('setPicker', {hidden: [...next]});
  };
  label.append(box, node('span', 'Show in picker'));
  return label;
}
// A group head: status dot (the status text is its tooltip), server name, and a ⋯ menu with Manage and Show/Hide in picker.
function pickerHead(group, hidden, onlyActive) {
  const head = node('div', null, 'pickHead'), dot = node('span', null, 'statusDot ' + group.pill[1]);
  dot.title = group.pill[0]; dot.setAttribute('role', 'img'); dot.setAttribute('aria-label', group.pill[0]);
  head.append(dot, node('strong', group.label));
  if (group.warnings) { const warn = node('span', '!', 'providerPill warn'); warn.title = group.warnings + (group.warnings === 1 ? ' warning' : ' warnings'); head.append(warn); }
  const manage = menuItem('Manage…', 'manage', 'pick-' + group.id, () => { panel.close(); resetModelsFilter(); openPanel('settings', 'settingsForm'); pendingGroup = group.id; focusGroup(); });
  manage.dataset.manage = group.id;
  const tick = menuItem(hidden ? 'Show in picker' : 'Hide from picker', 'tick', 'pick-' + group.id, () => {
    const next = new Set(state.picker?.hidden || []);
    if (hidden) next.delete(group.id); else next.add(group.id);
    void call('setPicker', {hidden: [...next]});
  });
  tick.dataset.tick = group.id;
  head.append(menuButton('pick-' + group.id, 'More for ' + group.label, [manage, tick]));
  if (onlyActive) head.append(node('small', 'Hidden server: only the active model is shown.'));
  return head;
}
function renderModels() {
  const hiddenIds = new Set(state.picker?.hidden || []), query = modelQuery.trim().toLowerCase();
  // Models switched off (Models & servers, Use this model) are left out of the picker, also the active one: main moves the chat to a model that is on.
  const shownModel = model => modelOn(model.id);
  const signature = JSON.stringify([state.models, state.model, state.picker, state.providers, state.modelWarnings, providerData.providers.map(p => [p.id, p.label, p.enabled, p.hasKey]), query, [...modelLimits]]);
  if (signature === modelSignature) return;
  modelSignature = signature;
  const list = $('models'), focus = list.contains(document.activeElement) ? document.activeElement : null;
  const remember = focus ? [focus.dataset.model, focus.dataset.tick, focus.dataset.manage, focus.dataset.more, focus.dataset.menu] : null, restoreScroll = keepScroll(list);
  list.replaceChildren();
  if (!state.models.length) list.append(node('p', 'No models available. Refresh to try again.'));
  const groups = pickerGroups();
  const shown = groups.filter(group => !hiddenIds.has(group.id)), hidden = groups.filter(group => hiddenIds.has(group.id));
  const terms = query.split(/\s+/).filter(Boolean), matches = model => terms.every(term => modelWords(model).includes(term));
  const sections = [];
  let budget = PICK_SEARCH_MAX, total = 0;
  for (const group of shown) {
    const pool = group.models.filter(shownModel), found = terms.length ? pool.filter(matches) : pool;
    // A server whose models are all switched off is left out.
    if (group.models.length && !pool.length) continue;
    if (terms.length && !found.length) continue;
    const limit = terms.length ? Math.min(found.length, budget) : modelLimits.get(group.id) || PICK_PAGE;
    if (terms.length) budget -= limit;
    sections.push({id: group.id, group, models: found.slice(0, limit), more: found.length - Math.min(limit, found.length), hidden: false});
    total += found.length;
  }
  // The active model stays visible even when its server is hidden (not when it is switched off).
  const active = state.models.find(model => model.id === state.model && modelOn(model.id));
  const activeGroup = active && hiddenIds.has(modelServer(active)) ? hidden.find(group => group.id === modelServer(active)) : null;
  if (activeGroup && (!terms.length || matches(active))) sections.push({id: activeGroup.id, group: activeGroup, models: [active], more: 0, hidden: true});
  for (const section of sections) {
    const box = node('div', null, 'pickGroup');
    box.dataset.group = section.id;
    box.append(pickerHead(section.group, section.hidden, section.hidden));
    for (const model of section.models) box.append(modelButton(model));
    if (section.more > 0) {
      const more = node('button', 'Show more (' + section.more + ')', 'pickMore');
      more.type = 'button'; more.dataset.more = section.id;
      more.onclick = () => { modelLimits.set(section.id, (modelLimits.get(section.id) || PICK_PAGE) + PICK_PAGE); renderModels(); };
      box.append(more);
    }
    list.append(box);
  }
  if (terms.length && !sections.some(section => section.models.length)) list.append(node('p', 'No model matches "' + modelQuery.trim() + '".'));
  if (terms.length && total > PICK_SEARCH_MAX) list.append(node('p', 'Showing the first ' + PICK_SEARCH_MAX + ' of ' + total + ' matches. Type more to narrow the list.'));
  if (!terms.length && hidden.length) {
    const details = node('details', null, 'pickHidden');
    details.dataset.group = 'hidden';
    details.append(node('summary', 'Hidden servers (' + hidden.length + ')'));
    for (const group of hidden) { const row = node('div', null, 'pickHead'); row.append(node('strong', group.label), pickerTick(group, true)); details.append(row); }
    if (remember?.[1] && hidden.some(group => group.id === remember[1])) details.open = true;
    list.append(details);
  }
  // One tab stop for the model buttons (roving); the active model, or the first one, takes it.
  const buttons = [...list.querySelectorAll('button[data-model]')], stop = buttons.find(b => b.dataset.model === state.model) || buttons[0];
  for (const button of buttons) button.tabIndex = button === stop ? 0 : -1;
  if (remember) {
    const [model, tick, manage, more, menu] = remember, target = (model && list.querySelector('[data-model="' + CSS.escape(model) + '"]')) || (tick && list.querySelector('[data-tick="' + CSS.escape(tick) + '"]')) ||
      (manage && list.querySelector('[data-manage="' + CSS.escape(manage) + '"]')) || (more && list.querySelector('[data-more="' + CSS.escape(more) + '"]')) || (menu && list.querySelector('[data-menu="' + CSS.escape(menu) + '"]'));
    target?.focus({preventScroll: true});
  }
  restoreScroll();
}
$('modelSearch').oninput = () => { modelQuery = $('modelSearch').value; renderModels(); };
$('modelsPanel').onkeydown = event => {
  if (event.altKey || event.ctrlKey || event.metaKey) return;
  const search = $('modelSearch'), buttons = [...$('models').querySelectorAll('button[data-model]')], at = buttons.indexOf(document.activeElement);
  if (event.target === search) {
    if (event.key === 'ArrowDown' && buttons.length) { event.preventDefault(); buttons[0].focus(); }
    else if (event.key === 'Enter' && buttons.length) { event.preventDefault(); buttons[0].click(); }
    return;
  }
  if (event.key === '/' && !(event.target instanceof HTMLInputElement)) { event.preventDefault(); search.focus(); return; }
  if (at < 0) return;
  const next = event.key === 'ArrowDown' ? Math.min(at + 1, buttons.length - 1) : event.key === 'ArrowUp' ? at - 1 : event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : null;
  if (next === null) { if (event.key.length === 1) search.focus(); return; }
  event.preventDefault();
  if (next < 0) search.focus(); else { for (const b of buttons) b.tabIndex = b === buttons[next] ? 0 : -1; buttons[next].focus(); }
};
// Model servers (#17). Provider data enters the page only through textContent or input values; a key is never shown, stored or prefilled.
// Server presets: the same ids as app/providers/formats.mjs (a test keeps them in step). `base` is pinned for a vendor preset and only suggested for a free one.
const formatNames = {chat: 'Chat Completions', responses: 'Responses', anthropic: 'Anthropic Messages', realtime: 'OpenAI Realtime (Live)', 'gpt-live': 'gpt-live (Live)', 'gemini-live': 'Google Gemini Live', transcriptions: 'Audio transcriptions (speech-to-text)', deepgram: 'Deepgram (speech-to-text)'};
const chatFormats = ['chat', 'responses', 'anthropic'], sttFormats = ['transcriptions', 'deepgram'];
// The speech-to-text API format of a saved speech-to-text model (the same rule as app/stt.mjs sttFormatOf): its own format, else the first one of its server type.
function sttFormatOf(provider, remoteId) {
  const offered = providerPresets[provider?.preset]?.formats ?? [], own = provider?.models?.[remoteId]?.format ?? provider?.defaultFormat;
  return sttFormats.includes(own) ? (offered.includes(own) ? own : null) : offered.find(f => sttFormats.includes(f)) ?? null;
}
const sttOnly = preset => Boolean(preset) && !preset.formats.some(f => chatFormats.includes(f)) && preset.formats.some(f => sttFormats.includes(f));
const providerPresets = {
  openai: {name: 'OpenAI', url: 'https://api.openai.com/v1', formats: ['responses', 'chat', 'realtime', 'gpt-live', 'transcriptions'], help: 'Your messages and screenshots go to api.openai.com with your key.'},
  anthropic: {name: 'Anthropic', url: 'https://api.anthropic.com/v1', formats: ['anthropic'], help: 'Your messages and screenshots go to api.anthropic.com with your key.'},
  gemini: {name: 'Google Gemini (Live)', url: 'https://generativelanguage.googleapis.com/v1beta', formats: ['gemini-live'], help: 'Used only for Live voice. It does not appear in the model list.'},
  azure: {name: 'Azure (Microsoft Foundry)', azure: true, formats: ['chat', 'responses', 'anthropic', 'realtime', 'gpt-live', 'transcriptions'], help: 'Enter the resource name. Add each deployment by name.'},
  openrouter: {name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', formats: ['chat'], help: 'Many models through one key. Your messages go to openrouter.ai.'},
  groq: {name: 'Groq', url: 'https://api.groq.com/openai/v1', formats: ['chat', 'transcriptions'], help: 'Fast hosted models. Your messages go to api.groq.com with your key.'},
  deepgram: {name: 'Deepgram', url: 'https://api.deepgram.com/v1', formats: ['deepgram'], sttModel: 'nova-3', help: 'Speech-to-text only. Your microphone audio goes to api.deepgram.com with your key.'},
  ollama: {name: 'Ollama', url: 'http://127.0.0.1:11434/v1', editable: true, formats: ['chat', 'anthropic', 'responses'], help: 'On this PC. No key is needed.'},
  lmstudio: {name: 'LM Studio', url: 'http://127.0.0.1:1234/v1', editable: true, formats: ['chat', 'responses'], help: 'On this PC. Start the LM Studio server first.'},
  llamacpp: {name: 'llama.cpp', url: 'http://127.0.0.1:8080/v1', editable: true, formats: ['chat', 'anthropic'], help: 'On this PC. Start llama-server first.'},
  vllm: {name: 'vLLM', url: 'http://127.0.0.1:8000/v1', editable: true, formats: ['chat', 'responses', 'transcriptions'], help: 'A vLLM server, on this PC or another one.'},
  litellm: {name: 'LiteLLM / company gateway', url: 'http://127.0.0.1:4000/v1', editable: true, formats: ['chat', 'responses', 'anthropic', 'realtime', 'transcriptions'], help: 'A gateway can forward to many vendors. Set the key header it expects.'},
  other: {name: 'Other', url: '', editable: true, formats: ['chat', 'responses', 'anthropic', 'realtime', 'transcriptions'], help: 'Any server with one of these API formats.'}
};
const presetName = id => providerPresets[id]?.name || id;
const providerHelpText = 'Use a model server on this PC (for example Ollama or LM Studio), a cloud API such as OpenAI, Anthropic, Azure or OpenRouter, or a Google Gemini key for Live voice only. Messages and screenshots go to the server you add.';
let providerData = {providers: []}, providerEdit = null, providerConfirm = null, providerSignature = '', modelEdit = null, wizard = null;
let checklist = null, checklistRev = 0, urlForm = null;
const providerResults = {}, providerTesting = new Set(), checking = new Set();
// Check (E6): the text of each result code, and of a runtime warning. Our own words only.
const checkText = {works: ['Works', 'ok'], 'no-tools': ['Works without tools only. Turn off tools for this model.', 'warn'], 'not-deployed': ['Not found on this server (not deployed?)', 'bad'], 'wrong-format': ['This model does not take this API format', 'bad'], auth: ['Key refused', 'bad'], 'rate-limit': ['Busy (rate limit). Try later.', 'warn'], error: ['Did not work', 'bad'], unsupported: ['No check for this type yet', 'none'], 'no-format': ['This server type has no speech-to-text API', 'warn']};
// Model types (app/providers/formats.mjs modelKind, sent by main as providerData.kinds for saved entries). Listed models are chat; ChatGPT is chat.
// Text-to-speech models are not supported: main drops saved ones and refuses new ones; ttsName (formats.mjs TTS_NAME) leaves them out of Get models.
const kindNames = {chat: 'Chat', live: 'Live voice', stt: 'Speech-to-text'};
const ttsName = /(?:^|[^a-z0-9])tts(?:[^a-z0-9]|$)|text[-_ ]?to[-_ ]?speech|mai-voice/i;
const kindOf = (provider, remoteId) => provider ? providerData.kinds?.[provider.id]?.[remoteId] ?? 'chat' : 'chat';
// The type Auto gives a model that is not saved yet (formats.mjs modelKind with no saved Type). sttName is formats.mjs STT_NAME (a test keeps both names in step).
const sttName = /transcri|whisper|speech[-_ ]?to[-_ ]?text|(?:^|[^a-z0-9])(?:stt|asr)(?:[^a-z0-9]|$)|(?:^|[^a-z0-9])nova-?\d/i;
// Speech-to-text names that cannot be used yet (formats.mjs STT_UNSUPPORTED, MAI-Transcribe; a test keeps both in step): listed in both speech lists, but disabled.
const sttUnsupported = /^MAI-Transcribe/i;
const sttOption = (value, text, name) => { const o = new Option(text + (sttUnsupported.test(name) ? ' (not supported yet)' : ''), value); o.disabled = sttUnsupported.test(name); return o; };
const liveFormats = ['realtime', 'gpt-live', 'gemini-live'];
const guessKind = (name, format) => liveFormats.includes(format) ? 'live' : sttFormats.includes(format) ? 'stt' : ttsName.test(name) ? 'tts' : sttName.test(name) ? 'stt' : 'chat';
// The types an API format allows (formats.mjs kindFits): a Live format only Live voice, a chat format Chat or Speech-to-text, a speech-to-text format only Speech-to-text. '' = Auto.
const typeChoices = format => sttFormats.includes(format) ? [['', 'Auto'], ['stt', 'Speech-to-text']] : chatFormats.includes(format) ? [['', 'Auto'], ['chat', 'Chat'], ['stt', 'Speech-to-text']] : [['', 'Auto'], ['live', 'Live voice']];
// Type when a model is added (by name or by URL): the guessed type and a select to correct it before the model is saved. The choice is saved as `kind`, like Model settings.
function addTypeControl(id) {
  const type = document.createElement('select'), note = node('p', null, 'providerNote');
  type.id = id; type.setAttribute('aria-label', 'Type'); note.id = id + 'Note';
  let wanted = '', last = ['', 'chat'];
  const sync = (name = last[0], format = last[1]) => {
    last = [name, format];
    const choices = typeChoices(format);
    type.replaceChildren(...choices.map(([value, text]) => new Option(text, value)));
    type.value = choices.some(([value]) => value === wanted) ? wanted : '';
    const guess = guessKind(name, format);
    note.textContent = type.value ? 'Type: ' + kindNames[type.value] + ' (your choice).' : guess === 'tts' ? 'Type: Text-to-speech (guessed from the name and API format). Text-to-speech models are not supported. Choose another type if the guess is wrong.' : 'Type: ' + kindNames[guess] + ' (guessed from the name and API format). Change it here if it is wrong.';
  };
  type.onchange = () => { wanted = type.value; sync(); };
  return {type, note, sync, reset: () => { wanted = ''; sync(); }};
}
// Use this model (Models & servers): state.picker.models lists the ids that are switched off. Gemini Live has no rows, so it is always on.
const modelOn = id => !(state.picker?.models || []).includes(id);
function kindPill(kind) { const known = kindNames[kind] ? kind : 'chat'; return node('span', kindNames[known], 'kindPill ' + known); }
const warningText = {'not-found': 'The last request failed: not found. Press Check.', rejected: 'The last request failed: rejected. Press Check.'};
function hostOf(url) { try { return new URL(url).host; } catch { return ''; } }
function isLoopback(url) { try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname); } catch { return true; } }
// Status text goes to the popup while it is open, else under the model list.
function providerMessage(text, error = false) {
  const target = modelsDialog.open ? $('modelsDialogStatus') : $('providerStatus');
  target.textContent = text;
  target.classList.toggle('error', error);
}
function providerState(provider) {
  const item = (state.providers || []).find(entry => entry.id === provider.id);
  if (!provider.enabled) return ['Off', ''];
  if (provider.preset === 'gemini') return provider.hasKey ? ['Live only', 'ok'] : ['Key needed', 'warn'];
  // Speech-to-text models are not in the chat model list: they are counted from the saved entries.
  const speech = Object.values(providerData.kinds?.[provider.id] ?? {}).filter(kind => kind === 'stt').length, speechText = speech + ' speech-to-text';
  if (sttOnly(providerPresets[provider.preset])) return provider.hasKey ? ['Speech-to-text · ' + speech + (speech === 1 ? ' model' : ' models'), 'ok'] : ['Key needed', 'warn'];
  if (!item) return ['Not checked yet', ''];
  if (item.status === 'ok' && !item.count && speech) return ['Ready · ' + speechText, 'ok'];
  if (item.status === 'ok') return [(item.chosen ? 'Chosen · ' : 'Ready · ') + item.count + (item.count === 1 ? ' model' : ' models') + (speech ? ' + ' + speechText : ''), 'ok'];
  if (item.status === 'no-key') return ['Key needed', 'warn'];
  return ['Not working', 'bad'];
}
function newProviderId(label) {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'server';
  const taken = new Set([...providerData.providers.map(p => p.id), 'chatgpt', 'demo']);
  let id = base;
  for (let i = 2; taken.has(id); i++) id = base + '-' + i;
  return id;
}
async function loadProviders() {
  try { providerData = await app.call('providers'); }
  catch (error) { pendingGroup = null; notice(error.message || String(error), true); return; }
  renderProviders(); renderSttSelect(); renderRoles();
  // Manage focuses the server's group once; a group that is not there is not waited for.
  focusGroup(); pendingGroup = null;
}
// After a change the model list needs a refresh. It is skipped while work or the microphone is running; the change itself is already saved.
async function applyProviders(done) {
  if (active() || state.voice !== 'off') { providerMessage(done + ' Press Refresh to use the change.'); return; }
  providerMessage(done + ' Updating the model list…');
  providerMessage(await call('refresh') ? done + ' The model list is updated.' : done + ' Press Refresh to use the change.');
}
async function testProvider(id) {
  if (providerTesting.has(id)) return;
  providerTesting.add(id);
  providerResults[id] = {text: 'Testing…'};
  renderProviders();
  try {
    const result = await app.call('testProvider', {id});
    providerResults[id] = result.liveOnly ? {text: 'The key was accepted. No audio was sent.'} : result.sttOnly ? {text: 'The server answered a short test with half a second of silence.'} : {text: 'The server answered. ' + result.count + (result.count === 1 ? ' model' : ' models') + ' found.'};
  } catch (error) {
    providerResults[id] = {text: error.message || 'The test failed.', error: true};
  } finally {
    providerTesting.delete(id);
    renderProviders();
  }
}
function chatgptState() {
  const item = (state.providers || []).find(entry => entry.id === 'chatgpt');
  if (!item) return ['Not checked yet', ''];
  if (item.status === 'ok') return ['Ready · ' + item.count + (item.count === 1 ? ' model' : ' models'), 'ok'];
  if (item.status === 'signed-out') return ['Signed out', 'warn'];
  return ['Not working', 'bad'];
}
// A new chat server lists all its models only on this PC; Azure, Live-only and remote servers start with the models you choose.
function defaultMode(preset, address) { return preset.azure || !preset.formats.some(f => chatFormats.includes(f)) ? 'chosen' : isLoopback(preset.editable ? address : preset.url) ? 'all' : 'chosen'; }
// Models page (C+): one column with one group per server, and one popup (#modelsDialog) for every form.
// The popup is drawn only when it opens or after its own actions, never from a state push (that would take the focus from its fields).
const modelFilters = {all: () => true, works: r => r.result?.code === 'works', unchecked: r => !r.result && !r.warning, attention: r => Boolean(r.result && r.result.code !== 'works') || Boolean(r.warning), images: r => r.images};
let modelsFilter = 'all', modelsQuery = '', openMenu = null, pendingGroup = null;
// The models of one server: what its last listing returned, plus any saved entry. An entry with hidden:true was removed from the list.
function serverModelRows(provider) {
  const listed = (state.models || []).filter(m => provider ? m.provider === provider.id : !m.provider || m.provider === 'chatgpt');
  const rows = listed.map(m => ({remoteId: m.remoteId ?? m.id, model: m})).filter(r => !provider?.models?.[r.remoteId]?.hidden);
  if (provider) for (const [remoteId, entry] of Object.entries(provider.models || {})) if (!entry.hidden && !rows.some(r => r.remoteId === remoteId)) rows.push({remoteId, model: null});
  return rows;
}
// Menus (＋ Add and ⋯): arrow keys, Home and End move; Escape closes only the menu, not Preferences.
function closeMenus(except) {
  for (const menu of document.querySelectorAll('.menu:not([hidden])')) if (menu !== except) { menu.hidden = true; menu.previousElementSibling?.setAttribute('aria-expanded', 'false'); }
  if (!except) openMenu = null;
}
function wireMenu(button, menu, key) {
  const items = () => [...menu.querySelectorAll('[role=menuitem]:not(:disabled)')];
  const open = at => { closeMenus(menu); menu.hidden = false; button.setAttribute('aria-expanded', 'true'); openMenu = key; items().at(at)?.focus(); };
  const close = refocus => { menu.hidden = true; button.setAttribute('aria-expanded', 'false'); if (openMenu === key) openMenu = null; if (refocus) button.focus(); };
  button.onclick = () => { if (menu.hidden) open(0); else close(false); };
  button.onkeydown = event => { if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); open(event.key === 'ArrowUp' ? -1 : 0); } };
  menu.onkeydown = event => {
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(true); return; }
    if (event.key === 'Tab') { close(false); return; }
    const list = items(), at = list.indexOf(document.activeElement), next = {ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: list.length - 1}[event.key];
    if (next == null || !list.length) return;
    event.preventDefault();
    list[(next + list.length) % list.length].focus();
  };
  menu.onclick = event => { if (event.target.closest('[role=menuitem]')) close(false); };
}
const menuOpener = el => el.closest('.menuWrap')?.querySelector('[aria-haspopup=menu]') ?? null;
// An item closes its menu and focuses the menu button before it runs, so a later Escape closes nothing else (the button keeps its data-key over a redraw).
function menuItem(text, action, key, run) {
  const item = node('button', text);
  item.type = 'button'; item.tabIndex = -1; item.dataset.action = action; item.dataset.key = 'item:' + key + ':' + action;
  item.setAttribute('role', 'menuitem');
  item.onclick = () => { const opener = menuOpener(item); closeMenus(); opener?.focus(); run(opener); };
  return item;
}
// The ⋯ popup (.menu) holds the role=menu list and, outside it, an optional hint that the list points to.
function menuButton(key, label, items, hint) {
  const wrap = node('div', null, 'menuWrap'), button = node('button', '⋯', 'menuButton'), menu = node('div', null, 'menu'), list = node('div', null, 'menuList');
  button.type = 'button'; button.dataset.menu = key; button.dataset.key = 'menu:' + key;
  button.setAttribute('aria-haspopup', 'menu'); button.setAttribute('aria-expanded', 'false'); button.setAttribute('aria-label', label); button.setAttribute('aria-controls', 'menu-' + key); button.title = label;
  list.id = 'menu-' + key; list.setAttribute('role', 'menu'); list.setAttribute('aria-label', label); menu.hidden = true;
  list.append(...items); menu.append(list);
  if (hint) { const note = node('small', hint, 'menuHint'); note.id = 'menuHint-' + key; list.setAttribute('aria-describedby', note.id); menu.append(note); }
  wireMenu(button, menu, key);
  wrap.append(button, menu);
  return wrap;
}
function openChooser(provider, opener) { openChecklist(provider, false); openModelsDialog('choose', opener); }
function groupMenu(provider) {
  const preset = providerPresets[provider.preset], mine = checking.has(provider.id), items = [];
  let hint = null;
  // A speech-to-text server (Deepgram) has no model list: its menu adds names.
  if (preset?.formats.some(f => chatFormats.includes(f)) || sttOnly(preset)) {
    items.push(menuItem(sttOnly(preset) ? 'Add model names…' : 'Choose models…', 'choose', provider.id, opener => openChooser(provider, opener)));
    // One server request at a time (main refuses a second one): Check is off while any check or listing runs.
    const check = menuItem(mine ? 'Checking…' : 'Check models', 'check', provider.id, () => checkModels(provider));
    check.disabled = modelsBusy(); check.title = 'Check sends one short request to each chosen model. Live models open a session for about one second. Speech-to-text models get half a second of silence.';
    items.push(check);
    if (mine) items.push(menuItem('Stop check', 'stop', provider.id, () => void app.call('stopCheck').catch(() => {})));
    hint = sttOnly(preset) ? 'Check: half a second of silence per model. It can cost a little.' : 'Check: one short request per model. It can cost a few tokens.';
  }
  items.push(menuItem('Server settings…', 'settings', provider.id, opener => { providerEdit = provider.id; providerConfirm = null; openModelsDialog('settings', opener); }));
  return menuButton(provider.id, 'More for ' + provider.label, items, hint);
}
function groupHead(group) {
  const {provider} = group, head = node('div', null, 'groupHead'), [pill, tone] = provider ? providerState(provider) : chatgptState();
  const dot = node('span', null, 'statusDot ' + tone), title = node('div', null, 'groupTitle'), name = node('h4', group.label, 'groupName');
  dot.setAttribute('aria-hidden', 'true');
  name.id = 'group-' + group.id; name.tabIndex = -1; name.dataset.key = 'group:' + group.id;
  const keyState = provider ? (provider.auth === 'key' ? (provider.hasKey ? 'Key saved' : 'No key saved yet') : 'No key needed') : '';
  const where = provider ? hostOf(provider.baseURL) || (provider.resource ? provider.resource + ' (Azure resource)' : '') : '';
  const hint = provider ? [presetName(provider.preset), where, providerPresets[provider.preset]?.editable && provider.remote && 'another computer', keyState].filter(Boolean).join(' · ') : 'from your ChatGPT plan';
  title.append(name, node('small', hint));
  head.append(dot, title, node('span', pill, 'providerPill ' + tone));
  if (provider) head.append(groupMenu(provider));
  return head;
}
// The rows of one group, after the filter and the search: Use this model switch, status dot, name and abilities, Check result, Model settings.
function renderGroupRows(group, terms) {
  const {provider} = group, rows = [];
  if (provider?.preset === 'gemini') return {rows: [node('p', 'Used only for Live voice. It does not appear in the model list.', 'groupEmpty')], matched: 0};
  const all = serverModelRows(provider);
  let matched = 0;
  for (const {remoteId, model} of all) {
    const entry = provider?.models?.[remoteId] ?? {}, id = model?.id ?? provider.id + '/' + remoteId, label = entry.label ?? model?.label ?? remoteId;
    const result = provider ? state.modelChecks?.[provider.id + '/' + remoteId] : null, warning = state.modelWarnings?.[id], images = (entry.images ?? model?.images) === true;
    const kind = model ? 'chat' : kindOf(provider, remoteId);
    if (!kindNames[kind]) continue;
    if (!modelFilters[modelsFilter]({result, warning, images})) continue;
    if (terms.length && !terms.every(term => [label, remoteId, group.label, kindNames[kind]].join(' ').toLowerCase().includes(term))) continue;
    matched++;
    const row = node('div', null, 'modelRow'), on = modelOn(id);
    row.dataset.model = id;
    const toggle = node('button', null, 'pickSwitch');
    toggle.type = 'button'; toggle.dataset.switch = id; toggle.dataset.key = 'switch:' + id;
    toggle.setAttribute('role', 'switch'); toggle.setAttribute('aria-label', 'Use ' + label);
    // Use this model (chat, Live voice, speech-to-text): a model that is off is left out of the chat model picker, workers and every list on Use models for.
    // The engine stores only plain ids (no spaces, at most 233 characters); another id cannot be switched off.
    toggle.disabled = !/^[\x21-\x7e]{1,233}$/.test(id);
    drawSwitch(toggle, on);
    toggle.onclick = () => {
      const next = new Set(state.picker?.models || []);
      if (next.has(id)) next.delete(id); else next.add(id);
      void call('setPicker', {models: [...next]});
    };
    const [text, tone] = result ? checkText[result.code] ?? checkText.error : ['Not checked', 'none'];
    const dot = node('span', null, 'statusDot ' + (warning && tone !== 'bad' ? 'warn' : tone));
    dot.setAttribute('aria-hidden', 'true');
    const name = node('span', label, 'modelName');
    const about = {live: formatNames[entry.format ?? provider?.defaultFormat] || 'Live API format', stt: formatNames[sttFormatOf(provider, remoteId)] || 'No speech-to-text API on this server'}[kind];
    const bits = [remoteId !== label && remoteId, model ? (model.images ? 'Text + images' : 'Text only') : about || 'Not listed yet', model?.context && formatNumber(model.context) + ' tokens', model?.reasoning?.levels?.length && 'Thinking'];
    name.append(node('small', bits.filter(Boolean).join(' · ')));
    if (warning && warningText[warning]) name.append(node('small', '! ' + warningText[warning], 'modelWarn'));
    row.append(toggle, dot, name, kindPill(kind));
    if (provider) {
      row.append(node('span', text + (result?.code === 'error' && result.status ? ' (HTTP ' + result.status + ')' : ''), 'checkPill ' + tone));
      const gear = node('button', '⚙', 'modelEditButton');
      gear.type = 'button'; gear.dataset.key = 'gear:' + id; gear.title = 'Model settings';
      gear.setAttribute('aria-label', 'Model settings for ' + label);
      gear.onclick = () => { modelEdit = {id: provider.id, remoteId}; openModelsDialog('model', gear); };
      row.append(gear);
    }
    rows.push(row);
  }
  if (!all.length) {
    if (!provider) rows.push(node('p', 'No ChatGPT models yet. Sign in in General.', 'groupEmpty'));
    else {
      const empty = node('p', 'No models yet. ', 'groupEmpty'), link = node('button', providerPresets[provider.preset]?.azure ? 'Add deployment names' : sttOnly(providerPresets[provider.preset]) ? 'Add model names' : 'Choose models', 'linkButton');
      link.type = 'button'; link.dataset.action = 'choose'; link.dataset.key = 'empty:' + provider.id;
      link.onclick = () => openChooser(provider, link);
      empty.append(link);
      rows.push(empty);
    }
  }
  return {rows, matched};
}
// The Use this model switch. A click changes only the switches (state.picker is not in the renderProviders signature), as a tick does in Choose models.
function drawSwitch(toggle, on) {
  toggle.setAttribute('aria-checked', String(on));
  toggle.title = toggle.disabled ? 'This model id has spaces or other characters, so it cannot be switched off.' : on ? 'On: this model can be used' : 'Off: this model is not used anywhere';
}
function renderProviders() {
  setText('providerHelp', state.demo ? 'Demo only. The server is simulated and nothing is sent anywhere. Use any text as a key.' : providerHelpText);
  syncDialogBusy();
  const list = $('providerList');
  const signature = JSON.stringify([providerData, state.providers, state.models, state.model, providerResults, checklistRev, [...checking], state.modelChecks, state.modelWarnings, modelsFilter, modelsQuery]);
  if (signature === providerSignature) {
    for (const toggle of list.querySelectorAll('[data-switch]')) drawSwitch(toggle, modelOn(toggle.dataset.switch));
    return;
  }
  providerSignature = signature;
  const focusKey = list.contains(document.activeElement) ? document.activeElement.dataset.key : null, restoreScroll = keepScroll(list);
  list.replaceChildren();
  if (providerData.error) list.append(node('p', providerData.error, 'providerError'));
  const terms = modelsQuery.trim().toLowerCase().split(/\s+/).filter(Boolean), narrowed = terms.length > 0 || modelsFilter !== 'all';
  let shown = 0;
  for (const group of [{id: 'chatgpt', label: 'ChatGPT', provider: null}, ...providerData.providers.map(p => ({id: p.id, label: p.label, provider: p}))]) {
    const {rows, matched} = renderGroupRows(group, terms);
    if (narrowed && !matched) continue;
    shown++;
    const section = node('section', null, 'serverGroup'), body = node('div', null, 'groupRows');
    section.dataset.group = group.id; section.setAttribute('aria-labelledby', 'group-' + group.id);
    section.append(groupHead(group));
    const status = group.provider && (state.providers || []).find(entry => entry.id === group.id);
    if (status?.error) section.append(node('p', status.error, 'providerError'));
    const result = providerResults[group.id];
    // No role=status here: the list is redrawn often; #providerStatus announces the result once.
    if (result) section.append(node('p', result.text, 'providerResult' + (result.error ? ' error' : '')));
    body.append(...rows);
    section.append(body);
    list.append(section);
  }
  if (narrowed && !shown) list.append(node('p', 'No model matches.', 'groupEmpty'));
  // A state push (for example during a Check) redraws the list: keep the open menu and the focus.
  const menuFor = openMenu && list.querySelector('[data-menu="' + CSS.escape(openMenu) + '"]');
  if (menuFor) { menuFor.nextElementSibling.hidden = false; menuFor.setAttribute('aria-expanded', 'true'); }
  if (focusKey) list.querySelector('[data-key="' + CSS.escape(focusKey) + '"]')?.focus({preventScroll: true});
  restoreScroll();
}
// Manage in the chat model picker opens Preferences, Models on that server's group.
function focusGroup() {
  const head = pendingGroup && $('providerList').querySelector('[data-group="' + CSS.escape(pendingGroup) + '"] .groupName');
  if (!head || !head.getClientRects().length) return;
  pendingGroup = null;
  head.focus();
}
// Manage clears the search and the chips, so the server's group is shown.
function resetModelsFilter() {
  modelsQuery = ''; modelsFilter = 'all'; $('serverSearch').value = '';
  for (const chip of document.querySelectorAll('#providerSettings [data-filter]')) chip.setAttribute('aria-pressed', String(chip.dataset.filter === 'all'));
}
$('serverSearch').oninput = () => { modelsQuery = $('serverSearch').value; renderProviders(); };
for (const chip of document.querySelectorAll('#providerSettings [data-filter]')) chip.onclick = () => {
  modelsFilter = chip.dataset.filter;
  for (const other of document.querySelectorAll('#providerSettings [data-filter]')) other.setAttribute('aria-pressed', String(other === chip));
  renderProviders();
};
wireMenu($('addModels'), $('addModelsMenu'), 'add');
document.addEventListener('click', event => { if (!event.target.closest?.('.menuWrap')) closeMenus(); });
// The popup: one holder is shown at a time. Escape and the backdrop close only the popup; focus goes back to the button that opened it.
const dialogHolders = ['providerForm', 'urlForm', 'modelChecklist', 'modelForm'];
const dialogKinds = {wizard: ['providerForm', 'New server'], settings: ['providerForm', 'Server settings'], url: ['urlForm', 'One model by URL'], choose: ['modelChecklist', 'Choose models'], model: ['modelForm', 'Model settings']};
let dialogKind = null, dialogOpener = null, dialogKey = null;
// No server edit, key change or second server request while a Check or a listing runs (main refuses them too).
function modelsBusy() { return checking.size > 0 || checklist?.busy === true; }
function syncDialogBusy() {
  const busy = modelsBusy();
  for (const el of $('modelsDialogBody').querySelectorAll('[data-busy-lock]')) el.disabled = busy || el.dataset.busyLock !== '1';
  for (const el of $('modelsDialogBody').querySelectorAll('.busyHint')) {
    el.hidden = !busy;
    el.firstChild.textContent = checking.size ? 'A check is running. Wait for it, or stop it.' : 'The model list is loading. Wait for it.';
    el.lastChild.hidden = !checking.size;
  }
}
// The busy note of a popup form, with its own Stop check (the one in the ⋯ menu is behind the popup).
function busyNote() {
  const row = node('div', null, 'busyHint'), stop = node('button', 'Stop check', 'busyStop');
  stop.type = 'button'; stop.onclick = () => void app.call('stopCheck').catch(() => {});
  row.append(node('p', null, 'providerNote'), stop); row.hidden = true;
  return row;
}
function drawDialog() {
  const [holder, title] = dialogKinds[dialogKind];
  $('modelsDialogTitle').textContent = dialogKind === 'choose' && wizard ? 'New server · Choose models' : title;
  modelsDialog.classList.toggle('wide', dialogKind === 'choose' || (dialogKind === 'wizard' && wizard?.step === 1));
  for (const id of dialogHolders) if (id !== holder) { $(id).hidden = true; $(id).replaceChildren(); }
  $(holder).hidden = false;
  ({wizard: renderServerWizard, settings: renderServerSettings, url: renderUrlForm, choose: renderChecklist, model: renderModelForm})[dialogKind]();
  syncDialogBusy();
}
function focusDialog() {
  const holder = $(dialogKinds[dialogKind][0]);
  (holder.querySelector('[role=radio][tabindex="0"], input:not(:disabled), select:not(:disabled), button:not(:disabled)') || $('modelsDialogClose')).focus({preventScroll: true});
}
// Opened only from a click (a popup opened without one can close together with Preferences on one Escape). Wizard steps re-draw in the open popup.
function openModelsDialog(kind, opener) {
  if (!panel.open) return;
  closeMenus();
  if (!modelsDialog.open) { dialogOpener = opener || null; dialogKey = opener?.dataset.key || null; }
  dialogKind = kind;
  $('modelsDialogStatus').textContent = '';
  $('modelsDialogStatus').classList.remove('error');
  drawDialog();
  if (!modelsDialog.open) modelsDialog.showModal();
  $('modelsDialogBody').scrollTop = 0;
  placeStop();
  focusDialog();
}
modelsDialog.onclose = () => {
  if (modelsDialog.open) return;
  // Model settings: a field still being typed in when the popup closes (Esc) is saved too.
  modelFormFlush?.(); modelFormFlush = null;
  // A server saved in the wizard and then left is still saved; the model list is refreshed for it.
  if (wizard?.id && !wizard.applied) void applyProviders('Saved.');
  providerEdit = urlForm = modelEdit = wizard = providerConfirm = dialogKind = null;
  checklist = null; checklistRev++;
  for (const id of dialogHolders) { $(id).hidden = true; $(id).replaceChildren(); }
  $('modelsDialogStatus').textContent = '';
  placeStop();
  renderProviders();
  const back = dialogOpener?.isConnected && dialogOpener.getClientRects().length && !dialogOpener.disabled ? dialogOpener :
    (dialogKey && $('providerList').querySelector('[data-key="' + CSS.escape(dialogKey) + '"]')) || $('addModels');
  dialogOpener = dialogKey = null;
  if (panel.open) back.focus({preventScroll: true});
};
$('modelsDialogClose').onclick = () => modelsDialog.close();
// Choose models (E5) and add a model by URL (E4). "Get models" asks the server for its list (nothing is saved); the choice is saved only with Save choice.
const chatLike = /embed|whisper|tts|transcri|rerank|moderation|dall-e|image|audio|realtime/i;
const isChatItem = item => item.chat === true || (item.chat == null && !chatLike.test(item.remoteId));
// The short list shows chat, Live and speech-to-text models (speech-to-text only when the server type has a speech-to-text API). Text-to-speech names are left out (checklistRows).
const listable = (item, preset) => isChatItem(item) || item.kind === 'live' || (item.kind === 'stt' && preset.formats.some(f => sttFormats.includes(f)));
const modelNameRule = /^[\x21-\x7e]{1,200}$/;
const MAX_CHOSEN = 300;
function checklistProvider() { return providerData.providers.find(p => p.id === checklist?.id); }
// Check all listed models of a server, or only the given names (Model settings, Check model).
async function checkModels(provider, only) {
  if (modelsBusy()) return;
  const names = (only ?? serverModelRows(provider).map(r => r.remoteId)).filter(n => modelNameRule.test(n)).slice(0, 50);
  if (!names.length) { providerResults[provider.id] = {text: 'No models to check. Choose models first.', error: true}; renderProviders(); return; }
  checking.add(provider.id);
  providerResults[provider.id] = {text: 'Checking ' + names.length + (names.length === 1 ? ' model…' : ' models…')};
  renderProviders();
  try {
    const result = await app.call('checkModels', {id: provider.id, models: names});
    const stoppedText = {cancelled: ' The check was stopped.', deadline: ' The check took too long and was stopped.', changed: ' The server changed during the check, so it was stopped.'}[result.stopped] ?? '';
    providerResults[provider.id] = {text: 'Checked ' + result.count + (result.count === 1 ? ' model: ' : ' models: ') + result.works + ' work' + (result.works === 1 ? 's' : '') + ', ' + result.failed + ' need attention.' + (result.truncated ? ' Only the first 50 were checked.' : '') + stoppedText + (result.notChecked ? ' Not checked: ' + result.notChecked + '.' : ''), error: result.failed > 0 || Boolean(result.stopped)};
  } catch (error) {
    providerResults[provider.id] = {text: error.message || 'The check failed.', error: true};
  } finally {
    checking.delete(provider.id);
    renderProviders();
  }
  const done = providerResults[provider.id];
  if (!modelsDialog.open) providerMessage(provider.label + ': ' + done.text, done.error === true);
}
// The picks start from the saved entries, plus (for an "all" server) what the picker shows now, up to the limit.
function initialPicks(provider) {
  const picked = new Map();
  for (const [name, entry] of Object.entries(provider.models ?? {})) if (!entry.hidden) picked.set(name, entry.format ?? null);
  if (provider.modelMode === 'all') for (const m of state.models || []) if (m.provider === provider.id && picked.size < MAX_CHOSEN && !picked.has(m.remoteId)) picked.set(m.remoteId, null);
  return picked;
}
function openChecklist(provider, listed, result, picked, kinds) {
  checklist = {id: provider.id, token: {}, busy: false, listed, items: result?.items ?? [], truncated: result?.truncated === true, picked: picked ?? initialPicks(provider), kinds: kinds ?? new Map(), search: '', chatOnly: true, shown: 200, message: ''};
  checklistRev++;
}
async function getModels(id) {
  if (modelsBusy()) return;
  const provider = providerData.providers.find(p => p.id === id);
  if (!provider) return;
  const token = {}, picked = checklist?.id === id ? checklist.picked : initialPicks(provider), kinds = checklist?.id === id ? checklist.kinds : new Map();
  checklist = {id, token, busy: true, listed: false, items: [], truncated: false, picked, kinds, search: '', chatOnly: true, shown: 200, message: 'Asking the server…'};
  checklistRev++; renderChecklist(); renderProviders();
  try {
    const result = await app.call('listServerModels', {id});
    if (checklist?.token !== token) return;
    openChecklist(provider, true, result, picked, kinds);
    renderChecklist(); renderProviders();
    $('checklistSearch')?.focus();
  } catch (error) {
    if (checklist?.token !== token) return;
    checklist = {...checklist, busy: false, message: error.message || 'The server did not answer.', error: true};
    checklistRev++; renderChecklist(); renderProviders();
    $('getModels')?.focus();
  }
}
function checklistRows() {
  const c = checklist, provider = checklistProvider(), seen = new Set(c.items.map(i => i.remoteId));
  const extra = [...new Set([...c.picked.keys(), ...Object.keys(provider?.models ?? {})])].filter(name => !seen.has(name)).map(name => ({remoteId: name, label: name, chat: true, added: true}));
  // Text-to-speech models cannot be added (main refuses them), so Get models leaves them out.
  return [...extra, ...c.items].filter(r => (provider?.models?.[r.remoteId] ? kindOf(provider, r.remoteId) : ttsName.test(r.remoteId) ? 'tts' : 'chat') !== 'tts');
}
async function saveChoice() {
  const c = checklist, provider = checklistProvider();
  if (!c || c.busy || !provider) return;
  const old = provider.models ?? {}, models = {};
  for (const [name, format] of c.picked) {
    const {hidden, format: oldFormat, ...rest} = old[name] ?? {added: true}, kind = c.kinds.get(name);
    models[name] = {...rest, ...(format ? {format} : {}), ...(kind ? {kind} : {})};
  }
  for (const [name, entry] of Object.entries(old)) if (!c.picked.has(name) && Object.keys(entry).some(k => k !== 'added' && k !== 'format')) models[name] = {...entry, hidden: true};
  const {hasKey, ...saved} = provider;
  if (await call('saveProvider', {...saved, modelMode: 'chosen', models}, result => { providerData = result; })) {
    if (wizard) wizard.applied = true;
    modelsDialog.close(); renderProviders();
    await applyProviders('Choice saved.');
  }
}
function renderChecklist() {
  const holder = $('modelChecklist');
  holder.replaceChildren();
  const provider = checklistProvider();
  if (!checklist || !provider) return;
  const c = checklist, preset = providerPresets[provider.preset] ?? providerPresets.other, speechOnly = sttOnly(preset);
  // "Get models" stays an explicit button: no request is sent until it is pressed. A speech-to-text server (Deepgram) has no list: names are typed.
  const get = node('button', c.busy ? 'Getting…' : 'Get models'); get.type = 'button'; get.id = 'getModels'; get.disabled = c.busy; get.dataset.busyLock = '1'; get.hidden = speechOnly;
  get.onclick = () => getModels(provider.id);
  const top = node('div', null, 'row'); top.append(node('span', provider.label + ' · ' + presetName(provider.preset)), get);
  holder.append(top, node('p', speechOnly ? 'This server has no model list. Type the model name below (for example ' + (preset.sttModel ?? 'nova-3') + '). Nothing is saved until you press Save choice.' : 'Get models asks the server for its list. Nothing is saved until you press Save choice.', 'providerNote'));
  const message = node('p', c.message, 'providerNote' + (c.error ? ' error' : '')); message.id = 'checklistMessage'; message.setAttribute('role', 'status');
  holder.append(message);
  if (c.busy) return;
  if (preset.azure) holder.append(node('p', 'Azure lists the models your account may use, not your deployments. Add each deployment by name.', 'providerNote'));
  const counts = node('p', null, 'providerNote'); counts.id = 'checklistCounts';
  const search = providerInput('text', c.search, 100); search.id = 'checklistSearch'; search.placeholder = 'Search the list'; search.setAttribute('aria-label', 'Search the list');
  const chatOnly = document.createElement('input'); chatOnly.type = 'checkbox'; chatOnly.checked = c.chatOnly; chatOnly.id = 'checklistChatOnly';
  const chatRow = node('label', null, 'check'); chatRow.append(chatOnly, node('span', 'Chat, Live and speech-to-text models only')); chatRow.hidden = speechOnly;
  const list = node('div', null, 'checkList'); list.id = 'checklistRows';
  const advice = node('p', null, 'providerNote'); advice.id = 'checklistAdvice';
  let visible = [];
  const drawCounts = (rows = checklistRows()) => {
    const chat = rows.filter(isChatItem).length;
    counts.textContent = rows.length + ' found · ' + chat + ' chat · ' + c.picked.size + ' chosen' + (c.truncated ? ' · the list was cut at 1,000' : '');
    advice.textContent = provider.modelMode !== 'all' ? '' : chat > 50 ? 'This server has many models. "Only the ones I choose" keeps the model list short. Save choice switches to it.' : 'Save choice switches this server to "Only the ones I choose".';
  };
  // One row. A tick changes only its row and the counts: rebuilding the list would remove the focused box, and Chromium then scrolls the list to the top.
  const rowOf = r => {
    const box = document.createElement('input'); box.type = 'checkbox'; box.checked = c.picked.has(r.remoteId);
    const text = node('span');
    const label = () => { text.textContent = [r.remoteId, r.deprecated && '(retiring)', r.live && 'Live', r.added && 'added by name', c.picked.get(r.remoteId) && formatNames[c.picked.get(r.remoteId)]].filter(Boolean).join(' · '); };
    box.onchange = () => {
      if (box.checked && c.picked.size >= MAX_CHOSEN) { box.checked = false; c.message = 'You can choose up to ' + MAX_CHOSEN + ' models for one server.'; message.textContent = c.message; return; }
      if (box.checked) c.picked.set(r.remoteId, r.format ?? null); else c.picked.delete(r.remoteId);
      label(); drawCounts();
    };
    label();
    // A name picked with a speech-to-text format (or on a speech-to-text server) is a speech-to-text model.
    const picked = c.picked.get(r.remoteId) ?? (c.picked.has(r.remoteId) && r.added ? provider.defaultFormat : null);
    // A type chosen with Add wins; a name added by name and not saved yet shows the guess.
    const kind = c.kinds.get(r.remoteId) || (speechOnly || sttFormats.includes(picked) ? 'stt' : r.kind ?? (provider.models?.[r.remoteId] ? kindOf(provider, r.remoteId) : guessKind(r.remoteId, picked ?? provider.defaultFormat)));
    const row = node('label', null, 'check'); row.append(box, text, kindPill(kind));
    return row;
  };
  // Show more adds the next rows under the old ones and moves the focus to the first new box (the same reason: the focused element is never removed).
  const moreButton = () => {
    const more = node('button', 'Show more (' + (visible.length - c.shown) + ')'); more.type = 'button'; more.id = 'checklistMore';
    more.onclick = () => {
      const added = visible.slice(c.shown, c.shown + 200).map(rowOf);
      c.shown += 200;
      more.before(...added);
      added[0]?.querySelector('input').focus({preventScroll: true});
      if (visible.length > c.shown) more.textContent = 'Show more (' + (visible.length - c.shown) + ')'; else more.remove();
    };
    return more;
  };
  const draw = () => {
    const rows = checklistRows(), needle = c.search.trim().toLowerCase();
    visible = rows.filter(r => (!c.chatOnly || listable(r, preset) || c.picked.has(r.remoteId)) && (!needle || (r.remoteId + ' ' + r.label).toLowerCase().includes(needle)));
    drawCounts(rows);
    list.replaceChildren(...visible.slice(0, c.shown).map(rowOf));
    if (visible.length > c.shown) list.append(moreButton());
    if (!visible.length) list.append(node('p', c.listed ? 'No model matches.' : 'No models yet. Press Get models, or add one by name.', 'providerNote'));
  };
  const all = node('button', 'Select all shown'); all.type = 'button'; all.id = 'checklistAll';
  all.onclick = () => {
    for (const r of visible) { if (c.picked.size >= MAX_CHOSEN) break; if (!r.deprecated && !c.picked.has(r.remoteId)) c.picked.set(r.remoteId, r.format ?? null); }
    draw();
  };
  const none = node('button', 'Clear'); none.type = 'button'; none.id = 'checklistNone';
  none.onclick = () => { c.picked.clear(); draw(); };
  search.oninput = () => { c.search = search.value; c.shown = 200; draw(); };
  chatOnly.onchange = () => { c.chatOnly = chatOnly.checked; c.shown = 200; draw(); };
  const pair = node('span', null, 'rowButtons'); pair.append(all, none);
  const tools = node('div', null, 'row'); tools.append(chatRow, pair);
  // Add by name: a deployment or model the list cannot show.
  const name = providerInput('text', '', 200); name.id = 'checklistName'; name.setAttribute('aria-label', 'Model name'); name.placeholder = preset.azure ? 'Deployment name' : 'Model name';
  const format = document.createElement('select'); format.id = 'checklistFormat'; format.setAttribute('aria-label', 'API format');
  for (const f of preset.formats) format.append(new Option(formatNames[f], f));
  format.value = provider.defaultFormat ?? preset.formats[0]; format.hidden = preset.formats.length < 2;
  const kindPick = addTypeControl('checklistKind');
  name.oninput = format.onchange = () => kindPick.sync(name.value.trim(), format.value);
  const add = node('button', 'Add'); add.type = 'button'; add.id = 'checklistAdd';
  add.onclick = () => {
    const text = name.value.trim();
    if (!modelNameRule.test(text)) { c.message = 'Enter the model name: 1 to 200 characters, with no spaces.'; message.textContent = c.message; return; }
    if (c.picked.size >= MAX_CHOSEN && !c.picked.has(text)) { c.message = 'You can choose up to ' + MAX_CHOSEN + ' models for one server.'; message.textContent = c.message; return; }
    c.picked.set(text, format.value === (provider.defaultFormat ?? preset.formats[0]) ? null : format.value);
    if (kindPick.type.value) c.kinds.set(text, kindPick.type.value); else c.kinds.delete(text);
    name.value = ''; kindPick.reset(); kindPick.sync('', format.value); c.message = '"' + text + '" is chosen. Press Save choice to keep it.'; message.textContent = c.message;
    draw();
  };
  kindPick.sync('', format.value);
  const nameRow = node('div', null, 'row'); nameRow.append(name, format, kindPick.type, add);
  const save = node('button', 'Save choice', 'primary'); save.type = 'button'; save.id = 'checklistSave'; save.dataset.busyLock = '1'; save.onclick = saveChoice;
  const close = node('button', wizard ? 'Skip for now' : 'Close'); close.type = 'button'; close.id = 'checklistClose';
  close.onclick = () => modelsDialog.close();
  const buttons = node('div', null, 'providerActions'); buttons.append(save, close);
  holder.append(counts, search, tools, advice, list, nameRow, kindPick.note, busyNote(), buttons);
  draw();
}
function renderUrlForm() {
  const holder = $('urlForm');
  holder.replaceChildren();
  if (!urlForm) return;
  let parsed = null;
  const form = document.createElement('form');
  form.noValidate = true;
  const url = providerInput('text', '', 500), name = providerInput('text', '', 200), key = providerInput('password', '', 512);
  const remote = document.createElement('input'); remote.type = 'checkbox';
  const remoteRow = node('label', null, 'check');
  remoteRow.append(remote, node('span', 'This server is on another computer. Text and screenshots will be sent to it.'));
  const preview = node('p', null, 'providerNote'); preview.id = 'urlPreview'; preview.setAttribute('role', 'status');
  const check = node('button', 'Check address'); check.type = 'button'; check.id = 'urlCheck';
  const add = node('button', 'Add model', 'primary'); add.type = 'submit'; add.id = 'urlAdd'; add.disabled = true;
  const cancel = node('button', 'Cancel'); cancel.type = 'button';
  const nameRow = providerField('Model name', name, 'urlName'), keyRow = providerField('Key (optional)', key, 'urlKey');
  const kindPick = addTypeControl('urlKind'), typeRow = providerField('Type', kindPick.type, 'urlKind');
  typeRow.append(kindPick.note);
  // Add model saves a server, so it is locked while a check or a listing runs.
  const sync = () => { add.dataset.busyLock = parsed ? '1' : '0'; add.disabled = !parsed || modelsBusy(); nameRow.hidden = keyRow.hidden = typeRow.hidden = !parsed; remoteRow.hidden = !parsed?.needsRemote; if (parsed) kindPick.sync(name.value.trim(), parsed.format); };
  url.oninput = () => { parsed = null; preview.textContent = ''; sync(); };
  name.oninput = () => { if (parsed) kindPick.sync(name.value.trim(), parsed.format); };
  check.onclick = async () => {
    parsed = null; sync();
    try {
      // Only the text is read. No request is sent.
      const result = await app.call('parseModelURL', {url: url.value});
      parsed = result;
      if (!name.value.trim()) name.value = result.name;
      preview.textContent = 'Found: API format ' + result.formatName + ' · Host: ' + result.host + ' · ' + (result.server ? 'Joins the server "' + result.server.label + '".' : 'Makes a new server: ' + result.presetName + '.') + (result.note ? ' ' + result.note : '');
      providerMessage('');
    } catch (error) { preview.textContent = error.message || 'This address cannot be used.'; }
    sync();
  };
  cancel.onclick = () => modelsDialog.close();
  form.append(node('p', 'Paste the full address of the model, for example https://my-resource.openai.azure.com/openai/v1/chat/completions. A speech-to-text address ends with /audio/transcriptions. No request is sent.', 'providerNote'),
    providerField('Model address', url, 'urlAddress'), preview, nameRow, typeRow, keyRow, remoteRow, busyNote(), (() => { const row = node('div', null, 'providerActions'); row.append(check, add, cancel); return row; })());
  form.onsubmit = async event => {
    event.preventDefault();
    if (!parsed) return;
    const payload = {url: url.value, name: name.value.trim(), serverId: parsed.server?.id ?? null, remote: remote.checked, ...(kindPick.type.value ? {kind: kindPick.type.value} : {}), ...(key.value.trim() ? {key: key.value.trim()} : {})};
    key.value = '';
    if (await call('addModelByURL', payload, result => { providerData = result; })) {
      modelsDialog.close(); renderProviders();
      await applyProviders('Added. No request was sent.');
    }
  };
  sync();
  holder.append(form);
}
$('addByURL').onclick = () => { urlForm = {}; openModelsDialog('url', $('addModels')); };
// One model of one server. Only a value the user changed, or one that was already saved, is written, so the listing and the built-in defaults keep working for the rest.
let modelFormFlush = null;
const thinkingLevels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function renderModelForm() {
  const holder = $('modelForm');
  holder.replaceChildren();
  const provider = providerData.providers.find(p => p.id === modelEdit?.id);
  if (!provider) return;
  const remoteId = modelEdit.remoteId, entry = provider.models?.[remoteId] ?? {};
  const model = (state.models || []).find(m => m.provider === provider.id && m.remoteId === remoteId);
  const form = document.createElement('form');
  form.noValidate = true;
  const initial = {label: entry.label ?? model?.label ?? remoteId, images: entry.images ?? model?.images ?? false, tools: entry.tools !== false, context: entry.context ?? model?.context ?? '', maxOutput: entry.maxOutput ?? ''};
  const reasoning = entry.reasoning ?? model?.reasoning ?? null;
  const label = providerInput('text', initial.label, 80);
  const checkbox = (value, text) => { const box = document.createElement('input'); box.type = 'checkbox'; box.checked = value; const row = node('label', null, 'check'); row.append(box, node('span', text)); return [box, row]; };
  const [images, imagesRow] = checkbox(initial.images, 'This model can read images');
  const [tools, toolsRow] = checkbox(initial.tools, 'This model can use tools (turn off if the server refuses them)');
  images.id = 'modelImages'; tools.id = 'modelTools';
  const context = providerInput('number', String(initial.context), 9), maxOutput = providerInput('number', String(initial.maxOutput), 9);
  for (const input of [context, maxOutput]) { input.min = '256'; input.step = '1'; }
  context.min = '4096'; context.max = '2000000'; maxOutput.max = '1000000';
  // The API format of this model (only when the server offers more than one) and the name of its reply limit parameter (chat format only).
  const offered = providerPresets[provider.preset]?.formats ?? [], defaultFmt = provider.defaultFormat ?? offered[0];
  const format = document.createElement('select');
  for (const f of offered) format.append(new Option(formatNames[f], f));
  format.value = entry.format ?? defaultFmt;
  const limitParam = document.createElement('select');
  limitParam.append(new Option('Server default', ''), new Option('max_tokens', 'max_tokens'), new Option('max_completion_tokens', 'max_completion_tokens'));
  limitParam.value = entry.maxOutputParam ?? '';
  const formatRow = providerField('API format', format, 'modelFormat'), limitRow = providerField('Reply limit name', limitParam, 'modelMaxOutputParam');
  // Type (saved as `kind`; empty = Auto from the API format and the name). A Live format can only be Live voice; a chat format can be Chat or Speech-to-text; a speech-to-text format only Speech-to-text.
  const type = document.createElement('select');
  let typeValue = entry.kind ?? '';
  // Language (speech-to-text only, optional): a short code such as en. Main checks it.
  const language = providerInput('text', entry.language ?? '', 12); language.placeholder = 'Auto';
  const languageRow = providerField('Language code (optional, for example en)', language, 'modelLanguage');
  // Images, tools, context, reply limit and thinking are for chat models only: a speech-to-text model shows Type, API format and Language. Hidden values stay saved.
  const chatOnly = node('div', null, 'chatFields'); chatOnly.id = 'modelChatFields';
  const kindNow = () => type.value || (sttFormats.includes(format.value) ? 'stt' : model ? 'chat' : kindOf(provider, remoteId));
  const syncLanguage = () => { languageRow.hidden = kindNow() !== 'stt'; chatOnly.hidden = kindNow() === 'stt'; };
  type.onchange = () => { typeValue = type.value; syncLanguage(); };
  const typeRow = providerField('Type', type, 'modelKind');
  typeRow.append(node('p', 'Auto guesses the type from the API format and the name. Now: ' + kindNames[model ? 'chat' : kindOf(provider, remoteId)] + '. The type decides where the model is listed in Use models for.', 'providerNote'));
  const syncType = () => {
    const choices = typeChoices(format.value);
    type.replaceChildren(...choices.map(([value, text]) => new Option(text, value)));
    type.value = choices.some(([value]) => value === typeValue) ? typeValue : '';
    syncLanguage();
  };
  const syncFormat = () => { formatRow.hidden = offered.length < 2; limitRow.hidden = format.value !== 'chat'; syncType(); };
  format.onchange = syncFormat; syncFormat();
  const levelBoxes = new Map(), levelRow = node('div', null, 'levels');
  const defaultLevel = document.createElement('select');
  const syncDefault = () => {
    const keep = defaultLevel.value;
    defaultLevel.replaceChildren(new Option('Model default', ''));
    for (const [level, box] of levelBoxes) if (box.checked) defaultLevel.append(new Option(level, level));
    defaultLevel.value = [...defaultLevel.options].some(o => o.value === keep) ? keep : '';
  };
  for (const level of thinkingLevels) {
    const [box, row] = checkbox(reasoning?.levels?.includes(level) === true, level);
    box.id = 'modelLevel-' + level; box.onchange = syncDefault;
    levelBoxes.set(level, box); levelRow.append(row);
  }
  syncDefault(); defaultLevel.value = reasoning?.default ?? '';
  // Check this one model; the result is shown here and in the list.
  const checkKey = provider.id + '/' + remoteId, pill = node('span', null, 'checkPill');
  const drawPill = () => { const r = state.modelChecks?.[checkKey], [text, tone] = r ? checkText[r.code] ?? checkText.error : ['Not checked', 'none']; pill.textContent = text + (r?.code === 'error' && r.status ? ' (HTTP ' + r.status + ')' : ''); pill.className = 'checkPill ' + tone; };
  const check = node('button', 'Check model'); check.type = 'button'; check.id = 'modelCheck'; check.dataset.busyLock = '1';
  check.onclick = async () => {
    check.disabled = true; check.textContent = 'Checking…';
    // A field save that is still running goes first, so the check tests the saved settings.
    if (saves) await saving;
    await checkModels(current() ?? provider, [remoteId]);
    // The popup may be closed, or show another form, by now.
    if (!form.isConnected) return;
    drawPill(); check.textContent = 'Check model'; check.disabled = modelsBusy();
    const r = providerResults[provider.id];
    if (r && modelsDialog.open) providerMessage(r.text, r.error === true);
  };
  drawPill();
  const buttons = node('div', null, 'providerActions');
  // Remove from list: the same rule as Save choice. An entry with settings, or one on an "all" server, is kept as hidden; else it is deleted.
  const remove = node('button', 'Remove from list'); remove.type = 'button'; remove.id = 'modelRemove'; remove.dataset.busyLock = '1';
  const sure = node('button', 'Confirm remove'); sure.type = 'button'; sure.id = 'modelRemoveConfirm'; sure.dataset.busyLock = '1'; sure.hidden = true;
  const keep = node('button', 'Keep'); keep.type = 'button'; keep.hidden = true;
  remove.onclick = () => { remove.hidden = true; sure.hidden = keep.hidden = false; keep.focus(); };
  keep.onclick = () => { remove.hidden = false; sure.hidden = keep.hidden = true; remove.focus(); };
  sure.onclick = async () => {
    await saving;
    const now = current() ?? provider, saved0 = now.models?.[remoteId] ?? {};
    const {hasKey, ...saved} = now, models = {...saved.models}, all = (now.modelMode ?? 'all') === 'all' && !providerPresets[now.preset]?.azure;
    if (all || Object.keys(saved0).some(k => k !== 'added' && k !== 'format')) models[remoteId] = {...saved0, hidden: true}; else delete models[remoteId];
    if (await call('saveProvider', {...saved, models}, result => { providerData = result; })) {
      modelsDialog.close(); renderProviders();
      await applyProviders('Removed from the list.');
    }
  };
  buttons.append(remove, sure, keep);
  chatOnly.append(imagesRow, toolsRow,
    providerField('Context size (tokens, 4096 to 2,000,000)', context, 'modelContext'),
    providerField('Reply limit (tokens, 256 to 1,000,000; empty = server default)', maxOutput, 'modelMaxOutput'), limitRow,
    node('p', 'Thinking levels the model accepts:', 'providerNote'), levelRow, providerField('Default thinking level', defaultLevel, 'modelDefaultLevel'));
  // Check model is the last control: change the settings first, then check them.
  const checkRow = node('div', null, 'row'); checkRow.append(pill, check);
  form.append(node('p', provider.label + ' · ' + remoteId, 'providerNote'),
    providerField('Name in the list', label, 'modelLabel'), typeRow, formatRow, languageRow, chatOnly,
    buttons, busyNote(), checkRow);
  // Fields are locked while a check runs (main refuses a save then).
  for (const el of form.querySelectorAll('input, select')) el.dataset.busyLock = '1';
  // Every field applies on change, like Preferences (there is no Save button). A value that is not valid is not saved: the field goes back to the saved value and the message is shown.
  const current = () => providerData.providers.find(p => p.id === provider.id);
  const flat = value => JSON.stringify(Object.keys(value).sort().map(key => [key, value[key]]));
  const store = async () => {
    const now = current();
    if (!now) return;
    const base = now.models?.[remoteId] ?? {}, next = {...base};
    let invalid = '';
    // `entry` is the entry when the popup opened: a value set back to its start is removed again.
    const pin = (key, value, start) => { if (key in entry || value !== start) next[key] = value; else delete next[key]; };
    const whole = (input, key, start, min, max, text) => {
      const value = input.value.trim();
      if (!value) { delete next[key]; return; }
      if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) { invalid = text; input.value = String(base[key] ?? start); return; }
      pin(key, Number(value), start);
    };
    const name = label.value.trim();
    if (!name) delete next.label; else pin('label', name, initial.label);
    pin('images', images.checked, initial.images); pin('tools', tools.checked, initial.tools);
    whole(context, 'context', initial.context, 4096, 2000000, 'The context size must be a whole number from 4096 to 2,000,000.');
    whole(maxOutput, 'maxOutput', initial.maxOutput, 256, 1000000, 'The reply limit must be a whole number from 256 to 1,000,000.');
    if (format.value !== defaultFmt) next.format = format.value; else delete next.format;
    if (type.value) next.kind = type.value; else delete next.kind;
    const lang = languageRow.hidden ? '' : language.value.trim();
    if (!lang) delete next.language;
    else if (/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(lang)) next.language = lang;
    else { invalid = 'The language is a short code such as en or fa.'; language.value = base.language ?? ''; }
    if (limitParam.value && format.value === 'chat') next.maxOutputParam = limitParam.value; else delete next.maxOutputParam;
    const levels = thinkingLevels.filter(level => levelBoxes.get(level).checked);
    if (!levels.length) delete next.reasoning;
    else { const value = {levels, default: defaultLevel.value || null}; if ('reasoning' in entry || JSON.stringify(value) !== JSON.stringify(reasoning && {levels: reasoning.levels, default: reasoning.default ?? null})) next.reasoning = value; else delete next.reasoning; }
    if (invalid) { providerMessage(invalid, true); return; }
    if (flat(next) === flat(base)) return;
    const {hasKey, ...saved} = now;
    try {
      const result = await app.call('saveProvider', {...saved, models: {...saved.models, [remoteId]: next}});
      if (result?.ok === false) throw Error(result.error || 'The model settings could not be saved.');
      providerData = result;
    } catch (error) {
      // Main refused it (for example while a check runs): draw the saved values again and say why.
      if (form.isConnected) { renderModelForm(); syncDialogBusy(); }
      providerMessage(error.message || String(error), true);
      return;
    }
    renderProviders();
    await applyProviders('Saved.');
  };
  // Saves run one after another, so a fast second change is not lost.
  let saving = Promise.resolve(), saves = 0;
  const queue = () => { saves++; saving = saving.then(store).catch(() => {}).finally(() => { saves--; }); return saving; };
  modelFormFlush = queue;
  form.addEventListener('change', queue);
  form.onsubmit = event => { event.preventDefault(); queue(); };
    holder.append(form);
}
function providerField(text, control, id) {
  const row = node('div', null, 'field');
  const label = node('label', text);
  control.id = id; label.htmlFor = id;
  row.append(label, control);
  return row;
}
function providerInput(type, value, max) {
  const el = document.createElement('input');
  el.type = type; el.value = value; el.maxLength = max; el.autocomplete = 'off'; el.spellcheck = false;
  return el;
}
function selectOf(pairs, value) {
  const select = document.createElement('select');
  for (const [v, text] of pairs) select.append(new Option(text, v));
  select.value = value;
  return select;
}
const headerChoices = [['auto', 'Automatic'], ['bearer', 'Authorization: Bearer'], ['api-key', 'api-key'], ['x-api-key', 'x-api-key']];
// New server wizard: 1 type tile, 2 address and key ("Test and continue" saves, sets the key, then asks for the model list), 3 choose models.
function renderServerWizard() {
  const holder = $('providerForm');
  holder.replaceChildren();
  if (!wizard) return;
  if (wizard.step === 1) {
    const group = node('div', null, 'kindTiles'); group.id = 'providerKind';
    group.setAttribute('role', 'radiogroup'); group.setAttribute('aria-label', 'Server type');
    const next = node('button', 'Next', 'primary'); next.type = 'button'; next.id = 'providerNext'; next.disabled = !wizard.preset;
    const tiles = Object.entries(providerPresets).map(([id, preset]) => {
      const tile = node('button', null, 'kindTile');
      tile.type = 'button'; tile.dataset.preset = id; tile.setAttribute('role', 'radio');
      tile.setAttribute('aria-checked', String(wizard.preset === id)); tile.tabIndex = (wizard.preset ?? 'openai') === id ? 0 : -1;
      tile.append(node('strong', preset.name), node('small', preset.help));
      tile.onclick = () => { wizard.preset = id; for (const t of tiles) { t.setAttribute('aria-checked', String(t === tile)); t.tabIndex = t === tile ? 0 : -1; } next.disabled = false; };
      tile.ondblclick = () => next.click();
      return tile;
    });
    group.append(...tiles);
    group.onkeydown = event => {
      const at = tiles.indexOf(document.activeElement), step = {ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1}[event.key];
      const to = at < 0 ? -1 : event.key === 'Home' ? 0 : event.key === 'End' ? tiles.length - 1 : step ? (at + step + tiles.length) % tiles.length : -1;
      if (to < 0) return;
      event.preventDefault(); tiles[to].focus(); tiles[to].click();
    };
    next.onclick = () => { if (wizard?.preset) { wizard.step = 2; openModelsDialog('wizard'); } };
    const row = node('div', null, 'providerActions'); row.append(next);
    holder.append(node('p', 'What kind of server is it?', 'providerNote'), group, row);
    return;
  }
  const preset = providerPresets[wizard.preset], free = preset.editable === true, chat = preset.formats.filter(f => chatFormats.includes(f));
  const saved0 = providerData.providers.find(p => p.id === wizard.id);
  const form = document.createElement('form');
  form.noValidate = true;
  const label = providerInput('text', saved0?.label ?? preset.name, 60), resource = providerInput('text', saved0?.resource ?? '', 100), url = providerInput('text', saved0?.baseURL ?? preset.url ?? '', 200);
  const auth = selectOf([['none', 'No key'], ['key', 'Key']], saved0?.auth ?? (free && isLoopback(url.value) ? 'none' : 'key'));
  const header = selectOf(headerChoices, saved0?.headerStyle ?? 'auto');
  const defaultFormat = selectOf(chat.map(f => [f, formatNames[f]]), chat.includes(saved0?.defaultFormat) ? saved0.defaultFormat : chat[0] ?? '');
  const remote = document.createElement('input'); remote.type = 'checkbox'; remote.checked = saved0?.remote === true;
  const remoteRow = node('label', null, 'check');
  remoteRow.append(remote, node('span', 'This server is on another computer. Text and screenshots will be sent to it. It must use https.'));
  // The key box is write-only: it is always empty, and cleared before any request is sent.
  const key = providerInput('password', '', 512);
  key.placeholder = saved0?.hasKey ? 'A key is saved. Type a new one to replace it.' : 'Paste the key';
  const resourceRow = providerField('Azure resource name', resource, 'providerResource'), urlRow = providerField('Server address', url, 'providerURL'), authRow = providerField('Key', auth, 'providerAuth');
  const keyRow = providerField('Key text', key, 'providerKey'), headerRow = providerField('Key header', header, 'providerHeader'), formatRow = providerField('Default API format', defaultFormat, 'providerFormat');
  const keyNote = node('p', (state.demo ? 'Demo only. Use any text as a key. ' : '') + 'The key is kept on this PC, encrypted by Windows, and is never shown again.', 'keyNote');
  const azureNote = node('p', 'Enter only the resource name, the first part of the address: contoso-ai in contoso-ai.openai.azure.com.', 'azureNote');
  const advanced = document.createElement('details'); advanced.append(node('summary', 'Advanced'), headerRow, formatRow);
  const sync = () => {
    keyRow.hidden = keyNote.hidden = free && auth.value !== 'key';
    remoteRow.hidden = !free || isLoopback(url.value.trim());
    headerRow.hidden = !free; formatRow.hidden = chat.length < 2;
    advanced.hidden = headerRow.hidden && formatRow.hidden;
  };
  url.oninput = sync; auth.onchange = sync;
  resourceRow.hidden = azureNote.hidden = !preset.azure; urlRow.hidden = authRow.hidden = !free;
  sync();
  const back = node('button', 'Back'); back.type = 'button'; back.id = 'providerBack'; back.hidden = Boolean(wizard.id);
  back.onclick = () => { wizard.step = 1; openModelsDialog('wizard'); };
  const save = node('button', chat.length ? 'Test and continue' : 'Test and finish', 'primary'); save.type = 'submit'; save.id = 'providerSave'; save.dataset.busyLock = '1';
  const byName = node('button', 'Add names instead'); byName.type = 'button'; byName.id = 'providerByName'; byName.hidden = true;
  byName.onclick = () => { const p = providerData.providers.find(x => x.id === wizard?.id); if (p) { openChecklist(p, false); openModelsDialog('choose'); } };
  const buttons = node('div', null, 'providerActions'); buttons.append(save, byName, back);
  form.append(node('p', preset.help, 'providerNote'), providerField('Name', label, 'providerLabel'), resourceRow, azureNote, urlRow, authRow, keyRow, keyNote, remoteRow, advanced, busyNote(), buttons);
  form.onsubmit = async event => {
    event.preventDefault();
    const w = wizard;
    if (!w || w.busy) return;
    const typed = keyRow.hidden ? '' : key.value.trim();
    key.value = '';
    const address = free ? url.value.trim() : preset.url ?? '';
    if (free && address && !isLoopback(address) && !remote.checked) { providerMessage('Tick the box to confirm that this server is on another computer.', true); return; }
    const current = providerData.providers.find(p => p.id === w.id);
    const {hasKey, ...saved} = current ?? {preset: w.preset, options: {}, models: {}};
    const name = label.value.trim() || hostOf(address) || preset.name;
    const payload = {...saved, id: current?.id ?? newProviderId(name), label: name, enabled: current?.enabled ?? true, auth: free ? auth.value : 'key', remote: free ? !isLoopback(address) && remote.checked : true, headerStyle: free ? header.value : 'auto'};
    if (free) payload.baseURL = address; else delete payload.baseURL;
    if (preset.azure) payload.resource = resource.value.trim(); else delete payload.resource;
    if (!preset.azure && chat.length) payload.modelMode = current?.modelMode ?? defaultMode(preset, address); else delete payload.modelMode;
    if (defaultFormat.value) payload.defaultFormat = defaultFormat.value; else delete payload.defaultFormat;
    // A speech-to-text server (Deepgram) has no model list: it starts with its usual model, so the test has a model to send to.
    if (!chat.length && preset.sttModel && !Object.keys(payload.models ?? {}).length) payload.models = {[preset.sttModel]: {added: true}};
    w.busy = true; save.disabled = true; byName.hidden = true;
    try {
      providerMessage('Saving…');
      if (!await call('saveProvider', payload, result => { providerData = result; })) return;
      if (wizard !== w) { void applyProviders('Saved.'); return; }
      w.id = payload.id; back.hidden = true; renderProviders();
      if (typed && payload.auth === 'key' && !await call('setProviderKey', {id: payload.id, key: typed}, result => { providerData = result; })) return;
      // Closed while the key was sent: the close refreshed the list before the key was saved, so refresh once more.
      if (wizard !== w) { void applyProviders('Saved.'); return; }
      if (!chat.length) {
        // Live only: test the key, then finish (no audio is sent). Speech-to-text only: the test sends half a second of silence.
        await testProvider(payload.id);
        const r = providerResults[payload.id];
        if (r?.error) { if (wizard === w) providerMessage(r.text, true); return; }
        w.applied = true;
        if (wizard === w) modelsDialog.close();
        await applyProviders('Saved. ' + (r?.text ?? ''));
        return;
      }
      providerMessage('Saved. Asking the server for its models…');
      let result;
      try { result = await app.call('listServerModels', {id: payload.id}); }
      catch (error) {
        if (wizard !== w) return;
        providerMessage((error.message || 'The server did not answer.') + ' Check the address and the key, then try again, or add the model names by hand.', true);
        byName.hidden = false;
        return;
      }
      if (wizard !== w) return;
      const provider = providerData.providers.find(p => p.id === payload.id);
      if (provider) { openChecklist(provider, true, result); openModelsDialog('choose'); }
    } finally { w.busy = false; if (save.isConnected) save.disabled = modelsBusy(); }
  };
  holder.append(form);
}
// Server settings: name, fixed type, address or resource, key (write-only), picker, Advanced, Test, Save, Remove (two steps).
function renderServerSettings() {
  const holder = $('providerForm');
  holder.replaceChildren();
  const current = providerData.providers.find(p => p.id === providerEdit);
  if (!current) { holder.append(node('p', 'This server is no longer saved.', 'providerNote')); return; }
  const preset = providerPresets[current.preset] ?? providerPresets.other, free = preset.editable === true, chat = preset.formats.filter(f => chatFormats.includes(f));
  const form = document.createElement('form');
  form.noValidate = true;
  const label = providerInput('text', current.label ?? '', 60), resource = providerInput('text', current.resource ?? '', 100), url = providerInput('text', current.baseURL ?? preset.url ?? '', 200);
  const auth = selectOf([['none', 'No key'], ['key', 'Key']], current.auth ?? 'none');
  const header = selectOf(headerChoices, current.headerStyle ?? 'auto');
  const mode = selectOf([['all', 'All from server'], ['chosen', 'Only the models I choose']], current.modelMode ?? defaultMode(preset, current.baseURL ?? ''));
  const defaultFormat = selectOf(chat.map(f => [f, formatNames[f]]), chat.includes(current.defaultFormat) ? current.defaultFormat : chat[0] ?? '');
  const check = (value, text) => { const box = document.createElement('input'); box.type = 'checkbox'; box.checked = value; const row = node('label', null, 'check'); row.append(box, node('span', text)); return [box, row]; };
  const [remote, remoteRow] = check(current.remote === true, 'This server is on another computer. Text and screenshots will be sent to it. It must use https.');
  const [enabled, enabledRow] = check(current.enabled !== false, 'Use this server');
  // Picker only (preferences.json): the server stays configured and its models stay usable.
  const [shown, shownRow] = check(!(state.picker?.hidden || []).includes(current.id), "Show this server's models in the chat model picker");
  shown.id = 'providerShow'; shownRow.hidden = !chat.length;
  shown.onchange = async () => {
    const next = new Set(state.picker?.hidden || []);
    if (shown.checked) next.delete(current.id); else next.add(current.id);
    if (!await call('setPicker', {hidden: [...next]})) shown.checked = !shown.checked;
  };
  const resourceRow = providerField('Azure resource name', resource, 'providerResource'), urlRow = providerField('Server address', url, 'providerURL'), authRow = providerField('Key', auth, 'providerAuth');
  const headerRow = providerField('Key header', header, 'providerHeader'), modeRow = providerField('Model list', mode, 'providerMode'), formatRow = providerField('Default API format', defaultFormat, 'providerFormat');
  resourceRow.hidden = !preset.azure; urlRow.hidden = authRow.hidden = headerRow.hidden = !free;
  modeRow.hidden = !!preset.azure || !chat.length; formatRow.hidden = chat.length < 2;
  const syncRemote = () => { remoteRow.hidden = !free || isLoopback(url.value.trim()); };
  url.oninput = syncRemote; syncRemote();
  const advanced = document.createElement('details'); advanced.append(node('summary', 'Advanced'), modeRow, formatRow, headerRow, remoteRow, enabledRow);
  const fields = [node('p', 'Type: ' + presetName(current.preset) + ' (fixed)', 'providerNote'), providerField('Name', label, 'providerLabel'), resourceRow, urlRow, authRow];
  if (current.auth === 'key') {
    // The key box is write-only: it is always empty, and cleared as soon as the key is sent.
    const key = providerInput('password', '', 512);
    const set = node('button', null); set.type = 'button'; set.id = 'providerKeySet'; set.dataset.busyLock = '1';
    const clear = node('button', 'Clear key'); clear.type = 'button'; clear.id = 'providerKeyClear';
    const note = node('p', null, 'keyNote'), change = node('p', 'Changing the address, resource, key type or header deletes the saved key.', 'providerNote');
    // Set key and Clear key redraw only this part, so other edits, Advanced and the Test result stay.
    const drawKey = () => {
      const saved = providerData.providers.find(p => p.id === current.id)?.hasKey === true;
      key.placeholder = saved ? 'A key is saved. Type a new one to replace it.' : 'Paste the key';
      set.textContent = saved ? 'Replace key' : 'Set key'; clear.dataset.busyLock = saved ? '1' : '0';
      note.textContent = (saved ? 'A key is saved.' : 'No key saved yet.') + ' It is kept on this PC, encrypted by Windows, and never shown again.';
      change.hidden = !saved;
      syncDialogBusy();
    };
    const keyDone = async text => { drawKey(); renderProviders(); key.focus(); await applyProviders(text); };
    set.onclick = async () => {
      const value = key.value.trim();
      key.value = '';
      if (!value) { providerMessage('Paste a key first.', true); return; }
      if (await call('setProviderKey', {id: current.id, key: value}, result => { providerData = result; })) await keyDone('Key saved.');
    };
    clear.onclick = async () => {
      if (await call('clearProviderKey', {id: current.id}, result => { providerData = result; })) await keyDone('Key removed.');
    };
    // Enter in the key box sets the key; it does not save the form.
    key.onkeydown = event => { if (event.key === 'Enter') { event.preventDefault(); set.click(); } };
    const keyRow = node('div', null, 'keyRow');
    keyRow.append(providerField('Key text', key, 'providerKey'), set, clear);
    fields.push(keyRow, note, change);
    drawKey();
  }
  const test = node('button', providerTesting.has(current.id) ? 'Testing…' : 'Test connection', 'providerTest'); test.type = 'button'; test.disabled = providerTesting.has(current.id);
  const result = node('p', '', 'providerResult'); result.setAttribute('role', 'status');
  test.onclick = async () => {
    test.disabled = true; test.textContent = 'Testing…'; result.textContent = 'Testing…'; result.classList.remove('error');
    await testProvider(current.id);
    const r = providerResults[current.id];
    result.textContent = r?.text ?? ''; result.classList.toggle('error', r?.error === true);
    test.textContent = 'Test connection'; test.disabled = false;
  };
  const testRow = node('div', null, 'providerActions'); testRow.append(test);
  const save = node('button', 'Save', 'primary'); save.type = 'submit'; save.id = 'providerSave'; save.dataset.busyLock = '1';
  const remove = node('button', 'Remove server', 'providerRemove'); remove.type = 'button'; remove.dataset.busyLock = '1';
  const sure = node('button', 'Confirm remove', 'providerRemoveConfirm'); sure.type = 'button'; sure.dataset.busyLock = '1';
  const keep = node('button', 'Keep'); keep.type = 'button';
  const confirmShown = () => { const on = providerConfirm === current.id; remove.hidden = on; sure.hidden = keep.hidden = !on; };
  remove.onclick = () => { providerConfirm = current.id; confirmShown(); keep.focus(); };
  keep.onclick = () => { providerConfirm = null; confirmShown(); remove.focus(); };
  sure.onclick = async () => {
    if (await call('removeProvider', {id: current.id}, r => { providerData = r; })) {
      delete providerResults[current.id];
      modelsDialog.close(); renderProviders();
      await applyProviders('Server removed.');
    } else { providerConfirm = null; confirmShown(); }
  };
  confirmShown();
  const buttons = node('div', null, 'providerActions'); buttons.append(save, remove, sure, keep);
  form.append(...fields, shownRow, advanced, testRow, result, busyNote(), buttons);
  form.onsubmit = async event => {
    event.preventDefault();
    const address = free ? url.value.trim() : preset.url ?? '';
    if (free && address && !isLoopback(address) && !remote.checked) { providerMessage('Tick the box to confirm that this server is on another computer.', true); advanced.open = true; return; }
    const {hasKey, ...saved} = providerData.providers.find(p => p.id === current.id) ?? current;
    const name = label.value.trim() || hostOf(address) || preset.name;
    const payload = {...saved, label: name, enabled: enabled.checked, auth: free ? auth.value : 'key', remote: free ? !isLoopback(address) && remote.checked : true, headerStyle: free ? header.value : 'auto'};
    if (free) payload.baseURL = address; else delete payload.baseURL;
    if (preset.azure) payload.resource = resource.value.trim(); else delete payload.resource;
    if (!modeRow.hidden) payload.modelMode = mode.value; else delete payload.modelMode;
    if (defaultFormat.value) payload.defaultFormat = defaultFormat.value; else delete payload.defaultFormat;
    if (await call('saveProvider', payload, r => { providerData = r; })) {
      renderProviders();
      // A server that now needs a key stays open, so the key can be pasted.
      if (payload.auth === 'key' && !providerData.providers.find(p => p.id === payload.id)?.hasKey) { renderServerSettings(); syncDialogBusy(); $('providerKey')?.focus(); await applyProviders('Saved. Now paste the key.'); }
      else { modelsDialog.close(); await applyProviders('Saved.'); }
    }
  };
  holder.append(form);
}
$('addProvider').onclick = () => { wizard = {step: 1, preset: null, id: null}; openModelsDialog('wizard', $('addModels')); };
// Speech-to-text (#25, Phase 2): On-device Whisper or a speech-to-text model of a model server (main sends the choices as providerData.sttModels).
// A saved choice that is no longer offered (server off, key removed) stays selected as "Unavailable model": main never switches it to Whisper by itself.
// Only server models that are on (Use this model) are listed. A saved one that is off is never shown: the empty choice is selected, #sttStatus and a chip on this page say why,
// and the microphone refuses it (no switch to Whisper).
function sttMessage(text, error = false) {
  $('sttStatus').textContent = text;
  $('sttStatus').classList.toggle('error', error);
}
const sttOffText = id => ((providerData.sttModels ?? []).find(m => m.id === id)?.label ?? id) + ' is off. Switch it on under Models & servers, or choose another speech-to-text model.';
function renderSttSelect() {
  const select = $('sttSelect'), turbo = turboModel(), ready = turbo?.state === 'installed';
  // Phase 3: Whisper large-v3-turbo is listed once it is downloaded and verified (a saved choice stays listed, and base is used until it is back).
  const items = [['whisper', 'Whisper base · on this PC'], ...(ready || state.sttProvider === TURBO_STT ? [[TURBO_STT, ready ? 'Whisper large-v3-turbo · on this PC' : 'Whisper large-v3-turbo · not downloaded (base is used)']] : []),
    ...(providerData.sttModels ?? []).filter(m => modelOn(m.id)).map(m => [m.id, m.label])];
  const off = !localStt(state.sttProvider) && !modelOn(state.sttProvider), offText = off ? sttOffText(state.sttProvider) : '';
  if (off) items.unshift(['', 'Choose a speech-to-text model']);
  else if (!items.some(([id]) => id === state.sttProvider)) items.push([state.sttProvider, 'Unavailable model']);
  // The warning is drawn again on every render; another message (after a change) is left alone.
  if (offText) sttMessage(offText, true); else if ($('sttStatus').dataset.off) sttMessage('');
  $('sttStatus').dataset.off = offText ? '1' : '';
  $('sttLocalHint').hidden = ready || !localModels;
  const signature = JSON.stringify(items);
  if (select.dataset.sig !== signature) {
    // A server model id is serverId/model (the server id has no "/").
    select.replaceChildren(...items.map(([id, name]) => sttOption(id, name, id.slice(id.indexOf('/') + 1))));
    select.dataset.sig = signature;
  }
  select.value = off ? '' : state.sttProvider;
  select.disabled = state.voice !== 'off';
}
$('sttSelect').onchange = async event => {
  const id = event.target.value;
  if (!await call('setSttProvider', {id})) { renderSttSelect(); return; }
  state.sttProvider = id;
  renderSttSelect(); renderRoles();
  sttMessage(localStt(id) ? 'Using Whisper on this computer.' : 'Microphone audio will be sent to the server of this model.');
};
// Phase 3 On this PC (Models & servers): Whisper base (built in), the one opt-in download (Whisper large-v3-turbo) and the Windows voices.
// Main owns the download, the size and SHA-256 checks and the file (`localModels` request and `local-models` events); the page only shows the state.
const TURBO_STT = 'whisper:large-v3-turbo', localStt = id => id === 'whisper' || id === TURBO_STT;
let localModels = null, localSignature = '', localDeleteAsk = false;
const turboModel = () => localModels?.models.find(m => m.id === TURBO_STT);
const megabytes = bytes => formatNumber(Math.round((bytes || 0) / 1e6)) + ' MB';
function acceptLocalModels(next) {
  const before = turboModel()?.state;
  localModels = next;
  const after = turboModel()?.state;
  if (before === 'downloading' && after !== before) setText('localModelStatus', after === 'installed' ? 'Downloaded and checked. Choose it under Use models for → Speech-to-text.' : after === 'error' ? turboModel().message || 'The download failed.' : 'Download cancelled. Nothing was kept.');
  renderLocalModels(); renderSttSelect(); renderRoles();
  // The Live Whisper name follows the turbo state.
  if (activePanel === 'settings') renderLive();
}
async function loadLocalModels() {
  try { acceptLocalModels(await app.call('localModels')); }
  catch (error) { setText('localModelStatus', error.message || String(error)); }
}
async function localAction(name, done) {
  localDeleteAsk = false;
  if (await call(name, {}, acceptLocalModels) && done) setText('localModelStatus', done);
  renderLocalModels();
}
function renderLocalModels() {
  const list = $('localModelList'), signature = JSON.stringify([localModels, state.voice, localDeleteAsk]);
  if (!localModels || signature === localSignature) return;
  localSignature = signature;
  const focusKey = list.contains(document.activeElement) ? document.activeElement.dataset.key : null, restoreScroll = keepScroll(list);
  const action = (text, name, key, cls) => { const b = node('button', text, cls); b.type = 'button'; b.dataset.key = key; b.onclick = name; return b; };
  const rows = localModels.models.map(m => {
    const row = node('div', null, 'modelRow'), name = node('span', m.label, 'modelName');
    row.dataset.local = m.id;
    const info = m.builtIn ? 'Built in · ' + megabytes(m.size) + ' · fast' : {
      installed: 'Downloaded · ' + megabytes(m.size) + ' · more accurate, but much slower',
      downloading: 'Downloading from Hugging Face… ' + megabytes(m.received) + ' of ' + megabytes(m.size),
      checking: 'Checking the file…', missing: 'Optional download · ' + megabytes(m.size) + ' from Hugging Face · more accurate, but much slower',
      error: (m.message || 'The download failed.') + ' You can try again.'}[m.state] ?? '';
    name.append(node('small', info, m.state === 'error' ? 'modelWarn' : null));
    row.append(name, kindPill('stt'));
    if (m.builtIn) row.append(node('span', 'Installed', 'checkPill ok'));
    else if (m.state === 'downloading') {
      const bar = document.createElement('progress');
      bar.className = 'localBar'; bar.max = m.size; bar.value = m.received || 0; bar.setAttribute('aria-label', 'Download progress');
      row.append(bar, action('Cancel', () => void localAction('cancelModelDownload'), 'local:cancel'));
    } else if (m.state === 'installed' && localDeleteAsk) {
      row.append(action('Confirm delete', () => void localAction('deleteModel', 'Deleted. Whisper base is used.'), 'local:sure'),
        action('Keep', () => { localDeleteAsk = false; renderLocalModels(); $('localModelList').querySelector('[data-key="local:delete"]')?.focus(); }, 'local:keep'));
    } else if (m.state === 'installed') {
      const remove = action('Delete', () => { localDeleteAsk = true; renderLocalModels(); $('localModelList').querySelector('[data-key="local:keep"]')?.focus(); }, 'local:delete');
      remove.disabled = state.voice !== 'off'; remove.title = remove.disabled ? 'Stop the microphone first.' : 'Delete the downloaded file';
      row.append(node('span', 'Installed', 'checkPill ok'), remove);
    } else if (m.state !== 'checking') row.append(action('Download ' + megabytes(m.size), () => void localAction('downloadModel', 'Downloading…'), 'local:download', 'primary'));
    return row;
  });
  const voices = node('div', null, 'modelRow'), voicesName = node('span', 'Windows voices', 'modelName');
  voicesName.append(node('small', 'Used to read hands-free replies aloud. Nothing is sent online.'));
  voices.append(voicesName, node('span', 'Read aloud', 'kindPill tts'));
  list.replaceChildren(...rows, voices);
  if (focusKey) list.querySelector('[data-key="' + CSS.escape(focusKey) + '"]')?.focus({preventScroll: true});
  restoreScroll();
}
function renderSessions() {
  const mcpBusy = state.mcp?.busy ?? [];
  const signature = JSON.stringify([state.sessions, state.sessionId, mcpBusy]);
  if (signature === sessionSignature) return;
  sessionSignature = signature;
  const list = $('sessionList');
  list.replaceChildren();
  if (!state.sessions.length) list.append(node('p', 'No saved chats yet.'));
  const lock = sessionLock();
  for (const {id, label, created} of state.sessions) {
    const current = id === state.sessionId;
    const button = node('button');
    button.dataset.sessionId = id;
    button.setAttribute('aria-pressed', String(current));
    button.disabled = !current && Boolean(lock);
    const title = node('span',label || 'Untitled chat');
    title.dir='auto';
    const date = created == null ? null : new Date(created);
    const when = date && Number.isFinite(date.getTime()) ? date.toLocaleDateString('en-US',{month:'short',day:'numeric',year:'numeric'}) : '';
    const subtitle = [current ? 'Current chat' : 'Saved chat', when].filter(Boolean).join(' · ');
    const sub = node('small',subtitle);
    sub.dir='ltr';
    title.append(sub);
    button.append(icon('chatIcon'), title);
    // An MCP job runs in this chat (main: state.mcp.busy). After the title, so the search still reads the first span.
    if (mcpBusy.includes(id)) {
      const dot = node('span', null, 'mcpBusy');
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', 'MCP job running');
      dot.title = 'MCP job running';
      button.append(dot);
    }
    if (current) button.append(icon('check'));
    button.onclick = async () => {
      if (current || (!sessionLock() && await call('switchSession',{id}) && activePanel === 'sessions')) {
        panel.close();
        composer.focus();
      }
    };
    list.append(button);
  }
  filterSessions();
}
// Search only visible chat titles, never send a query or inspect chat files.
function filterSessions() {
  const query = $('sessionQuery').value.trim().toLowerCase();
  let matches = 0;
  for (const button of $('sessionList').querySelectorAll('button')) {
    const title = button.querySelector('span')?.firstChild?.textContent || '';
    button.hidden = !title.toLowerCase().includes(query);
    if (!button.hidden) matches++;
  }
  show('sessionEmpty',Boolean(query) && !matches && state.sessions.length > 0);
}
$('sessionQuery').oninput = filterSessions;
$('sessionQuery').onkeydown = event => {
  if (event.isComposing) return;
  if (event.key === 'Escape') {
    // Native search inputs swallow Escape to clear; this app closes the
    // active panel on the first Escape, without stopping background work.
    event.preventDefault();
    event.stopPropagation();
    panel.close();
    return;
  }
  const results = $('sessionList').querySelectorAll('button:not([hidden])');
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    Array.from(results).find(button => !button.disabled)?.focus();
  } else if (event.key === 'Enter' && !event.repeat && results.length === 1 && event.target.value.trim()) {
    event.preventDefault();
    results[0].click();
  }
};
$('sessionList').onkeydown = event => {
  if (event.isComposing || !['ArrowDown','ArrowUp'].includes(event.key)) return;
  const enabled = Array.from($('sessionList').querySelectorAll('button:not([hidden]):not(:disabled)'));
  const index = enabled.indexOf(event.target);
  if (index < 0) return;
  event.preventDefault();
  if (index === 0 && event.key === 'ArrowUp') $('sessionQuery').focus();
  else enabled[index + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
};
function renderTiming(timing) {
  const status = {working:'In progress',completed:'Turn ended',stopped:'Stopped',error:'Error',steered:'Steered'};
  const usable = Number.isFinite(timing?.elapsedMs) && timing.elapsedMs >= 0 &&
    timing.elapsedMs <= 86400000 && Object.hasOwn(status,timing.status);
  show('runTiming',usable);
  const milestones = $('timingMilestones');
  milestones.replaceChildren();
  if (!usable) return;
  setText('timingStatus',(state.demo ? 'Demo · ' : '') + status[timing.status]);
  $('timingStatus').dataset.tone = timing.status === 'stopped' || timing.status === 'error' ? 'warning' : 'neutral';
  const fields = [
    ['Elapsed','elapsedMs'], ['Request started','requestMs'], ['First reply text','firstTextMs'],
    ['First desktop input sent','firstDesktopMs'], ['First post-action view','firstViewMs'], ['Speech decode','voiceDecodeMs'],
    ['Speech end → text submitted','speechToSubmitMs'], ['Speech end → first input sent','speechToDesktopMs'],
    ['Speech end → post-action view','speechToViewMs'], ['Speech end → turn end','speechToEndMs']
  ];
  for (const [title,key] of fields) {
    const ms = timing[key];
    // Speech-relative times include the time before submission, so they can exceed elapsedMs.
    const limit = key === 'voiceDecodeMs' || key.startsWith('speechTo') ? 86400000 : timing.elapsedMs;
    if (!Number.isFinite(ms) || ms < 0 || ms > limit) continue;
    const time = ms < 1000 ? (ms && ms < 1 ? '<1' : Math.round(ms)) + ' ms' : (ms/1000).toFixed(1) + ' s';
    const value = node('div');
    value.append(node('dt',title),node('dd',time));
    milestones.append(value);
  }
}
function renderUsage() {
  renderTiming(state.timing);
  const {message, session, hour, legacy} = state.usageStats || {};
  const scopes = [
    [message,['messageInput','messageOutput','messageRead','messageWrite','messageRequests'],'messagePartial'],
    [session,['inputTokens','outputTokens','cachedTokens','writtenTokens','sessionRequests'],'sessionPartial'],
    [hour,['hourInput','hourOutput','hourRead','hourWrite','hourRequests'],'hourPartial'],
  ];
  for (const [values, ids, partial] of scopes) {
    ['input','output','cacheRead','cacheWrite','requests'].forEach((key,index) => {
      const value = values?.[key];
      $(ids[index]).textContent = key === 'cacheWrite' && !Number.isFinite(value) ? 'Not reported' : formatNumber(value);
    });
    show(partial, Boolean(values?.partial));
  }
  // Avoid deriving a hit rate from incomplete accounting or subtracting
  // cache reads from the provider's inclusive input count.
  const coverage = session?.reported;
  const comparable = !session?.incomplete && (coverage ?
    coverage.input === session.requests && coverage.cacheRead === session.requests && session.requests > 0 : !session?.partial);
  const measurable = comparable && session?.input > 0 && Number.isSafeInteger(session.input) &&
    Number.isSafeInteger(session.cacheRead) && session.cacheRead >= 0 && session.cacheRead <= session.input;
  show('cacheView',measurable);
  if (measurable) {
    const rate = session.cacheRead / session.input;
    const ratio = rate > 0 && rate < 0.001 ? '<0.1%' : rate < 1 && rate > 0.999 ? '>99.9%' :
      rate.toLocaleString('en-US',{style:'percent',maximumFractionDigits:1});
    setText('cacheRate',ratio);
    $('cacheBar').value = rate * 100;
    setText('cacheCounts',formatNumber(session.cacheRead) + ' of ' + formatNumber(session.input) + ' input tokens read from cache.');
  }
  show('legacyUsage', Boolean(legacy));
}
async function refreshUsage() {
  if (!panel.open || activePanel !== 'activity') return;
  const current = state;
  try {
    const snapshot = await app.call('state');
    // Don't paint an older snapshot over a streamed update or a switched chat.
    if (state === current && snapshot?.sessionId === current.sessionId && panel.open && activePanel === 'activity') {
      state.usageStats = snapshot.usageStats;
      state.timing = snapshot.timing;
      renderUsage();
    }
  } catch { /* Keep the last measured counters if a refresh is unavailable. */ }
}
function renderPanel() {
  if (activePanel === 'settings') {
    $('accountTitle').textContent = state.demo ? 'Simulated session' : 'ChatGPT';
    $('accountStatus').textContent = state.demo ? 'No account connected' : state.authBusy ? 'Signing in…' :
      state.connected ? 'Connected' : 'Not signed in';
    show('demoRisk', state.demo);
    renderTrace();
    renderMcp();
    renderProviders();
    renderSttSelect();
    renderRoles();
    renderLocalModels();
    renderVoiceLanguages();
    if (state.demo) setText('voiceNote','Demo only. No microphone is accessed and no audio is sent.');
    else if (state.sttProvider && !localStt(state.sttProvider)) setText('voiceNote','A speech-to-text model on a server transcribes your microphone audio. Audio is sent to that server. Glidebridge sends the transcript as your message.');
    else setText('voiceNote','Bundled Whisper transcribes on this computer. Glidebridge sends only the text you submit, not microphone audio. Live voice, if you turn it on, is separate and sends audio online.');
  } else if (activePanel === 'models') renderModels();
  else if (activePanel === 'skills') renderSkills();
  else if (activePanel === 'sessions') renderSessions();
  else if (activePanel === 'activity') {
    renderUsage();
    const list = $('workers');
    list.replaceChildren();
    if (!state.workers.length) list.append(node('p', 'No worker tasks yet.'));
    for (const {id, model, status} of state.workers) {
      const row = node('div', null, 'row');
      const text = node('span', model + ' · ' + id);
      text.title = id;
      row.append(text, node('strong', status));
      list.append(row);
    }
  }
}
function placeStop() {
  if (modelsDialog.open) $('modelsDialogClose').before($('stop'));
  else if (previewDialog.open) $('closePreview').before($('stop'));
  else if (panel.open) $('close').before($('stop'));
  else $('send').before($('stop'));
}
const prefTabs = () => [...$('settingsNav').querySelectorAll('[role=tab]')];
function rememberedSection() {
  try { const id = localStorage.getItem(prefKey); if (id && $('tab-' + id)) return id; } catch { /* Storage may be unavailable; the in-memory choice is used. */ }
  return $('tab-' + prefSection) ? prefSection : 'general';
}
function showSection(id, focus) {
  if (!$('tab-' + id)) id = 'general';
  prefSection = id;
  try { localStorage.setItem(prefKey, id); } catch { /* In-memory fallback only. */ }
  for (const tab of prefTabs()) {
    const on = tab.dataset.section === id;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    show('sec-' + tab.dataset.section, on);
  }
  $('settingsPages').scrollTop = 0;
  if (id === 'voice') void loadVoiceLanguages();
  // Use models for needs the speech-to-text choices (providerData.sttModels).
  if (id === 'models' || id === 'roles') { void loadProviders(); void loadLocalModels(); }
  if (focus === 'panel') $('sec-' + id).focus({preventScroll:true});
  else if (focus === 'tab') $('tab-' + id).focus();
}
function openPanel(name, section) {
  if (!state || panel.open || previewDialog.open) return;
  activePanel = name;
  panel.classList.toggle('drawer',name === 'sessions');
  panel.dataset.view = name;
  for (const key in titles) show(key+'Panel', name === key);
  $('panelTitle').textContent = titles[name];
  show('panelNotice', false);
  $('fps').value = state.fps;
  $('threshold').value = state.threshold;
  setText('fpsStatus', ''); setText('contextStatus', '');
  if (name === 'models') { modelQuery = ''; $('modelSearch').value = ''; modelLimits.clear(); modelSignature = ''; }
  renderPanel();
  panel.showModal();
  placeStop();
  $('panelBody').scrollTop = 0;
  clearInterval(usageTimer);
  clearInterval(traceTimer);
  if (name === 'settings') {
    show('traceClearConfirm',false);
    mcpKeyAsk = false; mcpSignature = ''; setText('mcpSaveStatus', ''); setText('mcpKeyStatus', '');
    renderTrace();
    void refreshTrace(true);
    traceTimer = setInterval(() => { renderTrace(); void refreshTrace(); },1000);
    if (section === 'voiceSetup' || state.voice === 'off') void loadVoiceLanguages();
    const jump = prefTabs().find(tab => tab.dataset.jump === section);
    showSection(jump ? jump.dataset.section : rememberedSection(), jump ? 'panel' : '');
  } else if (name === 'models') {
    $('modelSearch').focus({preventScroll:true});
    $('models').querySelector('button[aria-pressed=true]')?.scrollIntoView({block:'nearest'});
  } else if (name === 'activity') {
    void refreshUsage();
    usageTimer = setInterval(refreshUsage, 15000);
  } else if (name === 'sessions') {
    show('renameForm',false);
    $('sessionQuery').value = '';
    filterSessions();
    $('sessionQuery').focus({preventScroll:true});
  }
}
for (const tab of prefTabs()) tab.onclick = () => showSection(tab.dataset.section, 'tab');
$('settingsNav').onkeydown = event => {
  const tabs = prefTabs(), at = tabs.indexOf(document.activeElement), step = {ArrowDown:1, ArrowRight:1, ArrowUp:-1, ArrowLeft:-1}[event.key];
  if (at < 0 || event.altKey || event.ctrlKey || event.metaKey) return;
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : step ? (at + step + tabs.length) % tabs.length : -1;
  if (next < 0) return;
  event.preventDefault();
  showSection(tabs[next].dataset.section, 'tab');
};
// Use models for ↔ Voice: the speech servers stay on the Voice page (Phase 2 merges them into Models & servers).
$('sttServersLink').onclick = () => showSection('models', 'tab');
$('voiceRolesLink').onclick = () => showSection('roles', 'tab');
panel.onclose = () => {
  if (!panel.open) {
    if (modelsDialog.open) modelsDialog.close();
    // Closing Preferences stops a running Check (main also stops it at its deadline, on Stop and on quit).
    if (checking.size) void app.call('stopCheck').catch(() => {});
    activePanel = null;
    clearInterval(usageTimer);
    clearInterval(traceTimer);
  }
  placeStop();
};
for (const dialog of [panel, modelsDialog, previewDialog]) dialog.onclick = event => {
  if (event.target !== dialog) return;
  const rect = dialog.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close();
};
$('close').onclick = () => panel.close();
$('closePreview').onclick = () => previewDialog.close();
previewDialog.onclose = () => {
  if (!previewDialog.open) {
    previewSequence++;
    $('preview').replaceChildren();
  }
  placeStop();
};
$('preferences').onclick = $('account').onclick = () => openPanel('settings');
$('activity').onclick = () => openPanel('activity');
$('model').onclick = () => openPanel('models');
$('thinking').onclick = () => {
  if (thinkingDragged) { thinkingDragged = false; return; }
  if ($('thinkingPop').hidden) openThinking(); else closeThinking();
};
// Drag on the dial: up or right = more thinking, down or left = less; one step per 18 px. Saved when the button is released.
$('thinking').onpointerdown = event => {
  if ($('thinking').disabled || event.button !== 0) return;
  thinkingDrag = {x:event.clientX, y:event.clientY, done:0};
  thinkingDragged = false;
  $('thinking').setPointerCapture(event.pointerId);
};
$('thinking').onpointermove = event => {
  if (!thinkingDrag) return;
  const move = (event.clientX - thinkingDrag.x) - (event.clientY - thinkingDrag.y), steps = Math.trunc(move / 18);
  if (Math.abs(move) > 4) thinkingDragged = true;
  while (steps !== thinkingDrag.done) {
    const step = steps > thinkingDrag.done ? 1 : -1, next = stepThinking(step);
    thinkingDrag.done += step;
    if (next) draftThinking(next, 60000);
  }
};
$('thinking').onpointerup = $('thinking').onpointercancel = () => {
  if (!thinkingDrag) return;
  thinkingDrag = null;
  if (thinkingDragged) void commitThinking();
};
$('thinking').onwheel = event => {
  if ($('thinking').disabled) return;
  event.preventDefault();
  const next = stepThinking(event.deltaY < 0 ? 1 : -1);
  if (next) draftThinking(next, 350);
};
$('thinking').onkeydown = event => {
  const step = {ArrowUp:1, ArrowRight:1, ArrowDown:-1, ArrowLeft:-1}[event.key];
  if (!step) return;
  event.preventDefault();
  const next = stepThinking(step);
  if (next) draftThinking(next, 350);
};
$('thinkingRange').oninput = () => { const now = thinkingNow(); if (now) draftThinking(now.info.levels[Number($('thinkingRange').value)], 60000); };
$('thinkingRange').onchange = () => void commitThinking();
$('thinkingAuto').onclick = () => draftThinking('auto');
$('thinkingOne').onclick = () => { const now = thinkingNow(); if (now) draftThinking(now.info.levels[0]); };
// Escape or Enter closes only the slider (Escape does not stop work here); a click outside closes it too.
$('thinkingPop').onkeydown = event => {
  if (event.key !== 'Escape' && !(event.key === 'Enter' && event.target === $('thinkingRange'))) return;
  event.preventDefault();
  event.stopPropagation();
  closeThinking();
  $('thinking').focus();
};
document.addEventListener('pointerdown', event => { if (!$('thinkingPop').hidden && !event.target.closest?.('#thinkingWrap')) closeThinking(); });
$('sessions').onclick = () => openPanel('sessions');
$('newSession').onclick = $('quickNewSession').onclick = async () => {
  if (sessionLock() || !(await call('newSession'))) return;
  if (activePanel === 'sessions' && panel.open) panel.close();
  composer.focus();
};
$('clearSession').onclick = async () => {
  if (sessionLock()) return;
  let cleared = false;
  const id = state.sessionId;
  if (!(await call('clearSession', undefined, result => { cleared = result?.cleared === true || result === true; })) || !cleared) return;
  drafts.delete(id);
  draftVoiceSources.delete(id);
  if (id === state.sessionId) {
    composer.value = '';
    dictatedFragments = [];
    follow = true;
    controls();
  }
  if (activePanel === 'sessions' && panel.open) panel.close();
  composer.focus();
};
$('voicePill').onclick = () => openPanel('settings','voiceSetup');
$('microphone').onclick = async () => {
  if (!state || handsfreeActive() || dictationActive()) return;
  const mode = state.voice === 'off' ? 'dictate' : 'off';
  voiceModeRequested = mode;
  if (await call('microphone',{mode}) && mode === 'dictate') {
    composer.focus();
    composer.setSelectionRange(composer.value.length,composer.value.length);
  }
};
// Add: the whole recording becomes text (the `dictation` event appends it); the composer gets the focus back, the caret at the end.
$('recordAdd').onclick = async () => {
  if ($('recordAdd').disabled) return;
  await call('dictationAdd');
  composer.focus();
  composer.setSelectionRange(composer.value.length,composer.value.length);
};
function cancelRecording() { return call('dictationCancel'); }
$('recordCancel').onclick = cancelRecording;
async function startHandsfree() {
  if (!state || $('handsfreeEntry').disabled) return;
  voiceModeRequested = 'handsfree';
  if (await call('microphone',{mode:'handsfree',screenshotAcknowledged:true})) {
    handsfreeDisclosed = true;
    if (activePanel === 'handsfree' && panel.open) panel.close();
  }
}
$('handsfreeEntry').onclick = () => {
  if (handsfreeActive()) return call('stopHandsfree');
  if (handsfreeDisclosed) return startHandsfree();
  openPanel('handsfree');
};
$('confirmHandsfree').onclick = startHandsfree;
async function startLive() {
  if (!state || $('liveEntry').disabled) return;
  voiceModeRequested = 'live';
  if (await call('microphone',{mode:'live',acknowledged:true})) {
    liveDisclosed = true;
    if (activePanel === 'live' && panel.open) panel.close();
  } else voiceModeRequested = undefined;
}
$('liveEntry').onclick = () => {
  if (liveActive()) return call('stopHandsfree');
  if (liveDisclosed) return startLive();
  const limit = state.livePrefs?.limitMin ?? 10;
  setText('liveProviderName',liveProvider() ? liveProvider().label + (liveProvider().host ? ' (' + liveProvider().host + ')' : '') : 'the provider');
  setText('liveLimitText',limit + ' minutes');
  setText('liveStopHint',$('handsfreeStopHint').textContent);
  openPanel('live');
};
$('confirmLive').onclick = startLive;
$('cancelLive').onclick = () => panel.close();
// Live choices in Preferences → Voice. Changes are only allowed while the microphone is off (the engine checks too).
const LIVE_ECHO_HELP = $('liveEchoHelp').textContent;
function renderLive() {
  const options = state.liveOptions || [], chosen = liveProvider();
  const signature = JSON.stringify([options.map(o => [o.id,o.label,o.model,o.voice,o.transcribe,o.host,o.models,o.voices,o.format,o.modelOff,o.modelMissing,o.transcribeChosen,o.transcribeModels,o.transcribeOffModels]),state.livePrefs,state.voice,pending.has('setLive'),liveOther,liveWhisper()]);
  if (signature === liveSignature) return;
  liveSignature = signature;
  // One "Live voice model" list over all Live servers: "model · server (full-duplex|turn-based)". The value is serverId + "\n" + model. There is no Other…:
  // main lists only added Live models that are on (Use this model; Gemini's preset default counts as added). A saved model that is off (`modelOff`)
  // or not added (`modelMissing`, typed earlier) is not shown: the empty choice is selected, the text below and a chip on Use models for say why, and Live refuses to start with it.
  const select = $('liveModelSelect'), duplex = format => format === 'gpt-live' ? 'full-duplex' : 'turn-based';
  const items = options.flatMap(option => option.models.map(m => [option.id + '\n' + m.name, m.name + ' · ' + option.label + ' (' + duplex(m.format) + ')']));
  const modelOff = Boolean(chosen?.modelOff), modelMissing = Boolean(chosen?.modelMissing), unusable = modelOff || modelMissing;
  const current = chosen ? chosen.id + '\n' + chosen.model : '', empty = !items.some(([value]) => value === current);
  const placeholder = !items.length ? (options.length ? 'No Live voice model is on. Switch one on under Models & servers.' : 'No Live voice model yet. Add a Live model (or a Google Gemini key) under Models & servers.') : 'Choose a Live voice model';
  select.replaceChildren(...(empty ? [new Option(placeholder,'')] : []),...items.map(([value, text]) => new Option(text,value)));
  select.value = empty ? '' : current;
  // gpt-live listens while it talks, so the engine always uses Headset for it; the saved choice stays for the other formats.
  const fullDuplex = chosen?.format === 'gpt-live';
  $('liveEcho').value = fullDuplex || state.livePrefs?.echo === 'headset' ? 'headset' : 'speakers';
  setText('liveEchoHelp',fullDuplex ? 'gpt-live listens while it talks, so the microphone stays open. Use headphones.' : LIVE_ECHO_HELP);
  $('liveLimit').value = String(state.livePrefs?.limitMin ?? 10);
  // A Live model that is off or not added hides the rows that belong to it (voice, transcription, the gpt-live task hint).
  show('liveChoices',Boolean(chosen) && !unusable);
  if (chosen && modelOff) setText('liveModel','Live voice model ' + chosen.model + ' is off, so Live cannot start. Switch it on under Models & servers, or choose another Live voice model.');
  else if (chosen && modelMissing) setText('liveModel','Live voice model ' + chosen.model + ' is not added, so Live cannot start. Add it under Models & servers, or choose another Live voice model.');
  else if (chosen) {
    liveChoice('voice',chosen.voices,chosen.voice);
    const realtime = chosen.format === 'realtime';
    // Transcription (realtime only; main decides `transcribe`): Whisper on this PC first (named as in Speech-to-text), then the speech-to-text models of the same server that are on
    // ("model · server"; one not supported yet is disabled). No Other…, off models are never listed. Whisper used without being chosen (none on, or the saved model is off,
    // removed, not speech-to-text or not supported) is selected, and the hint says why.
    const whisper = chosen.transcribe === LIVE_WHISPER, hint = realtime && whisper && chosen.transcribeChosen !== LIVE_WHISPER ? transcribeHint(chosen) : '';
    show('liveTranscribeRow',realtime);
    if (realtime) {
      $('liveTranscribe').replaceChildren(new Option(liveWhisper() + ' · on this PC',LIVE_WHISPER),...(chosen.transcribeModels || []).map(name => sttOption(name,name + ' · ' + chosen.label,name)));
      $('liveTranscribe').value = chosen.transcribe || LIVE_WHISPER;
    }
    setText('liveTranscribeHint',hint);
    show('liveTranscribeHint',Boolean(hint));
    const transcription = 'Transcription: ' + (whisper ? liveWhisper() + ' on this PC' : chosen.transcribe);
    // gpt-live has no tools of its own: it hands tasks to the chat model selected on the main page (engine delegateLive).
    show('liveDelegateHelp',chosen.format === 'gpt-live');
    setText('liveModel','Model: ' + chosen.model + ' · Voice: ' + chosen.voice + (realtime ? ' · ' + transcription : '') + (chosen.host ? ' · Audio goes to ' + chosen.host + '.' : '.'));
  }
  show('liveModel',Boolean(chosen));
  const off = state.voice === 'off' && !liveActive() && !pending.has('setLive');
  for (const id of ['liveModelSelect','liveVoice','liveVoiceOther','liveTranscribe','liveEcho','liveLimit']) $(id).disabled = !off;
  if (fullDuplex) $('liveEcho').disabled = true;
  setText('liveStatus',off ? '' : 'Turn the microphone off to change Live settings.');
}
// The Whisper model Live uses (engine startLive): large-v3-turbo when it is the Speech-to-text choice and installed, else base.
const liveWhisper = () => 'Whisper ' + (state.sttProvider === TURBO_STT && turboModel()?.state === 'installed' ? 'large-v3-turbo' : 'base');
// Why Whisper on this PC writes the words although it was not chosen: off speech-to-text models of the server, none that can be used, or a saved one that is gone or not supported.
function transcribeHint(o) {
  const off = o.transcribeOffModels || [], either = names => names.length < 3 ? names.join(' or ') : names.slice(0,-1).join(', ') + ' or ' + names.at(-1);
  if (off.length) return 'Switch on ' + either(off) + ' under Models & servers to use the server.';
  if (!(o.transcribeModels || []).some(name => !sttUnsupported.test(name))) return 'Add a speech-to-text model (for example gpt-4o-transcribe) under Models & servers to use the server.';
  return 'Transcription model ' + o.transcribeChosen + (sttUnsupported.test(o.transcribeChosen ?? '') ? ' is not supported yet' : ' is not available') + ', so ' + liveWhisper() + ' on this PC is used. Choose a server model above to use the server.';
}
// The voice list: the known names, then "Other…" with a text box. A saved name that is not in the list shows under Other.
function liveChoice(kind, names, current) {
  const select = $(LIVE_IDS[kind][0]), text = $(LIVE_IDS[kind][1]);
  const other = liveOther[kind] || !names.includes(current);
  select.replaceChildren(...names.map(name => new Option(name,name)),new Option('Other…','\u0000other'));
  select.value = other ? '\u0000other' : current;
  text.value = other ? current : '';
  show(text.id,other);
}
async function saveLive(change) {
  if (!(await call('setLive',change))) { liveSignature = ''; renderLive(); }
}
function liveSelect(kind) {
  const value = $(LIVE_IDS[kind][0]).value;
  if (value === '\u0000other') { liveOther[kind] = true; liveSignature = ''; renderLive(); $(LIVE_IDS[kind][1]).focus(); return; }
  liveOther[kind] = false;
  return saveLive({[kind]: value});
}
function liveText(kind) {
  const value = $(LIVE_IDS[kind][1]).value.trim();
  if (!value) return;
  liveOther[kind] = false;
  return saveLive({[kind]: value});
}
// The combined list sets the server and its model in one setLive call; the empty choice clears the server.
$('liveModelSelect').onchange = () => {
  const value = $('liveModelSelect').value;
  if (!value) return saveLive({provider: null});
  const at = value.indexOf('\n');
  return saveLive({provider: value.slice(0, at), model: value.slice(at + 1)});
};
$('liveVoice').onchange = () => liveSelect('voice');
$('liveVoiceOther').onchange = () => liveText('voice');
$('liveTranscribe').onchange = () => saveLive({transcribe: $('liveTranscribe').value});
$('liveEcho').onchange = () => saveLive({echo:$('liveEcho').value});
$('liveLimit').onchange = () => saveLive({limitMin:Number($('liveLimit').value)});
// Preferences → Use models for: status chips and the Chat list (the same `model` request as the model button; only chat models are in state.models).
// Every list here shows only models that are on (Use this model); a chip warns about a saved choice that is off.
// Speech-to-text (#sttSelect), spoken replies and the Live controls on this page keep their own code above.
let rolesSignature = '';
function renderRoles() {
  const chatReady = state.connected && state.models.length > 0, stt = state.sttProvider || 'whisper', server = (providerData.sttModels ?? []).find(m => m.id === stt), live = liveProvider();
  const onModels = state.models.filter(m => modelOn(m.id));
  const chips = [!chatReady ? ['⚠ Chat: not ready', 'warn'] : onModels.length ? ['✓ Chat: ready', 'ok'] : ['⚠ Chat: no chat model is on', 'warn'],
    stt === 'whisper' ? ['✓ Speech-to-text: on this PC (base)', 'ok'] : stt === TURBO_STT ? (turboModel()?.state === 'installed' ? ['✓ Speech-to-text: on this PC (turbo)', 'ok'] : ['⚠ Speech-to-text: turbo not downloaded, base is used', 'warn']) : !server ? ['⚠ Speech-to-text: model not available', 'warn'] : modelOn(stt) ? ['✓ Speech-to-text: ' + server.label, 'ok'] : ['⚠ Speech-to-text: ' + server.label + ' is off', 'warn'],
    !live ? ['Live: not set up', ''] : live.modelOff ? ['⚠ Live: model ' + live.model + ' is off', 'warn'] : live.modelMissing ? ['⚠ Live: model ' + live.model + ' is not added', 'warn'] : ['✓ Live: ready', 'ok']];
  const items = onModels.map(m => [m.id, (m.label || m.id) + ' · ' + (m.providerLabel || (modelServer(m) === 'chatgpt' ? 'ChatGPT' : m.provider || 'ChatGPT'))]);
  const signature = JSON.stringify([chips, items, state.model]);
  if (signature !== rolesSignature) {
    rolesSignature = signature;
    $('roleChips').replaceChildren(...chips.map(([text, tone]) => node('span', text, 'providerPill ' + tone)));
    $('roleChat').replaceChildren(...(items.length ? items : [['', !state.connected ? 'Sign in or add a server first' : state.models.length ? 'No chat model is on' : 'No chat model']]).map(([id, text]) => new Option(text, id)));
  }
  $('roleChat').value = items.some(([id]) => id === state.model) ? state.model : items[0]?.[0] ?? '';
  lockRoleChat();
}
// Locked while a model change or a refresh runs. controls() calls it again when each request ends: the state push of `model` arrives before the reply,
// so renderRoles alone would leave the list locked until the next push.
function lockRoleChat() {
  $('roleChat').disabled = !(state.connected && state.models.some(m => modelOn(m.id))) || pending.has('model') || pending.has('refresh') || state.authBusy;
}
$('roleChat').onchange = async () => {
  const id = $('roleChat').value;
  if (id && id !== state.model && !(await call('model', {id}))) $('roleChat').value = state.model;
};
$('cancelHandsfree').onclick = () => panel.close();
$('stopHotkey').onchange = async () => {
  await call('setStopHotkey',{accelerator:$('stopHotkey').value},result => {
    if (typeof result?.registered === 'boolean') state.stopHotkey = result;
  });
};
$('renameSession').onclick = () => {
  if (sessionLock()) return;
  const current = state.sessions.find(chat => chat.id === state.sessionId);
  $('sessionTitle').value = current?.label || '';
  show('renameForm',true);
  $('sessionTitle').focus();
  $('sessionTitle').select();
};
$('cancelRename').onclick = () => { show('renameForm',false); $('renameSession').focus(); };
// Main copies the ID of the open chat (the sandbox blocks the renderer clipboard), for sharing when debugging.
$('copySessionId').onclick = async () => {
  if (sessionLock()) return;
  if (await call('copyChatId',{id:state.sessionId})) {
    $('copySessionId').textContent = 'Chat ID copied';
    setTimeout(() => { $('copySessionId').textContent = 'Copy chat ID'; }, 1600);
  }
};
$('renameForm').onsubmit = async event => {
  event.preventDefault();
  const label = $('sessionTitle').value.trim();
  if (!label || sessionLock()) return;
  if (await call('renameSession',{id:state.sessionId,label})) {
    show('renameForm',false);
    $('renameSession').focus();
  }
};
$('voiceLanguage').onchange = async () => {
  const culture = $('voiceLanguage').value;
  if (state.voice !== 'off' || !(await call('setVoiceLanguage',{culture}))) {
    $('voiceLanguage').value = state.voiceLanguage || 'auto';
    return;
  }
  rejectedSpeech = 0;
  renderVoice();
};
$('spokenReplies').onchange = async () => {
  const on = $('spokenReplies').checked;
  if (!(await call('setSpokenReplies',{on}))) $('spokenReplies').checked = state?.spokenReplies === true;
};
$('streamSteps').onchange = async () => {
  const on = $('streamSteps').checked;
  if (!(await call('setStreamSteps',{on}))) $('streamSteps').checked = state?.streamSteps === true;
};
$('screenGlow').onchange = async () => {
  const on = $('screenGlow').checked;
  if (!(await call('setScreenGlow',{on}))) $('screenGlow').checked = state?.screenGlow !== false;
};
$('allowCapture').onchange = async () => {
  const on = $('allowCapture').checked;
  if (!(await call('setAllowCapture',{on}))) $('allowCapture').checked = state?.allowCapture === true;
};
$('traceOn').onchange = async () => {
  const on = $('traceOn').checked;
  if (!(await call('traceSet',{on},setTraceStatus))) $('traceOn').checked = state?.trace?.on === true;
  renderTrace();
};
$('traceOpen').onclick = () => call('traceOpen',undefined,setTraceStatus);
$('traceClear').onclick = () => {
  show('traceClearConfirm',true);
  $('traceCancelClear').focus();
};
$('traceCancelClear').onclick = () => {
  show('traceClearConfirm',false);
  $('traceClear').focus();
};
$('traceConfirmDelete').onclick = async () => {
  if (await call('traceClear',{confirmed:true},setTraceStatus)) {
    show('traceClearConfirm',false);
    if (!state.trace?.hasFile && activePanel === 'settings') $('traceOn').focus();
  }
};
$('openLog').onclick = () => call('openLog');
$('attachFiles').onclick = () => call('attachFiles');
$('skills').onclick = () => {
  openPanel('skills');
  if (activePanel === 'skills') call('listSkills');
};
$('chooseSkillsFolder').onclick = () => call('chooseSkillsFolder');
$('resetSkillsFolder').onclick = () => call('resetSkillsFolder');
$('dismiss').onclick = () => notice('');
$('compact').onclick = () => call('compact', {on: !state.compact});
for (const action of ['signIn','cancelSignIn','refresh'])
  $(action).onclick = () => call(action);
function stopWork() { return call(handsfreeActive() || liveActive() ? 'stopHandsfree' : 'stop'); }
$('stop').onclick = stopWork;
$('disconnect').onclick = async () => {
  if (await call('disconnect') && activePanel === 'settings') panel.close();
};
// Screen capture rate and Compact context at apply on change, like every other preference (there is no Save button).
// `settings` takes both values: the one not changed is sent as saved.
async function saveSettings(status, change) {
  setText(status, '');
  const saved = await call('settings', {fps: state.fps, threshold: state.threshold, ...change});
  if (saved && activePanel === 'settings') setText(status, 'Saved.');
  return saved;
}
// MCP server (Preferences → MCP server). Main owns mcp.json and the key; the page shows state.mcp and never gets the key.
// Every control applies on change, like the other pages.
async function saveMcp(change) {
  setText('mcpSaveStatus', '');
  const saved = await call('setMcp', change, result => { if (result && typeof result.enabled === 'boolean') state.mcp = result; });
  if (saved && activePanel === 'settings') setText('mcpSaveStatus', 'Saved.');
  mcpSignature = ''; renderMcp();
  return saved;
}
$('mcpOn').onchange = () => saveMcp({enabled: $('mcpOn').checked});
$('mcpHost').onchange = () => saveMcp({host: $('mcpHost').value});
$('mcpMaxJobs').onchange = () => saveMcp({maxJobs: Number($('mcpMaxJobs').value)});
$('mcpModel').onchange = () => saveMcp({defaultModel: $('mcpModel').value || null});
// On change or Enter, not on every key. A wrong number is not saved; the saved value stays.
function saveMcpPort() {
  const port = Number($('mcpPort').value);
  if (port === state.mcp?.port) { setText('mcpSaveStatus', ''); return; }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) { setText('mcpSaveStatus', 'The port must be a whole number from 1024 to 65535. It was not saved.'); return; }
  void saveMcp({port});
}
$('mcpPort').onchange = saveMcpPort;
$('mcpPort').onkeydown = event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); saveMcpPort(); } };
async function newMcpKey() {
  mcpKeyAsk = false;
  setText('mcpKeyStatus', '');
  if (await call('newMcpKey', {}, () => { if (state.mcp) state.mcp.hasKey = true; })) setText('mcpKeyStatus', 'New key made. Copy it to your apps.');
  mcpSignature = ''; renderMcp();
  $('mcpNewKey').focus();
}
// A second key replaces the first one, so ask first (in the page, not in a dialog).
$('mcpNewKey').onclick = () => {
  if (!state.mcp?.hasKey) { void newMcpKey(); return; }
  mcpKeyAsk = true; mcpSignature = ''; renderMcp(); $('mcpKeyCancel').focus();
};
$('mcpKeyCancel').onclick = () => { mcpKeyAsk = false; mcpSignature = ''; renderMcp(); $('mcpNewKey').focus(); };
$('mcpKeyConfirmNew').onclick = () => void newMcpKey();
async function copyMcp(what) {
  setText('mcpKeyStatus', '');
  if (await call('copyMcp', what === 'key' ? {what} : {what, client: $('mcpClient').value}))
    setText('mcpKeyStatus', what === 'key' ? 'Key copied.' : 'App setup copied. It contains the key.');
}
$('mcpCopyKey').onclick = () => copyMcp('key');
$('mcpCopyConfig').onclick = () => copyMcp('config');
$('fps').onchange = async () => {
  if (!await saveSettings('fpsStatus', {fps: Number($('fps').value)})) $('fps').value = state.fps;
};
// On change (Tab, Enter or a click elsewhere), not on every key. A wrong number is not saved; the saved value stays.
function saveThreshold() {
  const threshold = Number($('threshold').value);
  if (threshold === state.threshold) { setText('contextStatus', ''); return; }
  if (!Number.isInteger(threshold) || threshold < 4000 || threshold > 500000) { setText('contextStatus', 'Compact context at must be a whole number from 4,000 to 500,000.'); return; }
  void saveSettings('contextStatus', {threshold});
}
$('threshold').onchange = saveThreshold;
// Enter in the number box: the form is never sent; the value is saved as on change (call() skips a second `settings` while one runs).
$('settingsForm').onsubmit = event => { event.preventDefault(); saveThreshold(); };

const starters = {
  plan:'Help me make a step-by-step plan for ',
  worker:'Delegate a second opinion to a worker. Compare your answers and explain the tradeoffs for ',
  files:'List the files in this chat’s working folder and explain how they are organized. Do not change anything.'
};
for (const button of document.querySelectorAll('[data-starter]')) {
  button.onclick = () => {
    const key = button.dataset.starter;
    composer.value += (composer.value ? '\n' : '') +
      (state.demo && key === 'worker' ? 'Delegate a task to a worker and show me the result.' : starters[key]);
    composer.focus();
    controls();
  };
}
async function send() {
  if ($('send').disabled) return;
  const draft = composer.value;
  follow = true;
  composer.focus();
  const dictated = dictatedFragments.some(fragment => draft.includes(fragment));
  if (await call('send',{text:draft.trim(),...(dictated ? {dictated:true} : {})})) {
    if (composer.value === draft) {
      composer.value = '';
      dictatedFragments = [];
    }
    controls();
    scrollAfterLayout();
  }
}
$('send').onclick = send;
composer.oninput = controls;
composer.onkeydown = event => {
  if (event.key === 'Enter' && !event.isComposing && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    event.preventDefault();
    if (!event.repeat) send();
  }
};
document.addEventListener('keydown', event => {
  if (devices.open) {
    if (!event.isComposing && hotkeyMatch(event)) {
      event.preventDefault();
      if (!event.repeat) void devices.stop();
    }
    return;
  }
  if (event.ctrlKey && !event.altKey && !event.metaKey && !event.isComposing && !panel.open && !previewDialog.open) {
    if (!event.shiftKey && event.key.toLowerCase() === 'k' && !$('sessions').hidden) {
      event.preventDefault();
      openPanel('sessions');
      return;
    }
    if (!event.shiftKey && event.key.toLowerCase() === 'l') {
      event.preventDefault();
      composer.focus();
      return;
    }
    if (event.shiftKey && event.key.toLowerCase() === 'o' && !$('quickNewSession').hidden) {
      event.preventDefault();
      if (!event.repeat) $('quickNewSession').click();
      return;
    }
  }
  if (askKey && !$('askCard').hidden && askKeydown(event)) return;
  const escape = event.key === 'Escape' && !event.isComposing && !panel.open && !previewDialog.open;
  // Esc cancels a recording first (a second Esc stops work).
  if (escape && dictationActive()) {
    event.preventDefault();
    if (!event.repeat) void cancelRecording();
    return;
  }
  const shortcut = hotkeyMatch(event);
  if ((escape || shortcut) && canStop()) {
    event.preventDefault();
    if (!event.repeat) stopWork();
  }
});
chat.onscroll = () => {
  if (frame && follow) return;
  follow = chat.scrollHeight - chat.clientHeight - chat.scrollTop < 40;
  show('latest', !follow && !!state?.messages.length);
};
$('latest').onclick = () => { follow = true; scrollAfterLayout(); };
new ResizeObserver(scrollAfterLayout).observe(chat);
async function init() {
  try {
    const unsubscribe = app.listen(onEvent);
    window.addEventListener('unload', unsubscribe, {once:true});
    const initial = await app.call('state');
    if (!state) render(initial);
    if (state.connected) composer.focus();
    else $('signIn').focus();
  } catch (error) {
    notice('Glidebridge could not start. ' + (app ? error.message : 'Open the Windows app instead of this file.'), true);
  }
}
init();
