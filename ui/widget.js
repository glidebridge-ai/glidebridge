'use strict';
const byId = id => document.getElementById(id);
const widget = byId('widget');
const restore = byId('widgetRestore');
const stop = byId('widgetStop');
const statusText = byId('widgetStatus');
const details = byId('widgetDetail');
const meter = byId('widgetLevel');
const talk = byId('widgetTalk');
const heardText = byId('widgetHeard');
const replyText = byId('widgetReply');
const labels = {
  starting:'Starting microphone…', listening:'Listening', transcribing:'Transcribing locally…',
  acting:'Working…', paused:'Not ready', error:'Hands-free paused',
  waiting:'Listening', ready:'Listening', speech:'Speech detected', audio:'Listening',
  recognized:'Speech recognized', rejected:'Not recognized', queued:'Speech queued',
  expired:'20-minute limit · mic off', 'queue-full':'Voice queue full · mic off', stopped:'Microphone off',
  ignored:'Not for me', speaking:'Speaking…'
};
// Live mode (the `live` flag from the app): its own short labels. The widget still sends only Stop and Restore.
const liveLabels = {
  starting:'Live · connecting', listening:'Live · listening', waiting:'Live · listening', ready:'Live · listening', audio:'Live · listening',
  speech:'Live · listening', speaking:'Live · speaking', acting:'Live · running a step', paused:'Live · ending', stopped:'Live ended',
  error:'Live stopped', expired:'Live time limit · ended'
};
let busy = false;
let revision = 0;
const askBox = byId('widgetAsk');
const optionsBox = byId('widgetOptions');
const askSend = byId('widgetAskSend');
let askKey = '';
let askExpires = 0;
let askTimer;
let picked = new Set();
const bars = Array.from(byId('wave').querySelectorAll('path'));
let levels = bars.map(() => 0);
let expiresAt = 0;
let timer;
function tick() {
  const seconds = Math.max(0, Math.ceil((expiresAt-Date.now())/1000));
  const remaining = byId('widgetTimer');
  remaining.hidden = !seconds;
  if (!seconds) { clearInterval(timer); timer = undefined; return; }
  text(remaining, Math.floor(seconds/60) + ':' + String(seconds%60).padStart(2,'0'));
  remaining.classList.toggle('lowTime',seconds <= 30);
  remaining.title = 'Time left before the microphone turns off';
  if (timer == null) timer = setInterval(tick,1000);
}
// Rolling meter readings only. Never synthesize movement when no signal is observed.
function waveform(measured,level) {
  byId('wave').toggleAttribute('hidden',!measured);
  if (!measured) { levels.fill(0); return; }
  levels.push(level);
  levels.shift();
  bars.forEach((path,i) => {
    const half = Math.round(1 + levels[i] * .105);
    path.setAttribute('d','M' + (i*4 + 2) + ' ' + (13-half) + 'V' + (13+half));
  });
}
const text = (element, value) => { if (element.textContent !== value) element.textContent = value; };
function askTick() {
  const seconds = Math.max(0, Math.ceil((askExpires-Date.now())/1000));
  text(byId('widgetAskTimer'), seconds ? seconds + ' s' : '');
  if (!seconds) { clearInterval(askTimer); askTimer = undefined; return; }
  if (askTimer == null) askTimer = setInterval(askTick,1000);
}
// The open hands-free question: one click answers; with multi, toggle options and press Send.
function renderAsk(ask) {
  const valid = typeof ask?.id === 'string' && typeof ask.question === 'string' && Array.isArray(ask.options) &&
    ask.options.every(option => typeof option === 'string');
  const key = valid ? JSON.stringify([ask.id,ask.question,ask.options,ask.multi === true]) : '';
  widget.classList.toggle('asking',!!key);
  askBox.hidden = !key;
  askExpires = key && Number.isFinite(ask.expiresAt) ? ask.expiresAt : 0;
  askTick();
  if (key === askKey) return;
  askKey = key;
  picked = new Set();
  optionsBox.replaceChildren();
  askSend.hidden = !key || ask.multi !== true;
  askSend.disabled = true;
  if (!key) return;
  text(byId('widgetQuestion'),ask.question);
  byId('widgetQuestion').title = ask.question;
  const count = ask.options.length;
  const range = count > 1 ? '1–' + count : '1';
  text(byId('widgetAskHint'),ask.multi === true ? 'Choose ' + range + ', then Send' : 'Click, press ' + range + ' or say the number');
  ask.options.forEach((option,index) => {
    const button = document.createElement('button');
    button.type = 'button';
    const number = document.createElement('b');
    number.textContent = String(index + 1);
    const caption = document.createElement('span');
    caption.textContent = option;
    caption.dir = 'auto';
    button.append(number,caption);
    button.title = option;
    button.setAttribute('aria-label',option);
    if (index < 9) button.setAttribute('aria-keyshortcuts',String(index + 1));
    if (ask.multi === true) button.setAttribute('aria-pressed','false');
    button.onclick = () => {
      if (ask.multi !== true) { answer(ask.id,[index]); return; }
      if (picked.has(index)) picked.delete(index); else picked.add(index);
      button.setAttribute('aria-pressed',String(picked.has(index)));
      askSend.disabled = !picked.size;
    };
    optionsBox.append(button);
  });
  askSend.onclick = () => { if (picked.size) answer(ask.id,[...picked]); };
}
async function answer(id, choices) {
  if (busy) return;
  busy = true;
  const buttons = [...optionsBox.querySelectorAll('button'),askSend];
  for (const button of buttons) button.disabled = true;
  try {
    await window.bridge.call('answerAsk',{id,choices});
  } catch {
    text(byId('widgetAskHint'),'The answer was not sent. Try again or say it.');
    for (const button of buttons) button.disabled = button === askSend && !picked.size;
  } finally {
    busy = false;
  }
}
function render(next) {
  const limit = next?.code === 'expired' || next?.code === 'queue-full';
  const code = limit ? next.code : Object.hasOwn(labels,next?.status) ? next.status : 'paused';
  const finished = ['error','expired','queue-full','stopped'].includes(code);
  const measured = next?.active === true && !finished && Number.isFinite(next?.level);
  const depth = Number.isSafeInteger(next?.depth) && next.depth > 0 ? next.depth : 0;
  const level = measured ? Math.max(0,Math.min(100,next.level)) : 0;
  const shortcut = typeof next?.shortcut === 'string' ? next.shortcut : '';
  const detail = typeof next?.detail === 'string' ? next.detail : '';
  // The status line shows only status text. The AI reply has its own area below.
  const isLive = next?.live === true;
  const secondary = detail || (finished ? '' : isLive ? 'Audio goes to the Live provider' : 'On-device microphone');
  const heard = typeof next?.heard === 'string' ? next.heard : '';
  const reply = typeof next?.reply === 'string' ? next.reply : '';
  widget.classList.toggle('talking',!!heard);
  talk.hidden = !heard;
  text(heardText,heard ? '“' + heard + '”' : '');
  heardText.title = heard;
  const shown = reply || (heard ? (code === 'acting' ? 'Thinking…' : code === 'ignored' ? '' : 'No reply yet.') : '');
  if (replyText.textContent !== shown) { replyText.textContent = shown; replyText.scrollTop = replyText.scrollHeight; }
  replyText.classList.toggle('pending',!reply);
  replyText.classList.toggle('streaming',!!reply && next?.replying === true);
  widget.dataset.status = code;
  widget.dataset.live = isLive ? 'true' : 'false';
  widget.classList.toggle('signal', measured && level > 0);
  widget.classList.toggle('finished',finished);
  const headline = code === 'queued' && depth ?
    depth + (depth === 1 ? ' phrase queued' : ' phrases queued') : isLive && liveLabels[code] || labels[code];
  text(statusText,headline);
  expiresAt = !finished && Number.isFinite(next?.expiresAt) ? next.expiresAt : 0;
  tick();
  waveform(measured,level);
  byId('widgetShortcut').hidden = !shortcut;
  text(byId('widgetShortcut'),shortcut);
  text(details,secondary);
  details.title = secondary;
  meter.hidden = !measured;
  meter.value = level;
  renderAsk(finished ? null : next?.ask);
  const label = isLive ? 'Stop Live and return to chat' : 'Stop hands-free and return to chat';
  stop.title = label + (shortcut ? ' · ' + shortcut : '');
  stop.setAttribute('aria-label', label);
  stop.setAttribute('aria-keyshortcuts', 'Escape' + (shortcut ? ' ' + shortcut.replace('Ctrl','Control') : ''));
}
async function request(action) {
  if (busy) return;
  busy = true;
  restore.disabled = stop.disabled = true;
  try {
    const result = await window.bridge.call(action);
    if (result?.ok === false) throw Error('Could not return to chat.');
  } catch {
    render({status:'error',detail:'Could not return to chat. Use the global Stop shortcut or try again.'});
  } finally {
    busy = false;
    restore.disabled = stop.disabled = false;
  }
}
restore.onclick = () => request('restoreMain');
stop.onclick = () => request('stopHandsfree');
document.addEventListener('keydown',event => {
  if (event.key === 'Escape' && !event.repeat) {event.preventDefault(); request('stopHandsfree'); return;}
  // Number keys pick an option of the open question; only inside this window (no global shortcut).
  if (askBox.hidden || event.repeat || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;
  const digit = /^(?:Digit|Numpad)([1-9])$/.exec(event.code || '');
  if (digit) {
    const button = optionsBox.querySelectorAll('button')[Number(digit[1]) - 1];
    if (button && !button.disabled) {event.preventDefault(); button.click();}
    return;
  }
  if (event.key === 'Enter' && !askSend.hidden && !askSend.disabled && !(event.target instanceof HTMLButtonElement)) {
    event.preventDefault(); askSend.click();
  }
});
(async () => {
  try {
    const unsubscribe = window.bridge.listen(event => {
      if (event.type !== 'state') return;
      revision++;
      render(event.state);
    });
    if (typeof unsubscribe === 'function') window.addEventListener('unload',unsubscribe,{once:true});
    const snapshot = await window.bridge.call('state');
    if (!revision) render(snapshot);
  } catch {
    render({status:'error',detail:'The hands-free controls could not connect to Glidebridge.'});
  }
})();
