// Optional spoken hands-free replies (#15). Windows SAPI through native/Speak.cs in
// one resident Windows PowerShell child. Nothing starts until open() or speak():
// importing or constructing this adapter has no side effects.
import {spawn} from 'node:child_process'
import {join,win32} from 'node:path'

export const SPOKEN_CHARS = 250
const HELLO = 'GBTTS01 '
const systemRoot = process.env.SystemRoot || 'C:\\Windows'
const system32 = win32.join(systemRoot, 'System32')
const script = `$ErrorActionPreference='Stop'
try {
  Add-Type -AssemblyName System.Speech
  Add-Type -LiteralPath $env:GLIDE_SPEAK_SOURCE -ReferencedAssemblies System.Speech
  exit [GlideSpeak]::Run($env:GLIDE_SPEAK_WAV)
} catch { exit 1 }`
const fault = (code='helper') => Object.assign(new Error('Spoken replies stopped.'), {code})

// Short plain text for the voice: no code, links, images or Markdown marks.
// Longer replies end at the last full sentence within max characters (else at a word).
export function spokenText(value, max = SPOKEN_CHARS) {
  const t = String(value ?? '')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ').replace(/`([^`\n]*)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\b(?:https?|file):\/\/\S+/gi, ' ')
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, '')
    .replace(/[*_~#>|\\]+/g, ' ').replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max + 1), end = Math.max(...['. ', '! ', '? ', '؟ '].map(s => cut.lastIndexOf(s)))
  if (end >= max * .2) return cut.slice(0, end + 1)
  const space = cut.lastIndexOf(' ')
  return cut.slice(0, space >= max * .4 ? space : max).trim() + '…'
}
// 'fa' when Persian/Arabic letters outnumber Latin ones, 'en' for Latin text, else null (nothing to say).
export function speechLanguage(text) {
  const arabic = (String(text).match(/[\u0600-\u06ff\ufb50-\ufdff\ufe70-\ufeff]/g) ?? []).length
  const latin = (String(text).match(/[A-Za-z]/g) ?? []).length
  return arabic > latin ? 'fa' : latin ? 'en' : null
}

// One child for the whole hands-free run; one utterance at a time. speak() resolves
// 'done', 'cancelled', 'no-voice' or 'failed' only after the child reports the end
// (or the child is gone), so the microphone gate is never lifted while SAPI still talks.
export class SpeechOut {
  constructor({nativeDir, launch = spawn, wavFile = null, bootTimeout = 20000, speakTimeout = 60000, cancelTimeout = 1500}) {
    Object.assign(this, {launch, wavFile, bootTimeout, speakTimeout, cancelTimeout})
    this.source = join(nativeDir, 'Speak.cs')
    this.child = null; this.ready = null; this.current = null; this.count = 0
  }
  // Resolves with the installed voice languages (for example ['en']).
  open() {
    if (this.ready) return this.ready
    const host = win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    const env = {SystemRoot: systemRoot, WINDIR: systemRoot, PATH: system32, TEMP: process.env.TEMP, TMP: process.env.TMP,
      GLIDE_SPEAK_SOURCE: this.source, ...this.wavFile ? {GLIDE_SPEAK_WAV: this.wavFile} : {}}
    const started = Date.now()
    this.ready = new Promise((resolve, reject) => {
      let child
      try { child = this.launch(host, ['-NoLogo','-NoProfile','-NonInteractive','-Command',script], {windowsHide: true, stdio: ['pipe','pipe','ignore'], env}) }
      catch { this.ready = null; return reject(fault()) }
      this.child = child
      let pending = '', booted = false
      const timer = setTimeout(() => end(fault('startup-timeout')), this.bootTimeout)
      const end = error => {
        clearTimeout(timer)
        if (!booted) { booted = true; reject(error) }
        if (this.child !== child) return
        this.child = null; this.ready = null
        try { child.kill() } catch {}
        this.finish(null, 'failed')
      }
      for (const stream of [child, child.stdin, child.stdout]) stream.on('error', () => end(fault()))
      child.on('close', () => end(fault()))
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', data => {
        if (this.child !== child) return
        pending += data
        if (pending.length > 4096) return end(fault('bad-response'))
        let index
        while ((index = pending.indexOf('\n')) >= 0) {
          const line = pending.slice(0, index).trim()
          pending = pending.slice(index + 1)
          if (!booted) {
            if (!line.startsWith(HELLO)) return end(fault('bad-response'))
            booted = true; clearTimeout(timer)
            const langs = line.slice(HELLO.length).split(',').filter(l => /^[a-z]{2,3}$/.test(l))
            resolve({langs, startMs: Date.now() - started})
            continue
          }
          const [kind, id] = line.split(' ')
          if (kind === 'B') { if (this.current?.id === id) this.current.started = true; continue }
          const result = {E: 'done', X: 'cancelled', N: 'no-voice', F: 'failed'}[kind]
          if (!result) return end(fault('bad-response'))
          this.finish(id, result)
        }
      })
    })
    return this.ready
  }
  finish(id, result) {
    const item = this.current
    if (!item || id !== null && item.id !== id) return
    this.current = null
    clearTimeout(item.timer)
    item.resolve(result)
  }
  // Text must already be short plain text (spokenText). lang is 'en' or 'fa'.
  async speak(text, {lang = 'en'} = {}) {
    if (this.current) await this.cancel()
    await this.open()
    const child = this.child
    if (!child || typeof text !== 'string' || !text.trim() || text.length > 2000) return 'failed'
    const id = 'u' + (++this.count)
    return new Promise(resolve => {
      this.current = {id, resolve, timer: setTimeout(() => this.close(), this.speakTimeout)}
      try { child.stdin.write('S ' + id + ' ' + lang + ' ' + Buffer.from(text, 'utf8').toString('base64') + '\n') }
      catch { this.close() }
    })
  }
  // Stops the current utterance at once. If the child does not confirm in time it is killed.
  cancel() {
    const item = this.current
    if (!item) return Promise.resolve()
    return new Promise(resolve => {
      const done = item.resolve
      const timer = setTimeout(() => this.close(), this.cancelTimeout)
      item.resolve = result => { clearTimeout(timer); done(result); resolve() }
      try { this.child?.stdin.write('C\n') } catch { this.close() }
    })
  }
  // Ends the child (end of hands-free or the setting turned off). Safe when nothing was started.
  close() {
    const child = this.child
    this.child = null; this.ready = null
    this.finish(null, 'cancelled')
    if (child) { try { child.stdin.end() } catch {} try { child.kill() } catch {} }
  }
}
