'use strict';

// No network access or arbitrary HTML. The isolated preload owns all app operations.
const $ = id => document.getElementById(id);
const app = window.bridge;
const composer = $('composer');
const chat = $('conversation');
const panel = $('panel');
const previewDialog = $('previewDialog');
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
let lastTraceDeadline = null;
let traceRefreshAt = 0;
const traceOps = ['traceStart','traceStop','traceClear','traceOpen'];
const drafts = new Map();
const draftVoiceSources = new Map();
let dictatedFragments = [];
const sessionOps = ['newSession','switchSession','clearSession','renameSession'];
const defaultHotkey = 'Ctrl+Alt+Backspace';
let voiceModeRequested;
let handsfreeDisclosed = false;
let liveDisclosed = false;
let liveSignature = '';
const liveOther = {model: false, voice: false};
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
function guide(text, error = false) {
  $('panelNotice').textContent = text;
  $('panelNotice').classList.toggle('error', error);
  show('panelNotice', !!text && panel.open);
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
function canStop() { return state && (active() || state.desktop || state.voice !== 'off' || handsfreeActive() || liveActive()); }
function sessionLock() {
  if (sessionOps.some(key => pending.has(key))) return 'Updating chats…';
  if (state.authBusy || pending.has('signIn') || pending.has('disconnect')) return 'Finish the account change first.';
  if (active() || state.steering || pending.has('send')) return 'Stop the current tasks before changing chats.';
  if (state.voice !== 'off') return 'Turn off the microphone before changing chats.';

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
  show('voicePill',listening || failed || expired || full);
  show('voiceMeter',isLiveAudio);
  $('voiceMeter').value = level;
  show('voiceMiniMeter',isLiveAudio);
  $('voiceMiniMeter').value=level;
  $('voicePill').classList.toggle('voiceHeard',heard || status === 'speech' || level > 0);
  $('voicePill').classList.toggle('voiceError',failed || full || expired || rejected || noSignal);
  $('voicePill').title = mode + ': ' + label + (voiceCulture ? ' · ' + speakingLanguage(voiceCulture) : '') +
    (repeated ? ' · Open microphone settings for speech help' : '');
  $('voicePill').setAttribute('aria-label', $('voicePill').title + ' · Open microphone settings');
  const dictating = (voice === 'dictate' || voice === 'starting') && !handsfreeActive();
  $('microphone').classList.toggle('listening',dictating);
  $('microphone').setAttribute('aria-pressed',String(dictating));
  $('microphone').title = dictating ? 'Stop dictation · ' + label : 'Dictate and review';
  $('microphone').setAttribute('aria-label', $('microphone').title);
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
  if (detail && typeof detail.active === 'boolean') state.trace = detail;
}
const traceEndLabels = {
  'user-stop':'Stopped by you', timeout:'Time limit reached', 'size-cap':'Size limit reached',
  'event-cap':'Event limit reached', 'app-error':'Stopped after an error',
  'session-switch':'Cleared when changing chats', 'app-quit':'Cleared when closing Glidebridge', cleared:'Trace deleted'
};
function renderTrace() {
  const trace = state?.trace;
  const isActive = Boolean(trace?.active);
  const hasFile = trace?.hasFile === true;
  const expiry = typeof trace?.expiresAt === 'number' ? trace.expiresAt : Date.parse(trace?.expiresAt || '');
  if (Number.isFinite(expiry)) lastTraceDeadline = expiry;
  if (!hasFile) lastTraceDeadline = null;
  const recordingMode = trace?.mode === 'detailed' ? 'Detailed text' : 'Metadata only';
  const detailed = $('traceMode').value === 'detailed';
  const pendingAction = traceOps.some(key => pending.has(key));
  setText('traceStatus',pendingAction ? 'Updating…' : trace?.capped ? 'Limit reached · File saved' :
    isActive ? 'Recording · ' + recordingMode : hasFile ? 'Off · File saved' : 'Off');
  $('traceStatus').classList.toggle('traceActive',isActive && trace?.accepting !== false);
  const endedAt = Number.isFinite(trace?.endedAt) ? new Date(trace.endedAt) : null;
  const endLabel = traceEndLabels[trace?.endReason];
  const endedText = endLabel && endedAt ? endLabel + ' · ' + endedAt.toLocaleString('en-US',{
    month:'short',day:'numeric',hour:'numeric',minute:'2-digit',second:'2-digit'
  }) : endLabel || '';
  setText('traceEnded',endedText);
  show('traceEnded',Boolean(endedText));
  const maxBytes = Number.isFinite(trace?.maxBytes) ? trace.maxBytes : 512 * 1024;
  const maxEvents = Number.isFinite(trace?.maxEvents) ? trace.maxEvents : 200;
  setText('traceLimits','Up to 10 minutes, ' + bytesLabel(maxBytes) + ' or ' + formatNumber(maxEvents) +
    ' events. The file is removed at expiry, on chat change, or when Glidebridge exits normally. After a crash, relaunch to clear it.');
  const secondsLeft = lastTraceDeadline == null ? null : Math.max(0, Math.ceil((lastTraceDeadline - Date.now()) / 1000));
  const minutes = secondsLeft == null ? '' : Math.floor(secondsLeft / 60) + ':' + String(secondsLeft % 60).padStart(2,'0');
  setText('traceExpiry',!hasFile || !minutes ? '' : secondsLeft <= 0 ? 'Trace window ended. Clear the file if it is still shown.' : 'Time until file is deleted: ' + minutes);
  show('traceExpiry',hasFile && Boolean(minutes));
  show('traceForm',!isActive && !hasFile);
  show('traceFileState',hasFile && !isActive);
  show('traceWarning',detailed);
  setText('traceModeHelp', detailed ? 'Records redacted text and tool arguments.' :
    'Records request metadata such as timing and usage, not chat or tool text.');
  $('traceMode').disabled = pendingAction;
  $('traceAcknowledge').disabled = pendingAction;
  $('traceStart').disabled = isActive || hasFile || pendingAction || (detailed && !$('traceAcknowledge').checked);
  show('traceStop',isActive);
  $('traceStop').disabled = !isActive || pendingAction;
  $('traceOpen').disabled = !hasFile || pendingAction;
  $('traceClear').disabled = !hasFile || isActive || pendingAction;
  $('traceConfirmDelete').disabled = !hasFile || isActive || pendingAction;
  if (!hasFile || isActive) show('traceClearConfirm',false);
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
  $('thinking').disabled = locked || !connected || pending.has('reasoning');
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
  $('microphone').disabled = voiceBusy || inHandsfree;
  $('handsfreeEntry').disabled = voiceBusy || blockedByTask || (!inHandsfree && (voice !== 'off' || !canHandsfree));
  $('handsfreeEntry').setAttribute('aria-pressed',String(inHandsfree));
  setText('handsfreeLabel',inHandsfree ? 'End hands-free' : 'Hands-free');
  const handsfreeTitle = inHandsfree ? 'Stop hands-free' : blockedByTask ? 'Finish the current task before starting hands-free' :
    voice !== 'off' ? 'Stop dictation first' : !canHandsfree ?
    'Hands-free requires an image-capable model' :
    'Enter hands-free · Your first voice message sends a screenshot that this chat can reuse';
  $('handsfreeEntry').title = handsfreeTitle;
  $('handsfreeEntry').setAttribute('aria-label',handsfreeTitle);
  $('confirmHandsfree').disabled = voiceBusy || blockedByTask || voice !== 'off' || !canHandsfree;
  const inLive = liveActive();
  // One usable Live provider and no choice yet: choose it once. The user can change it in Preferences → Voice.
  const onlyLive = state.liveOptions?.length === 1 && !liveProvider() ? state.liveOptions[0].id : '';
  if (onlyLive && state.voice === 'off' && !pending.has('setLive') && !liveAutoTried.has(onlyLive)) { liveAutoTried.add(onlyLive); void call('setLive',{provider:onlyLive}); }
  const liveBusy = voiceBusy || pending.has('setLive');
  const liveBlocked = !inLive && (active() || locked);
  const liveReason = inLive ? 'Stop Live' : liveBlocked ? 'Finish the current task before starting Live' :
    voice !== 'off' ? 'Turn off the microphone first' : !liveProvider() ?
    (state.liveOptions?.length ? 'Choose a Live provider in Preferences → Voice' : 'Live needs an OpenAI, Google Gemini or Azure key. Add one under Models.') :
    'Start Live voice · talk to ' + liveProvider().label + ' · your audio is sent online';
  $('liveEntry').disabled = liveBusy || (!inLive && (liveBlocked || voice !== 'off' || !liveProvider()));
  $('liveEntry').setAttribute('aria-pressed',String(inLive));
  setText('liveLabel',inLive ? 'End Live' : 'Live');
  $('liveEntry').title = liveReason;
  $('liveEntry').setAttribute('aria-label',liveReason);
  $('confirmLive').disabled = liveBusy || liveBlocked || voice !== 'off' || !liveProvider() || inLive;
  $('renameSession').disabled = Boolean(lock);
  $('saveSessionTitle').disabled = Boolean(lock);
  if (activePanel === 'settings') {
    renderVoiceLanguages();
    renderLive();
    renderTrace();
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
  $('save').disabled = pending.has('settings') || locked;
  show('account', connected);
  show('disconnect', connected && !demo);
  show('signIn', !connected && !authBusy);
  show('cancelSignIn', !connected && authBusy);
  show('stop', showStop);
  show('desktopLive', desktop);
  show('taskProgress',active() && !desktop && voice === 'off');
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
  setText('askHint', ask.multi === true ? 'Choose one or more, or type your answer' : 'Choose one, or type your answer');
  ask.options.forEach((option, index) => {
    const label = node('label', null, 'askOption');
    const input = node('input');
    input.type = ask.multi === true ? 'checkbox' : 'radio';
    input.name = 'askChoice';
    input.value = String(index);
    input.onchange = controls;
    const caption = node('span', option);
    caption.dir = 'auto';
    label.append(input, caption);
    $('askOptions').append(label);
  });
}
function askChoices() { return [...$('askOptions').querySelectorAll('input:checked')].map(input => Number(input.value)); }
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
  const noticeKey = JSON.stringify([state.notice,state.noticeKind,state.noticeDetails]);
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
function onEvent(event) {
  if (event.type === 'device-check') { devices.accept(event.detail); return; }
  if (event.type === 'voice' && state) {
    state.voiceDetail = event.detail;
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
  const list = $('skillList');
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
    if (button.dataset.skillId === oldFocus) button.focus();
  }
}
const levelLabels = {minimal:'Minimal', low:'Low', medium:'Medium', high:'High', xhigh:'Extra high', max:'Max'};
// Thinking level picker: hidden when the model has no levels; Auto sends nothing (the model's default).
function renderThinking() {
  const model = currentModel(), info = model?.reasoning, select = $('thinking');
  show('thinking', Boolean(state.connected && info?.levels?.length));
  if (!info?.levels?.length) return;
  const chosen = state.reasoning?.[model.id], value = info.levels.includes(chosen) ? chosen : 'auto';
  const signature = JSON.stringify([model.id, info, value]);
  if (select.dataset.signature === signature) return;
  select.dataset.signature = signature;
  select.replaceChildren(new Option('Auto (model default' + (info.default ? ': ' + info.default : '') + ')', 'auto'),
    ...info.levels.map(level => new Option(levelLabels[level] || level, level)));
  select.value = value;
}
// Model picker (E8): search, one group per server, Recent, a show/hide tick per server (picker only), about 50 rows per group, keyboard. Text only; nothing here uses HTML strings.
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
    groups.push({id, models, label: id === 'chatgpt' ? 'ChatGPT' : models[0]?.providerLabel || saved?.label || id,
      pill: id === 'chatgpt' ? chatgptState() : providerState(saved || {id, enabled: true}), warnings: models.filter(model => state.modelWarnings?.[model.id]).length});
  }
  return groups;
}
function modelButton(model) {
  const button = node('button', null, 'pickModel');
  const selected = state.model === model.id;
  button.type = 'button'; button.dataset.model = model.id;
  button.setAttribute('aria-pressed', String(selected));
  button.title = model.id;
  const title = node('span', model.label || model.id);
  const capabilities = [model.provider && model.provider !== 'chatgpt' && model.providerLabel, model.images ? 'Text + images' : 'Text only', model.stream ? 'Streaming' : 'No streaming',
    'Tools', model.reasoning?.levels?.length && 'Thinking', model.webSearchPotential === true && 'Web search', model.audioIn && 'Audio in', model.audioOut && 'Audio out', model.videoFile && 'Video files',
    model.liveAudio && 'Live audio', model.liveVideo && 'Live video',
    model.context && formatNumber(model.context) + ' tokens'];
  title.append(node('small', capabilities.filter(Boolean).join(' · ')));
  const warning = state.modelWarnings?.[model.id];
  if (warning && warningText[warning]) title.append(node('small', '! ' + warningText[warning], 'checkPill warn'));
  button.append(title);
  if (selected) button.append(icon('check'));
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
function pickerHead(group, hidden, onlyActive) {
  const head = node('div', null, 'pickHead');
  head.append(node('strong', group.label), node('span', group.pill[0], 'providerPill ' + group.pill[1]));
  if (group.warnings) head.append(node('span', '! ' + group.warnings + (group.warnings === 1 ? ' warning' : ' warnings'), 'providerPill warn'));
  {
    const manage = node('button', 'Manage', 'pickManage');
    manage.type = 'button'; manage.dataset.manage = group.id;
    manage.setAttribute('aria-label', 'Manage ' + group.label);
    manage.onclick = () => { serverSelected = group.id; panel.close(); openPanel('settings', 'settingsForm'); };
    head.append(manage);
  }
  head.append(pickerTick(group, hidden));
  if (onlyActive) head.append(node('small', 'Hidden server: only the active model is shown.'));
  return head;
}
function renderModels() {
  const hiddenIds = new Set(state.picker?.hidden || []), query = modelQuery.trim().toLowerCase();
  const signature = JSON.stringify([state.models, state.model, state.picker, state.providers, state.modelWarnings, providerData.providers.map(p => [p.id, p.label, p.enabled, p.hasKey]), query, [...modelLimits]]);
  if (signature === modelSignature) return;
  modelSignature = signature;
  const list = $('models'), focus = list.contains(document.activeElement) ? document.activeElement : null;
  const remember = focus ? [focus.dataset.model, focus.dataset.tick, focus.dataset.manage, focus.dataset.more] : null;
  list.replaceChildren();
  if (!state.models.length) list.append(node('p', 'No models available. Refresh to try again.'));
  const groups = pickerGroups();
  const shown = groups.filter(group => !hiddenIds.has(group.id)), hidden = groups.filter(group => hiddenIds.has(group.id));
  const terms = query.split(/\s+/).filter(Boolean), matches = model => terms.every(term => modelWords(model).includes(term));
  const sections = [];
  if (!terms.length) {
    const recent = (state.picker?.recent || []).map(id => state.models.find(model => model.id === id)).filter(model => model && (!hiddenIds.has(modelServer(model)) || model.id === state.model));
    if (recent.length) sections.push({id: 'recent', head: node('div', null, 'pickHead'), models: recent, plain: true});
    sections[0]?.head.append(node('strong', 'Recent'));
  }
  let budget = PICK_SEARCH_MAX, total = 0;
  for (const group of shown) {
    const found = terms.length ? group.models.filter(matches) : group.models;
    if (terms.length && !found.length) continue;
    const limit = terms.length ? Math.min(found.length, budget) : modelLimits.get(group.id) || PICK_PAGE;
    if (terms.length) budget -= limit;
    sections.push({id: group.id, group, models: found.slice(0, limit), more: found.length - Math.min(limit, found.length), hidden: false});
    total += found.length;
  }
  // The active model stays visible even when its server is hidden.
  const active = state.models.find(model => model.id === state.model);
  const activeGroup = active && hiddenIds.has(modelServer(active)) ? hidden.find(group => group.id === modelServer(active)) : null;
  if (activeGroup && (!terms.length || matches(active))) sections.push({id: activeGroup.id, group: activeGroup, models: [active], more: 0, hidden: true});
  for (const section of sections) {
    const box = node('div', null, 'pickGroup');
    box.dataset.group = section.id;
    box.append(section.group ? pickerHead(section.group, section.hidden, section.hidden) : section.head);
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
    const [model, tick, manage, more] = remember, target = (model && list.querySelector('[data-model="' + CSS.escape(model) + '"]')) || (tick && list.querySelector('[data-tick="' + CSS.escape(tick) + '"]')) ||
      (manage && list.querySelector('[data-manage="' + CSS.escape(manage) + '"]')) || (more && list.querySelector('[data-more="' + CSS.escape(more) + '"]'));
    target?.focus({preventScroll: true});
  }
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
const formatNames = {chat: 'Chat Completions', responses: 'Responses', anthropic: 'Anthropic Messages', realtime: 'OpenAI Realtime (Live)', 'gpt-live': 'Azure gpt-live (Live)', 'gemini-live': 'Google Gemini Live'};
const chatFormats = ['chat', 'responses', 'anthropic'];
const providerPresets = {
  openai: {name: 'OpenAI', url: 'https://api.openai.com/v1', formats: ['responses', 'chat', 'realtime'], help: 'Your messages and screenshots go to api.openai.com with your key.'},
  anthropic: {name: 'Anthropic', url: 'https://api.anthropic.com/v1', formats: ['anthropic'], help: 'Your messages and screenshots go to api.anthropic.com with your key.'},
  gemini: {name: 'Google Gemini (Live)', url: 'https://generativelanguage.googleapis.com/v1beta', formats: ['gemini-live'], help: 'Used only for Live voice. It does not appear in the model list.'},
  azure: {name: 'Azure (Microsoft Foundry)', azure: true, formats: ['chat', 'responses', 'anthropic', 'realtime', 'gpt-live'], help: 'Enter the resource name. Add each deployment by name.'},
  openrouter: {name: 'OpenRouter', url: 'https://openrouter.ai/api/v1', formats: ['chat'], help: 'Many models through one key. Your messages go to openrouter.ai.'},
  groq: {name: 'Groq', url: 'https://api.groq.com/openai/v1', formats: ['chat'], help: 'Fast hosted models. Your messages go to api.groq.com with your key.'},
  ollama: {name: 'Ollama', url: 'http://127.0.0.1:11434/v1', editable: true, formats: ['chat', 'anthropic', 'responses'], help: 'On this PC. No key is needed.'},
  lmstudio: {name: 'LM Studio', url: 'http://127.0.0.1:1234/v1', editable: true, formats: ['chat', 'responses'], help: 'On this PC. Start the LM Studio server first.'},
  llamacpp: {name: 'llama.cpp', url: 'http://127.0.0.1:8080/v1', editable: true, formats: ['chat', 'anthropic'], help: 'On this PC. Start llama-server first.'},
  vllm: {name: 'vLLM', url: 'http://127.0.0.1:8000/v1', editable: true, formats: ['chat', 'responses'], help: 'A vLLM server, on this PC or another one.'},
  litellm: {name: 'LiteLLM / company gateway', url: 'http://127.0.0.1:4000/v1', editable: true, formats: ['chat', 'responses', 'anthropic', 'realtime'], help: 'A gateway can forward to many vendors. Set the key header it expects.'},
  other: {name: 'Other', url: '', editable: true, formats: ['chat', 'responses', 'anthropic', 'realtime'], help: 'Any server with one of these API formats.'}
};
const presetName = id => providerPresets[id]?.name || id;
const providerHelpText = 'Use a model server on this PC (for example Ollama or LM Studio), a cloud API such as OpenAI, Anthropic, Azure or OpenRouter, or a Google Gemini key for Live voice only. Messages and screenshots go to the server you add.';
let providerData = {providers: []}, providerEdit = null, providerConfirm = null, providerSignature = '', serverSelected = null, modelEdit = null;
const providerResults = {}, providerTesting = new Set(), checking = new Set();
// Check (E6): the text of each result code, and of a runtime warning. Our own words only.
const checkText = {works: ['Works', 'ok'], 'no-tools': ['Works without tools only. Turn off tools for this model.', 'warn'], 'not-deployed': ['Not found on this server (not deployed?)', 'bad'], 'wrong-format': ['This model does not take this API format', 'bad'], auth: ['Key refused', 'bad'], 'rate-limit': ['Busy (rate limit). Try later.', 'warn'], error: ['Did not work', 'bad']};
const warningText = {'not-found': 'The last request failed: not found. Press Check.', rejected: 'The last request failed: rejected. Press Check.'};
function hostOf(url) { try { return new URL(url).host; } catch { return ''; } }
function isLoopback(url) { try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname); } catch { return true; } }
function providerMessage(text, error = false) {
  $('providerStatus').textContent = text;
  $('providerStatus').classList.toggle('error', error);
}
function providerState(provider) {
  const item = (state.providers || []).find(entry => entry.id === provider.id);
  if (!provider.enabled) return ['Off', ''];
  if (provider.preset === 'gemini') return provider.hasKey ? ['Live only', 'ok'] : ['Key needed', 'warn'];
  if (!item) return ['Not checked yet', ''];
  if (item.status === 'ok') return [(item.chosen ? 'Chosen · ' : 'Ready · ') + item.count + (item.count === 1 ? ' model' : ' models'), 'ok'];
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
  catch (error) { notice(error.message || String(error), true); return; }
  renderProviders();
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
    providerResults[id] = result.liveOnly ? {text: 'The key was accepted. No audio was sent.'} : {text: 'The server answered. ' + result.count + (result.count === 1 ? ' model' : ' models') + ' found.'};
  } catch (error) {
    providerResults[id] = {text: error.message || 'The test failed.', error: true};
  } finally {
    providerTesting.delete(id);
    renderProviders();
  }
}
function serverChoice() {
  const ids = providerData.providers.map(p => p.id);
  return serverSelected === 'chatgpt' || ids.includes(serverSelected) ? serverSelected : ids[0] ?? 'chatgpt';
}
function selectServer(id) {
  if (id === serverChoice()) return;
  serverSelected = id; providerConfirm = null; providerEdit = null; modelEdit = null; checklist = null; urlForm = null;
  renderProviderForm(); renderModelForm(); renderChecklist(); renderUrlForm(); renderProviders();
}
function chatgptState() {
  const item = (state.providers || []).find(entry => entry.id === 'chatgpt');
  if (!item) return ['Not checked yet', ''];
  if (item.status === 'ok') return ['Ready · ' + item.count + (item.count === 1 ? ' model' : ' models'), 'ok'];
  if (item.status === 'signed-out') return ['Signed out', 'warn'];
  return ['Not working', 'bad'];
}
function renderServerList(selected) {
  const list = $('serverList');
  list.replaceChildren();
  const entries = [{id: 'chatgpt', label: 'ChatGPT', pill: chatgptState()}, ...providerData.providers.map(p => ({id: p.id, label: p.label, pill: providerState(p)}))];
  for (const entry of entries) {
    const row = node('button', null, 'serverRow');
    row.type = 'button'; row.dataset.server = entry.id;
    row.setAttribute('role', 'option'); row.setAttribute('aria-selected', String(entry.id === selected));
    row.tabIndex = entry.id === selected ? 0 : -1;
    row.append(node('span', entry.label, 'serverName'), node('span', entry.pill[0], 'providerPill ' + entry.pill[1]));
    row.onclick = () => selectServer(entry.id);
    list.append(row);
  }
}
$('serverList').onkeydown = event => {
  const keys = {ArrowDown: 1, ArrowUp: -1, Home: -Infinity, End: Infinity};
  if (!(event.key in keys)) return;
  const rows = [...$('serverList').querySelectorAll('button')], at = rows.findIndex(row => row.getAttribute('aria-selected') === 'true');
  const next = rows[Math.max(0, Math.min(rows.length - 1, at + keys[event.key]))];
  event.preventDefault();
  if (next) { selectServer(next.dataset.server); $('serverList').querySelector('[aria-selected=true]')?.focus(); }
};
function renderServerCard(list, provider) {
  const card = node('div', null, 'providerCard');
  const [label, tone] = providerState(provider);
  const head = node('div', null, 'row');
  head.append(node('strong', provider.label), node('span', label, 'providerPill ' + tone));
  card.append(head, node('p', presetName(provider.preset) + ' · ' + hostOf(provider.baseURL) + (provider.remote ? ' · another computer' : '')));
  if (provider.preset === 'gemini') card.append(node('p', 'Used only for Live voice. It does not appear in the model list.'));
  card.append(node('p', provider.auth === 'key' ? (provider.hasKey ? 'A key is saved on this PC.' : 'No key saved yet.') : 'No key needed.'));
  const status = (state.providers || []).find(entry => entry.id === provider.id);
  if (status?.error) card.append(node('p', status.error, 'providerError'));
  const result = providerResults[provider.id];
  if (result) { const line = node('p', result.text, 'providerResult' + (result.error ? ' error' : '')); line.setAttribute('role', 'status'); card.append(line); }
  const actions = node('div', null, 'providerActions');
  const test = node('button', providerTesting.has(provider.id) ? 'Testing…' : 'Test', 'providerTest');
  test.type = 'button'; test.disabled = providerTesting.has(provider.id);
  test.onclick = () => testProvider(provider.id);
  const edit = node('button', providerEdit === provider.id ? 'Close' : 'Edit', 'providerEditButton');
  edit.type = 'button';
  edit.onclick = () => { providerConfirm = null; providerEdit = providerEdit === provider.id ? null : provider.id; renderProviderForm(); renderProviders(); };
  actions.append(test, edit);
  if (providerConfirm === provider.id) {
    const sure = node('button', 'Confirm remove', 'providerRemoveConfirm');
    sure.type = 'button';
    sure.onclick = async () => {
      providerConfirm = null;
      if (await call('removeProvider', {id: provider.id}, result => { providerData = result; })) {
        if (providerEdit === provider.id) providerEdit = null;
        modelEdit = null; delete providerResults[provider.id];
        renderProviderForm(); renderModelForm(); renderProviders();
        await applyProviders('Server removed.');
      } else renderProviders();
    };
    const keep = node('button', 'Keep');
    keep.type = 'button';
    keep.onclick = () => { providerConfirm = null; renderProviders(); };
    actions.append(sure, keep);
  } else {
    const remove = node('button', 'Remove', 'providerRemove');
    remove.type = 'button';
    remove.onclick = () => { providerConfirm = provider.id; renderProviders(); };
    actions.append(remove);
  }
  card.append(actions);
  list.append(card);
}
// The models of the selected server: what its last listing returned, plus any saved setting (a hidden model is not listed).
function serverModelRows(provider) {
  const listed = (state.models || []).filter(m => provider ? m.provider === provider.id : !m.provider || m.provider === 'chatgpt');
  const rows = listed.map(m => ({remoteId: m.remoteId ?? m.id, model: m}));
  if (provider) for (const remoteId of Object.keys(provider.models || {})) if (!rows.some(r => r.remoteId === remoteId)) rows.push({remoteId, model: null});
  return rows;
}
function renderServerModels(provider) {
  const holder = $('serverModels');
  $('serverDetail').append($('modelForm'));
  holder.replaceChildren();
  let formRow = null;
  for (const {remoteId, model} of serverModelRows(provider)) {
    const entry = provider?.models?.[remoteId] ?? {};
    const row = node('div', null, 'modelRow');
    const name = node('span', entry.label ?? model?.label ?? remoteId, 'modelName');
    const checkKey = provider ? provider.id + '/' + remoteId : '', result = state.modelChecks?.[checkKey], warning = state.modelWarnings?.[checkKey];
    const bits = [remoteId, model ? (model.images ? 'Text + images' : 'Text only') : null, model?.context && formatNumber(model.context) + ' tokens', model?.reasoning && 'Thinking', entry.hidden && 'Hidden'];
    name.append(node('small', bits.filter(Boolean).join(' · ')));
    if (result) { const [text, tone] = checkText[result.code] ?? checkText.error; name.append(node('small', text + (result.code === 'error' && result.status ? ' (HTTP ' + result.status + ')' : ''), 'checkPill ' + tone)); }
    if (warning && warningText[warning]) name.append(node('small', '! ' + warningText[warning], 'checkPill warn'));
    row.append(name);
    if (provider) {
      const edit = node('button', modelEdit === remoteId ? 'Close' : 'Edit', 'modelEditButton');
      edit.type = 'button';
      edit.onclick = () => { modelEdit = modelEdit === remoteId ? null : remoteId; renderModelForm(); renderProviders(); };
      row.append(edit);
    }
    holder.append(row);
    if (modelEdit === remoteId) formRow = row;
  }
  if (!holder.children.length) holder.append(node('p', provider ? (provider.modelMode === 'chosen' ? 'No models chosen yet. Press Get models to choose some, or Add by name.' : 'No models yet. Press Test or Refresh to list them.') : 'No ChatGPT models yet. Sign in in General.'));
  if (formRow) formRow.after($('modelForm'));
}
function renderProviders() {
  setText('providerHelp', state.demo ? 'Demo only. The server is simulated and nothing is sent anywhere. Use any text as a key.' : providerHelpText);
  const selected = serverChoice();
  const signature = JSON.stringify([providerData, state.providers, state.models, providerEdit, providerConfirm, providerResults, selected, modelEdit, checklistRev, [...checking], state.modelChecks, state.modelWarnings]);
  if (signature === providerSignature) return;
  providerSignature = signature;
  renderServerList(selected);
  const list = $('providerList');
  list.replaceChildren();
  if (providerData.error) list.append(node('p', providerData.error, 'providerError'));
  const provider = providerData.providers.find(p => p.id === selected);
  if (provider) renderServerCard(list, provider);
  else {
    const card = node('div', null, 'providerCard'), head = node('div', null, 'row'), [label, tone] = chatgptState();
    head.append(node('strong', 'ChatGPT'), node('span', label, 'providerPill ' + tone));
    card.append(head, node('p', 'You sign in with ChatGPT in General. Its models cannot be changed here.'));
    list.append(card);
  }
  renderServerModels(provider);
  renderServerTools(provider);
}
// Choose models (E5) and add a model by URL (E4). "Get models" asks the server for its list (nothing is saved); the choice is saved only with Save choice.
const chatLike = /embed|whisper|tts|transcri|rerank|moderation|dall-e|image|audio|realtime/i;
const isChatItem = item => item.chat === true || (item.chat == null && !chatLike.test(item.remoteId));
const modelNameRule = /^[\x21-\x7e]{1,200}$/;
const MAX_CHOSEN = 300;
let checklist = null, checklistRev = 0, urlForm = null;
function selectedProvider() { return providerData.providers.find(p => p.id === serverChoice()); }
function renderServerTools(provider) {
  const holder = $('serverTools');
  holder.replaceChildren();
  const preset = provider && providerPresets[provider.preset];
  if (!preset || !preset.formats.some(f => chatFormats.includes(f))) return;
  const busy = checklist?.busy === true;
  const get = node('button', busy ? 'Getting…' : 'Get models'); get.type = 'button'; get.id = 'getModels'; get.disabled = busy;
  get.onclick = () => getModels(provider.id);
  const add = node('button', 'Add by name'); add.type = 'button'; add.id = 'addByName';
  add.onclick = () => openChecklist(provider, false);
  const check = node('button', checking.has(provider.id) ? 'Checking…' : 'Check models'); check.type = 'button'; check.id = 'checkModels'; check.disabled = checking.has(provider.id);
  check.onclick = () => checkModels(provider);
  holder.append(get, add, check);
  if (checking.has(provider.id)) {
    const stopCheck = node('button', 'Stop check'); stopCheck.type = 'button'; stopCheck.id = 'stopCheck';
    stopCheck.onclick = () => { stopCheck.disabled = true; void app.call('stopCheck').catch(() => {}); };
    holder.append(stopCheck);
  }
  if (!preset.azure) {
    const mode = document.createElement('select'); mode.id = 'serverMode'; mode.setAttribute('aria-label', 'Model list');
    mode.append(new Option('All from server', 'all'), new Option('Only the ones I choose', 'chosen'));
    mode.value = provider.modelMode ?? 'all';
    mode.onchange = async () => {
      const {hasKey, ...saved} = provider;
      if (await call('saveProvider', {...saved, modelMode: mode.value}, result => { providerData = result; })) { renderProviders(); await applyProviders('Saved.'); }
      else mode.value = provider.modelMode ?? 'all';
    };
    holder.append(mode);
  } else holder.append(node('small', 'Azure: only the models you choose.', 'providerNote'));
  holder.append(node('p', 'Check sends one short request to each chosen model. It can cost a few tokens. Live models open a session for about one second.', 'providerNote'));
}
async function checkModels(provider) {
  if (checking.has(provider.id)) return;
  const names = serverModelRows(provider).map(r => r.remoteId).filter(n => modelNameRule.test(n)).slice(0, 50);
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
}
// The picks start from the saved entries, plus (for an "all" server) what the picker shows now, up to the limit.
function initialPicks(provider) {
  const picked = new Map();
  for (const [name, entry] of Object.entries(provider.models ?? {})) if (!entry.hidden) picked.set(name, entry.format ?? null);
  if (provider.modelMode === 'all') for (const m of state.models || []) if (m.provider === provider.id && picked.size < MAX_CHOSEN && !picked.has(m.remoteId)) picked.set(m.remoteId, null);
  return picked;
}
function openChecklist(provider, listed, result) {
  checklist = {id: provider.id, token: {}, busy: false, listed, items: result?.items ?? [], truncated: result?.truncated === true, picked: initialPicks(provider), search: '', chatOnly: true, shown: 200, message: ''};
  checklistRev++; renderChecklist(); renderProviders();
}
async function getModels(id) {
  if (checklist?.busy) return;
  const provider = providerData.providers.find(p => p.id === id);
  if (!provider) return;
  const token = {};
  checklist = {id, token, busy: true, listed: false, items: [], truncated: false, picked: new Map(), search: '', chatOnly: true, shown: 200, message: 'Asking the server…'};
  checklistRev++; renderChecklist(); renderProviders();
  try {
    const result = await app.call('listServerModels', {id});
    if (checklist?.token !== token) return;
    openChecklist(provider, true, result);
  } catch (error) {
    if (checklist?.token !== token) return;
    checklist = {...checklist, busy: false, message: error.message || 'The server did not answer.', error: true};
    checklistRev++; renderChecklist(); renderProviders();
  }
}
function checklistRows() {
  const c = checklist, provider = selectedProvider(), seen = new Set(c.items.map(i => i.remoteId));
  const extra = [...new Set([...c.picked.keys(), ...Object.keys(provider?.models ?? {})])].filter(name => !seen.has(name)).map(name => ({remoteId: name, label: name, chat: true, added: true}));
  return [...extra, ...c.items];
}
async function saveChoice() {
  const c = checklist, provider = selectedProvider();
  if (!c || c.busy || !provider) return;
  const old = provider.models ?? {}, models = {};
  for (const [name, format] of c.picked) {
    const {hidden, format: oldFormat, ...rest} = old[name] ?? {added: true};
    models[name] = {...rest, ...(format ? {format} : {})};
  }
  for (const [name, entry] of Object.entries(old)) if (!c.picked.has(name) && Object.keys(entry).some(k => k !== 'added' && k !== 'format')) models[name] = {...entry, hidden: true};
  const {hasKey, ...saved} = provider;
  if (await call('saveProvider', {...saved, modelMode: 'chosen', models}, result => { providerData = result; })) {
    checklist = null; checklistRev++; renderChecklist(); renderProviders();
    await applyProviders('Choice saved.');
  }
}
function renderChecklist() {
  const holder = $('modelChecklist');
  holder.replaceChildren();
  const provider = selectedProvider();
  holder.hidden = !checklist || !provider || checklist.id !== provider.id;
  if (holder.hidden) return;
  const c = checklist, preset = providerPresets[provider.preset];
  holder.append(node('h3', 'Choose models'));
  const message = node('p', c.message, 'providerNote' + (c.error ? ' error' : '')); message.id = 'checklistMessage'; message.setAttribute('role', 'status');
  holder.append(message);
  if (c.busy) return;
  if (preset.azure) holder.append(node('p', 'Azure lists the models your account may use, not your deployments. Add each deployment by name.', 'providerNote'));
  const counts = node('p', null, 'providerNote'); counts.id = 'checklistCounts';
  const search = providerInput('text', c.search, 100); search.id = 'checklistSearch'; search.placeholder = 'Search the list'; search.setAttribute('aria-label', 'Search the list');
  const chatOnly = document.createElement('input'); chatOnly.type = 'checkbox'; chatOnly.checked = c.chatOnly; chatOnly.id = 'checklistChatOnly';
  const chatRow = node('label', null, 'check'); chatRow.append(chatOnly, node('span', 'Chat models only'));
  const list = node('div', null, 'checkList'); list.id = 'checklistRows';
  const advice = node('p', null, 'providerNote'); advice.id = 'checklistAdvice';
  const draw = () => {
    const rows = checklistRows(), needle = c.search.trim().toLowerCase();
    const visible = rows.filter(r => (!c.chatOnly || isChatItem(r) || c.picked.has(r.remoteId)) && (!needle || (r.remoteId + ' ' + r.label).toLowerCase().includes(needle)));
    const chat = rows.filter(isChatItem).length;
    counts.textContent = rows.length + ' found · ' + chat + ' chat · ' + c.picked.size + ' chosen' + (c.truncated ? ' · the list was cut at 1,000' : '');
    advice.textContent = provider.modelMode === 'all' && chat > 50 ? 'This server has many models. "Only the ones I choose" keeps the model list short. Save choice switches to it.' : '';
    list.replaceChildren();
    for (const r of visible.slice(0, c.shown)) {
      const box = document.createElement('input'); box.type = 'checkbox'; box.checked = c.picked.has(r.remoteId);
      box.onchange = () => {
        if (box.checked && c.picked.size >= MAX_CHOSEN) { box.checked = false; c.message = 'You can choose up to ' + MAX_CHOSEN + ' models for one server.'; message.textContent = c.message; return; }
        if (box.checked) c.picked.set(r.remoteId, null); else c.picked.delete(r.remoteId);
        draw();
      };
      const row = node('label', null, 'check');
      const bits = [r.remoteId, r.deprecated && '(retiring)', r.live && 'Live', r.added && 'added by name', c.picked.get(r.remoteId) && formatNames[c.picked.get(r.remoteId)]];
      row.append(box, node('span', bits.filter(Boolean).join(' · ')));
      list.append(row);
    }
    if (visible.length > c.shown) {
      const more = node('button', 'Show more (' + (visible.length - c.shown) + ')'); more.type = 'button'; more.id = 'checklistMore';
      more.onclick = () => { c.shown += 200; draw(); };
      list.append(more);
    }
    if (!visible.length) list.append(node('p', c.listed ? 'No model matches.' : 'No models yet. Add one by name.', 'providerNote'));
    all.onclick = () => {
      for (const r of visible) { if (c.picked.size >= MAX_CHOSEN) break; if (!r.deprecated && !c.picked.has(r.remoteId)) c.picked.set(r.remoteId, null); }
      draw();
    };
  };
  const all = node('button', 'Select all shown'); all.type = 'button'; all.id = 'checklistAll';
  const none = node('button', 'Clear'); none.type = 'button'; none.id = 'checklistNone';
  none.onclick = () => { c.picked.clear(); draw(); };
  search.oninput = () => { c.search = search.value; c.shown = 200; draw(); };
  chatOnly.onchange = () => { c.chatOnly = chatOnly.checked; c.shown = 200; draw(); };
  const tools = node('div', null, 'row'); tools.append(chatRow, all, none);
  // Add by name: a deployment or model the list cannot show.
  const name = providerInput('text', '', 200); name.id = 'checklistName'; name.setAttribute('aria-label', 'Model name');
  const format = document.createElement('select'); format.id = 'checklistFormat'; format.setAttribute('aria-label', 'API format');
  for (const f of preset.formats) format.append(new Option(formatNames[f], f));
  format.value = provider.defaultFormat ?? preset.formats[0]; format.hidden = preset.formats.length < 2;
  const add = node('button', 'Add'); add.type = 'button'; add.id = 'checklistAdd';
  add.onclick = () => {
    const text = name.value.trim();
    if (!modelNameRule.test(text)) { c.message = 'Enter the model name: 1 to 200 characters, with no spaces.'; message.textContent = c.message; return; }
    if (c.picked.size >= MAX_CHOSEN && !c.picked.has(text)) { c.message = 'You can choose up to ' + MAX_CHOSEN + ' models for one server.'; message.textContent = c.message; return; }
    c.picked.set(text, format.value === (provider.defaultFormat ?? preset.formats[0]) ? null : format.value);
    name.value = ''; c.message = '"' + text + '" is chosen. Press Save choice to keep it.'; message.textContent = c.message;
    draw();
  };
  const nameRow = node('div', null, 'row'); nameRow.append(name, format, add);
  const save = node('button', 'Save choice', 'primary'); save.type = 'button'; save.id = 'checklistSave'; save.onclick = saveChoice;
  const close = node('button', 'Close'); close.type = 'button'; close.id = 'checklistClose';
  close.onclick = () => { checklist = null; checklistRev++; renderChecklist(); renderProviders(); };
  const buttons = node('div', null, 'providerActions'); buttons.append(save, close);
  holder.append(counts, search, tools, advice, list, nameRow, buttons);
  draw();
}
function renderUrlForm() {
  const holder = $('urlForm');
  holder.replaceChildren();
  holder.hidden = !urlForm;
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
  const sync = () => { add.disabled = !parsed; nameRow.hidden = keyRow.hidden = !parsed; remoteRow.hidden = !parsed?.needsRemote; };
  url.oninput = () => { parsed = null; preview.textContent = ''; sync(); };
  check.onclick = async () => {
    parsed = null; sync();
    try {
      // Only the text is read. No request is sent.
      const result = await app.call('parseModelURL', {url: url.value});
      parsed = result;
      if (!name.value.trim()) name.value = result.name;
      preview.textContent = 'API format: ' + result.formatName + ' · Host: ' + result.host + ' · ' + (result.server ? 'Joins the server "' + result.server.label + '".' : 'Makes a new server: ' + result.presetName + '.') + (result.note ? ' ' + result.note : '');
      providerMessage('');
    } catch (error) { preview.textContent = error.message || 'This address cannot be used.'; }
    sync();
  };
  cancel.onclick = () => { urlForm = null; renderUrlForm(); };
  form.append(node('h3', 'Add model by URL'), node('p', 'Paste the full address of the model, for example https://my-resource.openai.azure.com/openai/v1/chat/completions. No request is sent.', 'providerNote'),
    providerField('Model address', url, 'urlAddress'), preview, nameRow, keyRow, remoteRow, (() => { const row = node('div', null, 'providerActions'); row.append(check, add, cancel); return row; })());
  form.onsubmit = async event => {
    event.preventDefault();
    if (!parsed) return;
    const payload = {url: url.value, name: name.value.trim(), serverId: parsed.server?.id ?? null, remote: remote.checked, ...(key.value.trim() ? {key: key.value.trim()} : {})};
    key.value = '';
    if (await call('addModelByURL', payload, result => { providerData = result; serverSelected = result.added.id; })) {
      urlForm = null; providerEdit = null; modelEdit = null; checklist = null;
      renderProviderForm(); renderModelForm(); renderChecklist(); renderUrlForm(); renderProviders();
      await applyProviders('Added. No request was sent.');
    }
  };
  sync();
  holder.append(form);
}
$('addByURL').onclick = () => { providerEdit = null; providerConfirm = null; urlForm = {}; renderProviderForm(); renderUrlForm(); renderProviders(); $('urlAddress').focus(); };
// One model of the selected server. Only a value the user changed, or one that was already saved, is written, so the listing and the built-in defaults keep working for the rest.
const thinkingLevels = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
function renderModelForm() {
  const holder = $('modelForm');
  holder.replaceChildren();
  const provider = providerData.providers.find(p => p.id === serverChoice());
  holder.hidden = modelEdit == null || !provider;
  if (holder.hidden) return;
  const remoteId = modelEdit, entry = provider.models?.[remoteId] ?? {};
  const model = (state.models || []).find(m => m.provider === provider.id && m.remoteId === remoteId);
  const form = document.createElement('form');
  form.noValidate = true;
  const initial = {label: entry.label ?? model?.label ?? remoteId, images: entry.images ?? model?.images ?? false, tools: entry.tools !== false, context: entry.context ?? model?.context ?? '', maxOutput: entry.maxOutput ?? '', hidden: entry.hidden === true};
  const reasoning = entry.reasoning ?? model?.reasoning ?? null;
  const label = providerInput('text', initial.label, 80);
  const checkbox = (value, text) => { const box = document.createElement('input'); box.type = 'checkbox'; box.checked = value; const row = node('label', null, 'check'); row.append(box, node('span', text)); return [box, row]; };
  const [images, imagesRow] = checkbox(initial.images, 'This model can read images');
  const [tools, toolsRow] = checkbox(initial.tools, 'This model can use tools (turn off if the server refuses them)');
  const [hidden, hiddenRow] = checkbox(initial.hidden, 'Hide from the model list');
  images.id = 'modelImages'; tools.id = 'modelTools'; hidden.id = 'modelHidden';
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
  const syncFormat = () => { formatRow.hidden = offered.length < 2; limitRow.hidden = format.value !== 'chat'; };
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
  const buttons = node('div', null, 'providerActions');
  const save = node('button', 'Save model', 'primary'); save.type = 'submit'; save.id = 'modelSave';
  const cancel = node('button', 'Cancel'); cancel.type = 'button';
  cancel.onclick = () => { modelEdit = null; renderModelForm(); renderProviders(); };
  buttons.append(save, cancel);
  form.append(node('h3', 'Model settings'), node('p', remoteId, 'providerNote'),
    providerField('Name in the list', label, 'modelLabel'), imagesRow, toolsRow,
    providerField('Context size (tokens, 4096 to 2,000,000)', context, 'modelContext'),
    providerField('Reply limit (tokens, 256 to 1,000,000; empty = server default)', maxOutput, 'modelMaxOutput'), formatRow, limitRow,
    node('p', 'Thinking levels the model accepts:', 'providerNote'), levelRow, providerField('Default thinking level', defaultLevel, 'modelDefaultLevel'), hiddenRow, buttons);
  form.onsubmit = async event => {
    event.preventDefault();
    const next = {...entry};
    const pin = (key, value, start) => { if (key in entry || value !== start) next[key] = value; else delete next[key]; };
    const whole = (input, key, start) => {
      const text = input.value.trim();
      if (!text) { delete next[key]; return true; }
      if (!/^\d+$/.test(text)) { providerMessage('Use whole numbers for the context size and the reply limit.', true); return false; }
      pin(key, Number(text), start); return true;
    };
    const name = label.value.trim();
    if (!name) delete next.label; else pin('label', name, initial.label);
    pin('images', images.checked, initial.images); pin('tools', tools.checked, initial.tools); pin('hidden', hidden.checked, initial.hidden);
    if (!whole(context, 'context', initial.context) || !whole(maxOutput, 'maxOutput', initial.maxOutput)) return;
    if (format.value !== defaultFmt) next.format = format.value; else delete next.format;
    if (limitParam.value && format.value === 'chat') next.maxOutputParam = limitParam.value; else delete next.maxOutputParam;
    const levels = thinkingLevels.filter(level => levelBoxes.get(level).checked);
    if (!levels.length) delete next.reasoning;
    else { const value = {levels, default: defaultLevel.value || null}; if ('reasoning' in entry || JSON.stringify(value) !== JSON.stringify(reasoning && {levels: reasoning.levels, default: reasoning.default ?? null})) next.reasoning = value; else delete next.reasoning; }
    const {hasKey, ...saved} = provider;
    if (await call('saveProvider', {...saved, models: {...saved.models, [remoteId]: next}}, result => { providerData = result; })) {
      modelEdit = null; renderModelForm(); renderProviders();
      await applyProviders('Model saved.');
    }
  };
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
function renderProviderForm() {
  const holder = $('providerForm');
  holder.replaceChildren();
  holder.hidden = providerEdit == null;
  if (providerEdit == null) return;
  const current = providerData.providers.find(p => p.id === providerEdit);
  const form = document.createElement('form');
  form.noValidate = true;
  // The type is chosen when a server is added and then fixed.
  // The preset is chosen when a server is added and then fixed.
  const kind = document.createElement('select');
  for (const [value, preset] of Object.entries(providerPresets)) kind.append(new Option(preset.name, value));
  kind.value = current?.preset ?? 'ollama'; kind.disabled = !!current;
  const label = providerInput('text', current?.label ?? '', 60);
  const resource = providerInput('text', current?.resource ?? '', 100);
  const url = providerInput('text', current?.baseURL ?? providerPresets[kind.value].url, 200);
  const auth = document.createElement('select');
  auth.append(new Option('No key', 'none'), new Option('Key', 'key'));
  auth.value = current?.auth ?? 'none';
  const header = document.createElement('select');
  for (const [value, name] of [['auto', 'Automatic'], ['bearer', 'Authorization: Bearer'], ['api-key', 'api-key'], ['x-api-key', 'x-api-key']]) header.append(new Option(name, value));
  header.value = current?.headerStyle ?? 'auto';
  const mode = document.createElement('select');
  mode.append(new Option('All from server', 'all'), new Option('Only the models I choose', 'chosen'));
  let modeTouched = false;
  mode.onchange = () => { modeTouched = true; };
  const defaultMode = preset => preset.azure || !preset.formats.some(f => chatFormats.includes(f)) ? 'chosen' : isLoopback(preset.editable ? url.value.trim() : preset.url) ? 'all' : 'chosen';
  mode.value = current?.modelMode ?? defaultMode(providerPresets[kind.value]);
  const defaultFormat = document.createElement('select');
  const remote = document.createElement('input');
  remote.type = 'checkbox'; remote.checked = current?.remote === true;
  const remoteRow = node('label', null, 'check');
  remoteRow.append(remote, node('span', 'This server is on another computer. Text and screenshots will be sent to it. It must use https.'));
  const enabled = document.createElement('input');
  enabled.type = 'checkbox'; enabled.checked = current?.enabled !== false;
  const enabledRow = node('label', null, 'check');
  enabledRow.append(enabled, node('span', 'Use this server'));
  const presetNote = node('p', null, 'providerNote'), azureNote = node('p', 'The Azure resource name is the first part of the address, for example contoso-ai in contoso-ai.openai.azure.com.', 'providerNote');
  const resourceRow = providerField('Azure resource name', resource, 'providerResource'), urlRow = providerField('Server address', url, 'providerURL'), authRow = providerField('Key', auth, 'providerAuth');
  const headerRow = providerField('Key header', header, 'providerHeader'), modeRow = providerField('Model list', mode, 'providerMode'), formatRow = providerField('Default API format', defaultFormat, 'providerFormat');
  let lastKind = kind.value;
  const sync = () => {
    const preset = providerPresets[kind.value], free = preset.editable === true, chat = preset.formats.filter(f => chatFormats.includes(f));
    if (!current && kind.value !== lastKind) {
      if (!label.value.trim() || Object.values(providerPresets).some(p => p.name === label.value)) label.value = preset.name;
      url.value = preset.url ?? ''; lastKind = kind.value;
      auth.value = free && isLoopback(url.value) ? 'none' : 'key';
    }
    if (!current && !modeTouched) mode.value = defaultMode(preset);
    defaultFormat.replaceChildren(...chat.map(f => new Option(formatNames[f], f)));
    defaultFormat.value = chat.includes(current?.defaultFormat) ? current.defaultFormat : chat[0] ?? '';
    resourceRow.hidden = azureNote.hidden = !preset.azure;
    urlRow.hidden = !free; authRow.hidden = headerRow.hidden = !free;
    modeRow.hidden = !!preset.azure || !chat.length; formatRow.hidden = chat.length < 2;
    remoteRow.hidden = !free || isLoopback(url.value.trim());
    presetNote.textContent = preset.help;
  };
  url.oninput = sync; kind.onchange = sync; sync();
  const buttons = node('div', null, 'providerActions');
  const save = node('button', 'Save', 'primary'); save.type = 'submit';
  const cancel = node('button', 'Cancel'); cancel.type = 'button';
  cancel.onclick = () => { providerEdit = null; renderProviderForm(); renderProviders(); };
  buttons.append(save, cancel);
  form.append(node('h3', current ? 'Edit server' : 'Add server'),
    providerField('Type', kind, 'providerKind'), presetNote, providerField('Name', label, 'providerLabel'), resourceRow, azureNote, urlRow, authRow, headerRow, modeRow, formatRow, remoteRow, enabledRow, buttons);
  form.onsubmit = async event => {
    event.preventDefault();
    const preset = providerPresets[kind.value], free = preset.editable === true;
    const address = free ? url.value.trim() : preset.url ?? '';
    if (free && address && !isLoopback(address) && !remote.checked) { providerMessage('Tick the box to confirm that this server is on another computer.', true); return; }
    const {hasKey, ...saved} = current ?? {preset: kind.value, options: {}, models: {}};
    const name = label.value.trim() || hostOf(address) || preset.name;
    const payload = {...saved, id: current?.id ?? newProviderId(name), label: name, enabled: enabled.checked, auth: free ? auth.value : 'key', remote: free ? !isLoopback(address) && remote.checked : true, headerStyle: free ? header.value : 'auto'};
    if (free) payload.baseURL = address; else delete payload.baseURL;
    if (preset.azure) payload.resource = resource.value.trim(); else delete payload.resource;
    if (!modeRow.hidden) payload.modelMode = mode.value; else delete payload.modelMode;
    if (defaultFormat.value) payload.defaultFormat = defaultFormat.value; else delete payload.defaultFormat;
    if (await call('saveProvider', payload, result => { providerData = result; })) {
      providerEdit = payload.auth === 'key' ? payload.id : null; serverSelected = payload.id; modelEdit = null;
      renderProviderForm(); renderModelForm(); renderProviders();
      await applyProviders('Saved.');
    }
  };
    // The key box is write-only: it is always empty, and cleared as soon as the key is sent.
  if (current?.auth === 'key') {
    const key = providerInput('password', '', 512);
    key.placeholder = current.hasKey ? 'A key is saved. Type a new one to replace it.' : 'Paste the key';
    const set = node('button', 'Set key'); set.type = 'button'; set.id = 'providerKeySet';
    const clear = node('button', 'Clear key'); clear.type = 'button'; clear.id = 'providerKeyClear';
    clear.disabled = !current.hasKey;
    set.onclick = async () => {
      const value = key.value.trim();
      key.value = '';
      if (!value) { providerMessage('Paste a key first.', true); return; }
      if (await call('setProviderKey', {id: current.id, key: value}, result => { providerData = result; })) {
        renderProviderForm(); renderProviders();
        await applyProviders('Key saved.');
      }
    };
    clear.onclick = async () => {
      if (await call('clearProviderKey', {id: current.id}, result => { providerData = result; })) {
        renderProviderForm(); renderProviders();
        await applyProviders('Key removed.');
      }
    };
    const keyRow = node('div', null, 'keyRow');
    keyRow.append(providerField('Key text', key, 'providerKey'), set, clear);
    form.append(keyRow, node('p', 'The key is kept on this PC, encrypted by Windows, and is never shown again.'));
  }
  holder.append(form);
}
$('addProvider').onclick = () => { providerConfirm = null; urlForm = null; renderUrlForm(); providerEdit = ''; renderProviderForm(); renderProviders(); $('providerLabel').focus(); };
// Speech servers (#25). Same pattern as the model servers; the key box is write-only.
const sttKindNames = {'stt-openai': 'OpenAI-compatible server', 'stt-deepgram': 'Deepgram'};
const sttDeepgramURL = 'https://api.deepgram.com/v1';
let sttData = {providers: []}, sttEdit = null, sttConfirm = null, sttSignature = '';
const sttResults = {}, sttTesting = new Set();
function sttMessage(text, error = false) {
  $('sttStatus').textContent = text;
  $('sttStatus').classList.toggle('error', error);
}
function newSttId(label) {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24) || 'speech';
  const taken = new Set([...sttData.providers.map(p => p.id), 'whisper']);
  let id = base;
  for (let i = 2; taken.has(id); i++) id = base + '-' + i;
  return id;
}
async function loadStt() {
  try { sttData = await app.call('sttProviders'); }
  catch (error) { notice(error.message || String(error), true); return; }
  renderStt();
}
function renderSttSelect() {
  const select = $('sttSelect');
  const items = [['whisper', 'On-device Whisper (default)'], ...sttData.providers.filter(p => p.enabled).map(p => [p.id, p.label])];
  const known = items.some(([id]) => id === state.sttProvider);
  if (!known) items.push([state.sttProvider, 'Unavailable server']);
  const signature = JSON.stringify(items);
  if (select.dataset.sig !== signature) {
    select.replaceChildren(...items.map(([id, name]) => new Option(name, id)));
    select.dataset.sig = signature;
  }
  select.value = state.sttProvider;
  select.disabled = state.voice !== 'off';
}
async function testStt(id) {
  if (sttTesting.has(id)) return;
  sttTesting.add(id);
  sttResults[id] = {text: 'Testing…'};
  renderStt();
  try {
    await app.call('testStt', {id});
    sttResults[id] = {text: 'The server answered.'};
  } catch (error) {
    sttResults[id] = {text: error.message || 'The test failed.', error: true};
  } finally {
    sttTesting.delete(id);
    renderStt();
  }
}
function renderStt() {
  renderSttSelect();
  $('addStt').disabled = state.voice !== 'off';
  const signature = JSON.stringify([sttData, sttEdit, sttConfirm, sttResults, state.voice]);
  if (signature === sttSignature) return;
  sttSignature = signature;
  const list = $('sttList');
  list.replaceChildren();
  if (sttData.error) list.append(node('p', sttData.error, 'providerError'));
  const busy = state.voice !== 'off';
  for (const provider of sttData.providers) {
    const card = node('div', null, 'providerCard');
    const head = node('div', null, 'row');
    head.append(node('strong', provider.label), node('span', provider.enabled ? (state.sttProvider === provider.id ? 'In use' : 'Ready') : 'Off', 'providerPill' + (state.sttProvider === provider.id ? ' ok' : '')));
    card.append(head, node('p', (sttKindNames[provider.kind] || provider.kind) + ' · ' + hostOf(provider.baseURL) + (provider.model ? ' · ' + provider.model : '') + (provider.remote ? ' · another computer' : '')));
    card.append(node('p', provider.auth === 'key' ? (provider.hasKey ? 'A key is saved on this PC.' : 'No key saved yet.') : 'No key needed.'));
    const result = sttResults[provider.id];
    if (result) { const line = node('p', result.text, 'providerResult' + (result.error ? ' error' : '')); line.setAttribute('role', 'status'); card.append(line); }
    const actions = node('div', null, 'providerActions');
    const test = node('button', sttTesting.has(provider.id) ? 'Testing…' : 'Test', 'sttTest');
    test.type = 'button'; test.disabled = sttTesting.has(provider.id);
    test.onclick = () => testStt(provider.id);
    const edit = node('button', sttEdit === provider.id ? 'Close' : 'Edit', 'sttEditButton');
    edit.type = 'button'; edit.disabled = busy;
    edit.onclick = () => { sttConfirm = null; sttEdit = sttEdit === provider.id ? null : provider.id; renderSttForm(); renderStt(); };
    actions.append(test, edit);
    if (sttConfirm === provider.id) {
      const sure = node('button', 'Confirm remove', 'sttRemoveConfirm');
      sure.type = 'button';
      sure.onclick = async () => {
        sttConfirm = null;
        if (await call('removeSttProvider', {id: provider.id}, result => { sttData = result; })) {
          if (sttEdit === provider.id) sttEdit = null;
          delete sttResults[provider.id];
          if (state.sttProvider === provider.id) state.sttProvider = 'whisper';
          renderSttForm(); renderStt();
          sttMessage('Server removed.');
        } else renderStt();
      };
      const keep = node('button', 'Keep');
      keep.type = 'button';
      keep.onclick = () => { sttConfirm = null; renderStt(); };
      actions.append(sure, keep);
    } else {
      const remove = node('button', 'Remove', 'sttRemove');
      remove.type = 'button'; remove.disabled = busy;
      remove.onclick = () => { sttConfirm = provider.id; renderStt(); };
      actions.append(remove);
    }
    card.append(actions);
    list.append(card);
  }
}
function renderSttForm() {
  const holder = $('sttForm');
  holder.replaceChildren();
  holder.hidden = sttEdit == null;
  if (sttEdit == null) return;
  const current = sttData.providers.find(p => p.id === sttEdit);
  const form = document.createElement('form');
  form.noValidate = true;
  const kind = document.createElement('select');
  for (const [value, name] of Object.entries(sttKindNames)) kind.append(new Option(name, value));
  kind.value = current?.kind ?? 'stt-openai'; kind.disabled = !!current;
  const label = providerInput('text', current?.label ?? '', 60);
  const url = providerInput('text', current?.baseURL ?? 'http://127.0.0.1:8000/v1', 200);
  const model = providerInput('text', current?.model ?? 'whisper-1', 80);
  const language = providerInput('text', current?.language ?? '', 12);
  language.placeholder = 'Auto';
  const remote = document.createElement('input');
  remote.type = 'checkbox'; remote.checked = current?.remote === true;
  const remoteRow = node('label', null, 'check');
  remoteRow.append(remote, node('span', 'This server is on another computer. Your microphone audio will be sent to it. It must use https.'));
  const enabled = document.createElement('input');
  enabled.type = 'checkbox'; enabled.checked = current?.enabled !== false;
  const enabledRow = node('label', null, 'check');
  enabledRow.append(enabled, node('span', 'Use this server'));
  const urlRow = providerField('Server address', url, 'sttURL');
  const deepNote = node('p', 'Your microphone audio is sent to ' + hostOf(sttDeepgramURL) + ' with your key.', 'providerNote');
  const sync = () => {
    const deep = kind.value === 'stt-deepgram';
    urlRow.hidden = deep;
    remoteRow.hidden = deep || isLoopback(url.value.trim());
    deepNote.hidden = !deep;
    if (!current) { if (deep && model.value === 'whisper-1') model.value = 'nova-3'; if (!deep && model.value === 'nova-3') model.value = 'whisper-1'; }
  };
  url.oninput = sync; kind.onchange = sync; sync();
  const buttons = node('div', null, 'providerActions');
  const save = node('button', 'Save', 'primary'); save.type = 'submit';
  const cancel = node('button', 'Cancel'); cancel.type = 'button';
  cancel.onclick = () => { sttEdit = null; renderSttForm(); renderStt(); };
  buttons.append(save, cancel);
  form.append(node('h3', current ? 'Edit server' : 'Add server'),
    providerField('Type', kind, 'sttKind'), providerField('Name', label, 'sttLabel'), urlRow, deepNote,
    providerField('Model', model, 'sttModel'), providerField('Language code (optional, for example en)', language, 'sttLanguage'), remoteRow, enabledRow, buttons);
  form.onsubmit = async event => {
    event.preventDefault();
    const deep = kind.value === 'stt-deepgram';
    const address = deep ? sttDeepgramURL : url.value.trim();
    if (!deep && !isLoopback(address) && !remote.checked) { sttMessage('Tick the box to confirm that this server is on another computer.', true); return; }
    const {hasKey, ...saved} = current ?? {kind: kind.value, options: {}, models: {}};
    const name = label.value.trim() || (deep ? 'Deepgram' : hostOf(address)) || 'Speech server';
    const payload = {...saved, id: current?.id ?? newSttId(name), label: name, baseURL: address, auth: deep ? 'key' : (current?.auth ?? 'none'), remote: deep ? true : !isLoopback(address) && remote.checked, enabled: enabled.checked, model: model.value.trim()};
    const lang = language.value.trim();
    if (lang) payload.language = lang; else delete payload.language;
    if (await call('saveSttProvider', payload, result => { sttData = result; })) {
      sttEdit = payload.id;
      renderSttForm(); renderStt();
      sttMessage('Saved.');
    }
  };
  // The key box is write-only: it is always empty, and cleared as soon as the key is sent.
  const key = providerInput('password', '', 512);
  key.placeholder = current?.hasKey ? 'A key is saved. Type a new one to replace it.' : 'Paste the key (if the server needs one)';
  const set = node('button', 'Set key'); set.type = 'button'; set.id = 'sttKeySet';
  const clear = node('button', 'Clear key'); clear.type = 'button'; clear.id = 'sttKeyClear';
  clear.disabled = !current?.hasKey; set.disabled = !current;
  set.onclick = async () => {
    const value = key.value.trim();
    key.value = '';
    if (!value) { sttMessage('Paste a key first.', true); return; }
    if (await call('setSttKey', {id: current.id, key: value}, result => { sttData = result; })) { renderSttForm(); renderStt(); sttMessage('Key saved.'); }
  };
  clear.onclick = async () => {
    if (await call('clearSttKey', {id: current.id}, result => { sttData = result; })) { renderSttForm(); renderStt(); sttMessage('Key removed.'); }
  };
  const keyRow = node('div', null, 'keyRow');
  keyRow.append(providerField('Key text', key, 'sttKey'), set, clear);
  form.append(keyRow, node('p', current ? 'The key is kept on this PC, encrypted by Windows, and is never shown again.' : 'Save the server first, then add a key.'));
  holder.append(form);
}
$('addStt').onclick = () => { sttConfirm = null; sttEdit = ''; renderSttForm(); renderStt(); $('sttLabel').focus(); };
$('sttSelect').onchange = async event => {
  const id = event.target.value;
  if (!await call('setSttProvider', {id})) { renderStt(); return; }
  state.sttProvider = id;
  renderStt();
  sttMessage(id === 'whisper' ? 'Using Whisper on this computer.' : 'Microphone audio will be sent to the speech server.');
};
function renderSessions() {
  const signature = JSON.stringify([state.sessions, state.sessionId]);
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
    renderProviders();
    renderStt();
    renderVoiceLanguages();
    if (state.demo) setText('voiceNote','Demo only. No microphone is accessed and no audio is sent.');
    else if (state.sttProvider && state.sttProvider !== 'whisper') setText('voiceNote','A speech server transcribes your microphone audio. Audio is sent to that server. Glidebridge sends the transcript as your message.');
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
  if (previewDialog.open) $('closePreview').before($('stop'));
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
  if (id === 'voice') { void loadVoiceLanguages(); void loadStt(); }
  if (id === 'models') void loadProviders();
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
  $('saveStatus').textContent = '';
  if (name === 'models') { modelQuery = ''; $('modelSearch').value = ''; modelLimits.clear(); modelSignature = ''; }
  renderPanel();
  panel.showModal();
  placeStop();
  $('panelBody').scrollTop = 0;
  clearInterval(usageTimer);
  clearInterval(traceTimer);
  if (name === 'settings') {
    $('traceMode').value = 'metadata';
    $('traceAcknowledge').checked = false;
    show('traceClearConfirm',false);
    renderTrace();
    void refreshTrace(true);
    traceTimer = setInterval(() => { renderTrace(); void refreshTrace(); },1000);
    if (section === 'voiceSetup' || state.voice === 'off') void loadVoiceLanguages();
    const jump = prefTabs().find(tab => tab.dataset.jump === section);
    showSection(jump ? jump.dataset.section : rememberedSection(), jump ? 'panel' : '');
  } else if (name === 'models') {
    $('modelSearch').focus({preventScroll:true});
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
$('chooseModel').onclick = () => { panel.close(); openPanel('models'); };
panel.onclose = () => {
  if (!panel.open) {
    // Closing Preferences stops a running Check (main also stops it at its deadline, on Stop and on quit).
    if (checking.size) void app.call('stopCheck').catch(() => {});
    activePanel = null;
    clearInterval(usageTimer);
    clearInterval(traceTimer);
  }
  placeStop();
};
for (const dialog of [panel, previewDialog]) dialog.onclick = event => {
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
$('thinking').onchange = async () => {
  if (!await call('reasoning', {model:state.model, level:$('thinking').value})) { $('thinking').dataset.signature = ''; renderThinking(); }
};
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
  if (!state || handsfreeActive()) return;
  const mode = state.voice === 'off' ? 'dictate' : 'off';
  voiceModeRequested = mode;
  if (await call('microphone',{mode}) && mode === 'dictate') {
    composer.focus();
    composer.setSelectionRange(composer.value.length,composer.value.length);
  }
};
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
function renderLive() {
  const options = state.liveOptions || [], chosen = liveProvider();
  const signature = JSON.stringify([options.map(o => [o.id,o.label,o.model,o.voice,o.host,o.models,o.voices,o.format,o.backend,o.backends]),state.livePrefs,state.voice,pending.has('setLive'),liveOther]);
  if (signature === liveSignature) return;
  liveSignature = signature;
  const select = $('liveProvider');
  select.replaceChildren(new Option(options.length ? 'Choose a provider' : 'No Live provider (add an OpenAI, Google Gemini or Azure key)',''));
  for (const option of options) select.append(new Option(option.label,option.id));
  select.value = chosen?.id || '';
  $('liveEcho').value = state.livePrefs?.echo === 'headset' ? 'headset' : 'speakers';
  $('liveLimit').value = String(state.livePrefs?.limitMin ?? 10);
  show('liveChoices',Boolean(chosen));
  if (chosen) {
    liveChoice('model',chosen.models.map(m => m.name),chosen.model);
    liveChoice('voice',chosen.voices,chosen.voice);
    show('liveBackendRow',chosen.format === 'gpt-live');
    $('liveBackend').replaceChildren(new Option('None — talk only (no tools)',''),...(chosen.backends || []).map(name => new Option(name,name)));
    $('liveBackend').value = chosen.backend || '';
    setText('liveModel','Model: ' + chosen.model + ' · Voice: ' + chosen.voice + (chosen.format === 'gpt-live' ? ' · ' + (chosen.backend ? 'Tools through ' + chosen.backend : 'Talk only') : '') + (chosen.host ? ' · Audio goes to ' + chosen.host + '.' : '.'));
  }
  show('liveModel',Boolean(chosen));
  const off = state.voice === 'off' && !liveActive() && !pending.has('setLive');
  for (const id of ['liveProvider','liveModelSelect','liveModelOther','liveVoice','liveVoiceOther','liveBackend','liveEcho','liveLimit']) $(id).disabled = !off;
  setText('liveStatus',off ? '' : 'Turn the microphone off to change Live settings.');
}
// A model or voice list: the format's own names, then "Other…" with a text box. A saved name that is not in the list shows under Other.
function liveChoice(kind, names, current) {
  const select = $(kind === 'model' ? 'liveModelSelect' : 'liveVoice'), text = $(kind === 'model' ? 'liveModelOther' : 'liveVoiceOther');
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
  const value = $(kind === 'model' ? 'liveModelSelect' : 'liveVoice').value;
  if (value === '\u0000other') { liveOther[kind] = true; liveSignature = ''; renderLive(); $(kind === 'model' ? 'liveModelOther' : 'liveVoiceOther').focus(); return; }
  liveOther[kind] = false;
  return saveLive({[kind]: value});
}
function liveText(kind) {
  const value = $(kind === 'model' ? 'liveModelOther' : 'liveVoiceOther').value.trim();
  if (!value) return;
  liveOther[kind] = false;
  return saveLive({[kind]: value});
}
$('liveModelSelect').onchange = () => liveSelect('model');
$('liveVoice').onchange = () => liveSelect('voice');
$('liveModelOther').onchange = () => liveText('model');
$('liveVoiceOther').onchange = () => liveText('voice');
$('liveBackend').onchange = () => saveLive({backend: $('liveBackend').value || null});
$('liveProvider').onchange = () => saveLive({provider:$('liveProvider').value || null});
$('liveEcho').onchange = () => saveLive({echo:$('liveEcho').value});
$('liveLimit').onchange = () => saveLive({limitMin:Number($('liveLimit').value)});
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
$('traceMode').onchange = () => {
  $('traceAcknowledge').checked = false;
  renderTrace();
};
$('traceAcknowledge').onchange = renderTrace;
$('traceForm').onsubmit = async event => {
  event.preventDefault();
  if ($('traceStart').disabled) return;
  const mode = $('traceMode').value === 'detailed' ? 'detailed' : 'metadata';
  const acknowledged = mode === 'detailed' && $('traceAcknowledge').checked;
  if (mode === 'detailed' && !acknowledged) return;
  if (await call('traceStart',{mode,acknowledged},setTraceStatus)) {
    $('traceAcknowledge').checked = false;
    $('traceMode').value = 'metadata';
    renderTrace();
    if (state.trace?.active && activePanel === 'settings') $('traceStop').focus();
  }
};
$('traceStop').onclick = () => call('traceStop',undefined,setTraceStatus);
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
    if (!state.trace?.hasFile && activePanel === 'settings') $('traceMode').focus();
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
$('settingsForm').onsubmit = async event => {
  event.preventDefault();
  const fps = Number($('fps').value), threshold = Number($('threshold').value), status = $('saveStatus');
  if (!Number.isInteger(threshold) || threshold < 4000 || threshold > 500000) {
    status.textContent = 'Compact context at must be a whole number from 4,000 to 500,000.';
    showSection('models', '');
    $('threshold').focus();
    return;
  }
  status.textContent = '';
  if (await call('settings', {fps, threshold}) && activePanel === 'settings') status.textContent = 'Preferences saved.';
};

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
  const escape = event.key === 'Escape' && !event.isComposing && !panel.open && !previewDialog.open;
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
