// Main process only. No background capture, files or clipboard. Desktop requests go to the
// shared resident helper (app/desktop-host.mjs) when one is injected, else one process each.
// Takeover watch (#11): only with the helper, which owns the input hooks (native/Hooks.cs).
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, rmSync, writeFileSync } from 'node:fs'
import { win32 } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { jpegSize } from './media.mjs'

const system = win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32')
export const powershell = win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const FRAME_MS = 45_000
const SHELL_LIMIT = 32_000
export const DESKTOP_PROBE_EDGE = 32
export const USER_QUIET_MS = 1500 // No user input for this long before Glidebridge sends input again.
export const userActiveError = () => Object.assign(Error('You are using the mouse or keyboard. Glidebridge paused and sent nothing for this step.'),
  { code:'user-active', effect:'none' })

// Fixed hosts: neither command text nor desktop payloads are in the command line.
// Use the inherited token and PowerShell policy; never prompt for elevation.
const prelude = `
$ErrorActionPreference = 'Stop'
$utf8 = [Text.UTF8Encoding]::new($false)
try {
  [Console]::OutputEncoding = $utf8
} catch [IO.IOException] {
  $outStream = [IO.StreamWriter]::new([Console]::OpenStandardOutput(), $utf8)
  $outStream.AutoFlush = $true
  [Console]::SetOut($outStream)
}
$OutputEncoding = $utf8
$ProgressPreference = 'SilentlyContinue'
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), $utf8)
$glideInput = $reader.ReadToEnd()
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  [Console]::Write((ConvertTo-Json -InputObject @{error='Restart Glidebridge without Run as administrator.'} -Compress))
  exit 126
}
`
const runCommand = prelude + `
$ErrorActionPreference = 'Continue'
& ([ScriptBlock]::Create($glideInput))
if (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }
`
const runDesktop = prelude + `
try {
  $q = ConvertFrom-Json -InputObject $glideInput
  Add-Type -LiteralPath $q.source -ReferencedAssemblies 'System.Drawing.dll'
  if ($q.op -eq 'list') {
    $v = @{displays=[GlideDesktop]::Displays()}
  } elseif ($q.op -eq 'capture') {
    $r = $q.region
    if ($q.probe -eq $true -and
        ($null -eq $r -or $q.displayId -notmatch '^display-[0-9]{1,6}$' -or $r.x -ne 0 -or $r.y -ne 0 -or
         $r.width -lt 1 -or $r.width -gt ${DESKTOP_PROBE_EDGE} -or $r.height -lt 1 -or $r.height -gt ${DESKTOP_PROBE_EDGE})) {
      throw 'Desktop check must use the small display test area.'
    }
    $id = $q.displayId
    if ($q.probe -eq $true) { $id = $null } # Probe the current primary, not a display that recently lost that role.
    if ($q.elements -eq $true) {
      if ($q.probe -eq $true) { throw 'Desktop check must use the small display test area.' }
      $elements = $null
      try {
        Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
        $refs = @([System.Windows.Automation.AutomationElement].Assembly.Location,
                  [System.Windows.Automation.AutomationProperty].Assembly.Location,
                  [System.Windows.Point].Assembly.Location)
        Add-Type -LiteralPath $q.elementsSource -ReferencedAssemblies $refs
        $elements = [GlideElements]::Open()
      } catch { $elements = $null } # The image then comes with elementsError.
      $v = [GlideDesktop]::Capture($id, ($null -ne $r), $r.x, $r.y, $r.width, $r.height, $q.ownPid, [long[]]$q.overlays, $q.format, $true, $elements)
    } else {
      $v = [GlideDesktop]::Capture($id, ($null -ne $r), $r.x, $r.y, $r.width, $r.height, $q.ownPid, [long[]]$q.overlays, $q.format)
    }
    if ($q.probe -eq $true) {
      if (-not $v.display.primary -or $v.display.id -ne $q.displayId) { throw 'The primary display changed; try again.' }
      if ($v.excludedRegions.Length -ne 0) { throw 'The desktop test area is covered by Glidebridge.' }
      # The image never leaves this disposable PowerShell process.
      $v = @{width=$v.width; height=$v.height}
    }
  } elseif ($q.op -eq 'series') {
    $r = $q.region
    $v = [GlideDesktop]::CaptureSeries($q.displayId, ($null -ne $r), $r.x, $r.y, $r.width, $r.height, $q.ownPid, [long[]]$q.overlays, $q.format, $q.frames, $q.intervalMs)
  } elseif ($q.op -eq 'inspect' -or $q.op -eq 'act' -or $q.op -eq 'observe') {
    $f = $q.frame
    $r = $f.region
    $d = $f.display
    $c = $f.cursor
    $context = [GlideDesktop+Context]::new()
    $context.DisplayId = $d.id
    $context.DisplayState = $f.displayState
    $context.DesktopState = $f.desktopState
    $context.WindowState = $f.foreground
    $context.PointedTarget = $f.pointedTarget
    $context.At = $f.at
    $context.MaxAge = $q.maxAge
    $context.OwnPid = $q.ownPid
    $context.Overlays = [long[]]$q.overlays
    $context.RegionX = $r.x
    $context.RegionY = $r.y
    $context.RegionW = $r.width
    $context.RegionH = $r.height
    $context.CursorX = $c.x
    $context.CursorY = $c.y
    if ($q.editable -eq $true) {
      try {
        Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
        $refs = @([System.Windows.Automation.AutomationElement].Assembly.Location,
                  [System.Windows.Automation.AutomationProperty].Assembly.Location,
                  [System.Windows.Point].Assembly.Location)
        Add-Type -LiteralPath $q.editableSource -ReferencedAssemblies $refs
        $context.EditableReader = [GlideEditable]::Open()
        $context.EditableStamp = $q.expectedEdit
      } catch { throw 'Windows accessibility checks are unavailable. No guarded text was entered.' }
    }
    if ($q.op -eq 'observe') {
      $r = $q.region
      $v = [GlideDesktop]::CaptureObserved($context, ($null -ne $r), $r.x, $r.y, $r.width, $r.height,
          $f.hash, $q.waitMs, $q.intervalMs, $q.format)
    } elseif ($q.op -eq 'inspect') {
      $v = [GlideDesktop]::Inspect($context)
    } else {
      $a = $q.action
      if ($q.agentCursor -eq $true) { [void][GlideDesktop]::AgentCursor() }
      $v = [GlideDesktop]::Act($context, $q.batch, $a.kind,
          $a.x, $a.y, $a.toX, $a.toY, $a.delta, $a.text, [int[]]$a.keys)
    }
  } else { throw 'Unknown desktop request.' }
  [Console]::Write((ConvertTo-Json -InputObject $v -Depth 8 -Compress))
} catch {
  $err = $_.Exception.GetBaseException()
  $v = @{error=$err.Message}
  if ($q.op -eq 'act' -and $err.GetType().FullName -eq 'GlideDesktop+DesktopInputException') {
    $v.code = $err.Code
    $v.effect = $err.Effect
  }
  [Console]::Write((ConvertTo-Json -InputObject $v -Compress))
  exit 1
}
`

// Fixed text, run through runCommand. It only reloads the user's own pointer scheme
// (SPI_SETCURSORS) and does not compile Desktop.cs, so it stays small and quick.
const restoreCursorScript = `Add-Type -Namespace Glidebridge -Name Pointer -MemberDefinition '[DllImport("user32.dll")] public static extern bool SystemParametersInfo(uint action, uint param, System.IntPtr value, uint update);'
if (-not $?) { exit 1 }
if (-not [Glidebridge.Pointer]::SystemParametersInfo(0x57, 0, [IntPtr]::Zero, 0)) { exit 1 }
`
export const hostArgs = ['-NoLogo','-NoProfile','-NonInteractive']

export function childEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(GLIDEBRIDGE_|ELECTRON_RUN_AS_NODE$)|(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY)$/i.test(key)) delete env[key]
  }
  return env
}

const modifiers = new Map(Object.entries({ CTRL:17, CONTROL:17, SHIFT:16, ALT:18, WIN:91, WINDOWS:91, META:91 }))
const named = new Map(Object.entries({
  BACKSPACE:8, TAB:9, ENTER:13, RETURN:13, ESC:27, ESCAPE:27, SPACE:32,
  PAGEUP:33, PAGEDOWN:34, PGUP:33, PGDN:34, END:35, HOME:36,
  LEFT:37, UP:38, RIGHT:39, DOWN:40, INSERT:45, DELETE:46, DEL:46,
  SEMICOLON:186, EQUALS:187, COMMA:188, MINUS:189, PERIOD:190, SLASH:191,
  BACKTICK:192, BRACKETLEFT:219, BACKSLASH:220, BRACKETRIGHT:221, QUOTE:222
}))

function chord(value) {
  const fail = () => { throw Error('Expected one chord such as CTRL+L, SHIFT+TAB or ENTER.') }
  if (typeof value !== 'string' || value.length > 64 || /[^A-Za-z0-9 +]/.test(value)) fail()
  const parts = value.toUpperCase().split('+').map(s => s.trim())
  const key = parts.pop().replace(/^ARROW(?=LEFT$|UP$|RIGHT$|DOWN$)/, '')
  const mods = parts.map(s => modifiers.get(s))
  if (mods.includes(undefined) || new Set(mods).size !== mods.length) fail()
  const code = /^[A-Z0-9]$/.test(key) ? key.charCodeAt(0)
    : /^F([1-9]|1[0-9]|2[0-4])$/.test(key) ? 111 + Number(key.slice(1)) : named.get(key)
  if (!code) fail()
  return [...mods, code]
}

function normalize(action, frame) {
  const kind = action?.kind
  if (kind === 'key') return { kind, keys:chord(action.keys) }
  if (kind === 'type') {
    const { text } = action
    if (typeof text !== 'string' || !text.length || text.length > 2000 ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]/u.test(text)) {
      throw Error('Expected 1-2000 units of valid Unicode text.')
    }
    return { kind, text }
  }
  if (!['click','rightClick','doubleClick','move','drag','scroll'].includes(kind)) throw Error('Unsupported desktop action.')
  // Use the physical pixel nearest the center of the corresponding image pixel.
  function map(pixel, size, physical) {
    if (!Number.isInteger(pixel) || pixel < 0 || pixel >= size) throw Error('Point outside the captured image.')
    return Math.floor((pixel + 0.5) * physical / size)
  }
  const x = v => frame.display.left + frame.region.x + map(v, frame.width, frame.region.width)
  const y = v => frame.display.top + frame.region.y + map(v, frame.height, frame.region.height)
  const a = { kind, x:x(action.x), y:y(action.y) }
  if (kind === 'drag') Object.assign(a, { toX:x(action.toX), toY:y(action.toY) })
  // A previously masked pixel is not a model-visible target even when the
  // overlay has since moved. Native rechecks the current layout and drag path.
  const excluded = (px,py) => frame.excludedRegions.some(r => px>=r.x && px<r.x+r.width && py>=r.y && py<r.y+r.height)
  if (excluded(action.x,action.y) || kind==='drag' && excluded(action.toX,action.toY)) {
    throw Object.assign(Error('That point was hidden by Glidebridge. Move its window or choose a visible point.'),{effect:'none'})
  }
  if (kind === 'scroll') {
    const d = action.delta
    if (!Number.isInteger(d) || !d || Math.abs(d) > 20) throw Error('Use 1-20 signed scroll notches (positive up).')
    a.delta = d
  }
  return a
}

const within = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi
const validId = s => typeof s === 'string' && /^display-\d{1,6}$/.test(s)
function display(d) {
  const { id, left, top, width, height, primary, dpiX, dpiY } = d ?? {}
  if (!validId(id) || !within(left,-65535,65535) || !within(top,-65535,65535) ||
    !within(width,1,16384) || !within(height,1,16384) || !within(dpiX,48,960) ||
    !within(dpiY,48,960) || typeof primary !== 'boolean') throw Error('Invalid Windows display metadata.')
  return { id, left, top, width, height, primary, dpiX, dpiY }
}
function crop(r, max = 1440) {
  const { x, y, width, height } = r ?? {}
  if (!within(x,0,16383) || !within(y,0,16383) || !within(width,1,max) || !within(height,1,max) ||
    x+width>16384 || y+height>16384) throw Error('Expected a display-local region with positive dimensions up to ' + max + ' pixels.')
  return { x,y,width,height }
}
function point(p) {
  if (!within(p?.x,-65535,131070) || !within(p?.y,-65535,131070)) throw Error('Invalid Windows cursor coordinates.')
  return { x:p.x,y:p.y }
}
function opaque(state, max) { return typeof state === 'string' && state.length >= 2 && state.length <= max }
function frameExclusions(value,width,height) {
  if (!Array.isArray(value) || value.length > 64) throw Error('Invalid Windows capture exclusions.')
  return value.map(r => {
    const rect = crop(r)
    if (rect.x+rect.width > width || rect.y+rect.height > height) throw Error('Invalid Windows capture exclusions.')
    return rect
  })
}
function parseFrame(raw, requested, now) {
  const { width, height, at, foreground, mime, data:image, pixelHash, desktopState, displayState, focusOutsideAssistant } = raw
  const d = display(raw.display), r = crop(raw.region, 16384)
  const scale = Math.min(1, 1440 / Math.max(r.width, r.height))
  if (!within(width,1,1440) || !within(height,1,1440) ||
    (requested.displayId ? d.id !== requested.displayId : !d.primary) ||
    r.x+r.width>d.width || r.y+r.height>d.height ||
    (requested.region ? Object.keys(r).some(k => r[k]!==requested.region[k])
      : r.x!==0 || r.y!==0 || r.width!==d.width || r.height!==d.height) ||
    Math.abs(width - scale * r.width) > 0.5 && !(width === 1 && scale*r.width < 1) ||
    Math.abs(height - scale * r.height) > 0.5 && !(height === 1 && scale*r.height < 1) ||
    !Number.isSafeInteger(at) || at > now || now - at > FRAME_MS ||
    !opaque(foreground,256) || !opaque(displayState,256) || !opaque(desktopState,8192) ||
    typeof focusOutsideAssistant !== 'boolean' || mime !== 'image/' + requested.format ||
    typeof image !== 'string' || !image.startsWith(mime === 'image/png' ? 'iVBORw0KGgo' : '/9j/') || image.length % 4 !== 0 ||
    typeof pixelHash !== 'string' || !/^[a-f0-9]{64}$/.test(pixelHash)) {
    throw Error('Invalid or expired Windows capture.')
  }
  const data = Buffer.from(image, 'base64')
  const size = mime === 'image/png' ? data.length >= 33 && [data.readUInt32BE(16), data.readUInt32BE(20)] : jpegSize(data)
  if (!size || size[0] !== width || size[1] !== height || data.toString('base64') !== image) throw Error('Invalid Windows image.')
  // The change check compares native pixel hashes, so it is the same for JPEG and PNG.
  return { nonce:randomUUID(), width,height,screenWidth:d.width,screenHeight:d.height, displayId:d.id, display:d,
    region:r, at, foreground, hash:pixelHash, desktopState, displayState, cursor:point(raw.cursor), focusOutsideAssistant,
    excludedRegions:frameExclusions(raw.excludedRegions,width,height), pointedTarget:'' }
}

function motionGrid(raw, frames, intervalMs) {
  const { width, height, mime, data:image } = raw ?? {}
  const data = typeof image === 'string' ? Buffer.from(image, 'base64') : null
  const size = data && jpegSize(data)
  if (!data || !within(width,1,1440) || !within(height,1,1440) || mime !== 'image/jpeg' || raw.frames !== frames-1 ||
      raw.intervalMs !== intervalMs || !image.startsWith('/9j/') || image.length % 4 !== 0 ||
      !size || size[0] !== width || size[1] !== height || data.toString('base64') !== image) {
    throw Error('Invalid Windows motion frames.')
  }
  return { frames:frames-1, intervalMs, width, height, dataUrl:'data:image/jpeg;base64,' + image }
}

// #10: controls of the front window (native/Elements.cs), read with a single capture on request.
// Native gives raw physical screen rectangles; here they become pixels of the returned image
// (the reverse of normalize), clipped to the region. A control whose center Glidebridge hid is
// dropped. Names are untrusted screen text; a field that is or may be a password field has none.
// risk is a hint for the model's ask rule (app/tools.mjs), never a guard. The list never authorizes input.
export const ELEMENT_LIMIT = 60
const elementRoles = new Map(Object.entries({ Button:'button', SplitButton:'splitbutton', MenuItem:'menuitem', TabItem:'tab',
  Hyperlink:'link', Edit:'edit', ComboBox:'combobox', CheckBox:'checkbox', RadioButton:'radio', ListItem:'listitem',
  TreeItem:'treeitem', Slider:'slider', Spinner:'spinner', DataItem:'cell', Document:'document' }))
const riskyName = /\b(?:delete|remove|send|pay|buy|purchase|check ?out|submit|publish|install|uninstall|format|erase|wipe|reset|discard|transfer|sign ?out|log ?out)\b|ارسال|پرداخت|حذف|خرید/iu
const noRisk = new Set(['edit','document','slider','spinner'])
export function elementList(raw, frame) {
  const error = raw?.elementsError
  if (typeof error === 'string' && error) return { elementsNote:error.replace(/[\x00-\x1f\x7f]+/g,' ').slice(0, 200) }
  const items = raw?.elements?.items
  if (!Array.isArray(items)) return { elementsNote:'No control list came back. Use the image.' }
  const { display:d, region:r, width, height, excludedRegions } = frame
  const sx = width / r.width, sy = height / r.height, seen = new Set(), list = []
  let capped = raw.elements.capped === true || items.length > 200
  for (const item of items.slice(0, 200)) {
    if (!Array.isArray(item) || item.length !== 8) continue
    const [type, text, left, top, right, bottom, enabled, password] = item
    const role = elementRoles.get(type)
    if (!role || typeof text !== 'string' || ![left,top,right,bottom].every(n => within(n,-131072,131072)) ||
      typeof enabled !== 'boolean' || typeof password !== 'boolean') continue
    // Display-local physical pixels clipped to the region, then image pixels.
    const l = Math.max(0, left-d.left-r.x), t = Math.max(0, top-d.top-r.y)
    const rr = Math.min(r.width, right-d.left-r.x), b = Math.min(r.height, bottom-d.top-r.y)
    if (rr <= l || b <= t) continue
    const x0 = Math.floor(l*sx), y0 = Math.floor(t*sy), x1 = Math.min(width, Math.ceil(rr*sx)), y1 = Math.min(height, Math.ceil(b*sy))
    const x = Math.min(width-1, Math.floor((l+rr)/2*sx)), y = Math.min(height-1, Math.floor((t+b)/2*sy))
    if (excludedRegions.some(e => x>=e.x && x<e.x+e.width && y>=e.y && y<e.y+e.height)) continue
    const key = role+' '+x0+' '+y0+' '+x1+' '+y1
    if (seen.has(key)) continue
    seen.add(key)
    if (list.length >= ELEMENT_LIMIT) { capped = true; break }
    const name = password ? '' : text.replace(/[\x00-\x1f\x7f\s]+/g,' ').trim().slice(0, 80)
    list.push({ role, ...(name ? {name} : {}), x, y, w:x1-x0, h:y1-y0, ...(enabled ? {} : {disabled:true}),
      ...(password ? {masked:true} : {}), ...(!noRisk.has(role) && riskyName.test(name) ? {risk:true} : {}) })
  }
  // Reading order: rows of 16 image pixels, then left to right.
  list.sort((a, b) => Math.floor(a.y/16) - Math.floor(b.y/16) || a.x - b.x)
  return { elements:list, ...(capped ? {elementsCapped:true} : {}),
    ...(list.length ? {} : {elementsNote:'No listed control of the front window is in this view. Use the image.'}) }
}

// Never infer delivery from localized/free-form error text, timeouts, or exit
// status alone. The native boundary certifies these specific code/effect pairs.
const noEffectCodes = new Set(['cursor-stale','focus-stale','frame-stale','user-active'])
export function nativeError(raw, code, isAct) {
  const err = Error(String(raw?.error || 'Desktop operation failed.').slice(0, 300))
  if (isAct && code === 1 && typeof raw?.error === 'string' &&
      (noEffectCodes.has(raw?.code) && raw.effect === 'none' ||
       raw?.code === 'dispatch-unverified' && raw.effect === 'unverified')) {
    err.code = raw.code
    err.effect = raw.effect
  }
  return err
}

export function abortError() {
  return Object.assign(Error('Stopped. Previously dispatched input or commands may already have taken effect.'), { name:'AbortError' })
}

// At most 16 positive integer window handles; anything else is dropped, so a glow window then counts as Glidebridge (fail closed).
export function overlayHandles(source) {
  let list
  try { list = source?.() } catch { return [] }
  return Array.isArray(list) ? list.filter(h => Number.isSafeInteger(h) && h > 0).slice(0, 16) : []
}

export class Windows {
  #spawn
  #platform
  #source
  #timeout
  #now
  #busy = false
  #latest = null // Only metadata. No retained image.
  #clicked = null
  #edit = null // Opaque, local-only identity, never part of a public frame.
  #marker // Profile file that says the agent pointer may still be set.
  #cursor = false
  #restoring = null
  #execSync
  #host // Shared DesktopHost or null (one process per request: tests, fallback).
  #watch = null // Takeover watch of the running batch: {token, epoch, active, strictSince, pid, off}.
  #unsettled = false // The last pause ended with the user still busy: the next watch starts paused.
  #overlays // () => window handles of the screen-glow overlays (app/overlay.mjs); the native guards look through them.
  #lock // Shared DesktopLock (app/desktop-lock.mjs) of all chats, or null: batches and captures of different chats never overlap.
  constructor({ nativeDir, platform = process.platform, spawnImpl = spawn, now = Date.now, shellTimeoutMs = 120_000,
    cursorMarker = null, execFileSyncImpl = execFileSync, host = null, overlays = () => [], lock = null }) {
    this.#overlays = overlays
    this.#lock = lock
    this.#source = win32.join(nativeDir, 'Desktop.cs')
    this.#host = host
    this.#spawn = spawnImpl
    this.#marker = cursorMarker
    this.#execSync = execFileSyncImpl
    this.#platform = platform
    this.#timeout = shellTimeoutMs
    this.#now = now
  }

  // A direct desktop kill stops pending input immediately; send down/up pairs
  // together in native code. Shell jobs may run arbitrary descendants, so use
  // taskkill /T while their parent PID is still live. Detached jobs can survive.
  #stop(child, desktop) {
    if (!child.pid || child.exitCode != null || child.signalCode != null) return
    const direct = () => { if (child.exitCode == null && child.signalCode == null) child.kill() }
    if (desktop) return direct()
    try {
      const killer = this.#spawn(win32.join(system, 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
        { windowsHide:true, stdio:'ignore', shell:false, env:childEnv() })
      const fallback = setTimeout(direct, 1200)
      killer.once('error', direct)
      killer.once('close', () => { clearTimeout(fallback); direct() })
    } catch { direct() }
  }

  async #run({ input, desktop = false, isAct = false, signal, cwd, onChunk, timeoutMs = desktop ? 20_000 : this.#timeout }) {
    if (signal?.aborted) throw abortError()
    if (this.#platform !== 'win32') throw Error('This operation requires a local Windows desktop.')
    const child = this.#spawn(powershell, [...hostArgs,...(desktop?['-Mta']:[]),'-Command', desktop ? runDesktop : runCommand],
      { windowsHide:true, shell:false, cwd, env:childEnv(), stdio:'pipe' })
    return new Promise((resolve, reject) => {
      let done = false, output = '', clipped = false
      const limit = desktop ? 12_000_000 : SHELL_LIMIT
      function finish(error, result) {
        if (done) return
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (error) reject(error)
        else resolve(result)
      }
      const stop = error => {
        if (done) return
        finish(error)
        this.#stop(child, desktop)
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
      }
      const cancel = () => stop(abortError())
      const timer = setTimeout(() => stop(Error('Windows operation timed out. Check the current state before retrying.')), timeoutMs)
      signal?.addEventListener('abort', cancel, {once:true})
      child.on('error', () => finish(Error('Could not start PowerShell. Check Windows and the working directory.')))
      child.stdin.on('error', () => stop(Error('PowerShell stopped reading the request.')))
      for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding('utf8')
        stream.on('error', () => stop(Error('PowerShell output stream failed.')))
        stream.on('data', chunk => {
          if (done || clipped || (desktop && stream === child.stderr)) return
          const piece = chunk.slice(0, limit - output.length)
          output += piece
          clipped = piece.length !== chunk.length
          if (desktop && clipped) return stop(Error('Desktop response too large.'))
          if (!desktop && onChunk && piece) {
            try { onChunk(piece) } catch { stop(Error('The output consumer closed.')) }
          }
        })
      }
      child.once('close', code => {
        if (done) return
        if (!desktop) return finish(null, 'Exit code: ' + (code ?? 'interrupted') + '\n' + output +
          (clipped ? '\n[Output truncated]' : ''))
        let v
        try { v = JSON.parse(output) } catch { return finish(Error('Windows desktop helper failed. Check PowerShell and .NET access.')) }
        if (code !== 0 || !v || v.error) return finish(nativeError(v, code, isAct))
        finish(null, v)
      })
      if (signal?.aborted) cancel()
      else child.stdin.end(input, 'utf8')
    })
  }

  async shell({ command, cwd, signal, onChunk }) {
    if (typeof command !== 'string' || !command.trim() || command.includes('\0') || command.length > 65536) {
      throw Error('Expected a PowerShell command up to 65,536 characters.')
    }
    return this.#run({ input:command, cwd, signal, onChunk })
  }

  async #desktop(request, signal) {
    if (this.#busy) throw Error('Another desktop operation is in progress.')
    this.#busy = true
    try {
      const isAct = request.op === 'act'
      const overlays = overlayHandles(this.#overlays)
      if (this.#platform === 'win32' && this.#host?.usable) {
        try {
          const reply = await this.#host.request({ ownPid:process.pid, ...request, overlays }, { signal, isAct })
          if (reply?.ok !== true) throw nativeError(reply, 1, isAct)
          if (!reply.value || typeof reply.value !== 'object') throw Error('Windows desktop helper failed. Check PowerShell and .NET access.')
          return reply.value
        } catch (err) {
          // Only a request that never reached the helper, or a read-only one, may run again in its own process.
          if (err?.fallback !== true || signal?.aborted) throw err
        }
      }
      const probe = request.editable ? {editableSource:win32.join(win32.dirname(this.#source),'Editable.cs')} :
        request.elements ? {elementsSource:win32.join(win32.dirname(this.#source),'Elements.cs')} : {}
      return await this.#run({ input:JSON.stringify({ source:this.#source, ownPid:process.pid, ...request, ...probe, overlays }),
        desktop:true, isAct, cwd:win32.dirname(this.#source), signal })
    } finally { this.#busy = false }
  }

  // Starts the shared helper early (hands-free). Never throws; no effect without a helper.
  warm() { if (this.#platform === 'win32') try { this.#host?.warm() } catch { /* the first request starts it */ } }

  // Helper-only request: never falls back to the one-shot process (it has no hooks).
  async #hooks(request, signal) {
    if (this.#busy) throw Error('Another desktop operation is in progress.')
    this.#busy = true
    try {
      const reply = await this.#host.request({ op:'hooks', ...request }, { signal })
      if (reply?.ok !== true || !reply.value || typeof reply.value !== 'object') throw Error('The input watch is unavailable.')
      return reply.value
    } finally { this.#busy = false }
  }

  // #11: arms the helper's input hooks for one batch. False without the helper (spawn
  // fallback, tests, other platforms) or on any error: the batch then runs without takeover
  // detection. A real user event since arming makes userActive() true and every later act
  // of the batch fail before input with user-active / effect none.
  async watchUser({ signal } = {}) {
    if (this.#watch || this.#platform !== 'win32' || !this.#host?.usable) return false
    let value
    try { value = await this.#hooks({ on:true }, signal) } catch { return false }
    // Hooks were off between batches: after an unsettled pause only quiet seen since now counts.
    const watch = { token:value.token, epoch:value.count, active:this.#unsettled, strictSince:this.#unsettled ? this.#now() : null,
      pid:this.#host.pid, off:null }
    this.#watch = watch
    if (!opaque(watch.token, 64) || !Number.isSafeInteger(watch.epoch)) { await this.unwatchUser(); return false }
    watch.off = this.#host.subscribe?.(e => {
      if (e?.event === 'user-input' && e.token === watch.token && e.count !== watch.epoch) watch.active = true
    }) ?? null
    return true
  }

  userActive() { return this.#watch?.active === true }

  // Waits until no user input for quietMs. True: idle, and later acts count only newer events.
  // False: no watch, lost hooks (helper restarted or safety timer) or still busy at timeoutMs.
  async userIdle({ quietMs = USER_QUIET_MS, timeoutMs = 20_000, signal, delay = sleep } = {}) {
    const watch = this.#watch
    if (!watch) return false
    const start = this.#now()
    const busy = () => { this.#unsettled = true; return false }
    for (;;) {
      signal?.throwIfAborted()
      // A new helper has no hooks: never start one just to ask.
      if (!this.#host?.usable || !this.#host.running || this.#host.pid !== watch.pid) return busy()
      let s
      try { s = await this.#hooks({}, signal) } catch (err) { if (signal?.aborted) throw abortError(); return busy() }
      if (s.armed !== true || s.token !== watch.token || !Number.isFinite(s.quietMs) || !Number.isSafeInteger(s.count)) return busy()
      const quiet = watch.strictSince == null ? s.quietMs : Math.min(s.quietMs, this.#now() - watch.strictSince)
      if (quiet >= quietMs) {
        watch.epoch = s.count; watch.active = false; watch.strictSince = null; this.#unsettled = false
        return true
      }
      if (this.#now() - start >= timeoutMs) return busy()
      await delay(Math.min(250, Math.max(50, quietMs - quiet)), undefined, { signal })
    }
  }

  // Never starts a new helper just to disarm: a lost helper took its hooks with it.
  async unwatchUser() {
    const watch = this.#watch
    if (!watch) return
    this.#watch = null
    try { watch.off?.() } catch { /* listener already gone */ }
    if (!this.#host?.usable || this.#host.pid !== watch.pid || !this.#host.running) return
    try { await this.#hooks({ on:false }) } catch { /* the helper switches hooks off by itself (GlideHooks.AutoOffMs) */ }
  }

  async listDisplays({signal} = {}) {
    const result = await this.#desktop({op:'list'},signal)
    if (!Array.isArray(result.displays) || !within(result.displays.length,1,64)) throw Error('No usable Windows displays.')
    const displays = result.displays.map(display)
    if (!displays.some(d => d.primary) || new Set(displays.map(d => d.id)).size !== displays.length)
      throw Error('Invalid Windows display configuration.')
    return displays
  }

  // Runs fn while this chat holds the shared desktop lock (a whole batch: runBatch). Without a lock it just runs.
  exclusive(fn, { signal } = {}) {
    return this.#lock ? this.#lock.run(fn, { signal, owner:this }) : fn()
  }

  capture(options = {}) {
    return this.exclusive(() => this.#capture(options), { signal:options.signal })
  }

  async #capture({ displayId, region, format = 'jpeg', signal, confirmation, fps = 1, probe = false, frames, intervalMs:every, elements = false } = {}) {
    if (displayId != null && !validId(displayId)) throw Error('Invalid display ID.')
    if (format !== 'jpeg' && format !== 'png') throw Error('Invalid image format.')
    const series = frames != null || every != null
    if (typeof elements !== 'boolean' || elements && (series || confirmation != null || probe === true))
      throw Error('A control list comes only with a single new screenshot, not with a series or a check of a change.')
    if (series && (!within(frames,2,6) || !within(every,250,2000) || frames*every > 6000 || confirmation != null || probe === true))
      throw Error('A capture series needs frames 2-6 and intervalMs 250-2000, at most 6 seconds in total.')
    if (this.#busy) throw Error('Another desktop operation is in progress.')
    if (probe === true) {
      const r = crop(region, DESKTOP_PROBE_EDGE)
      if (r.x || r.y || !validId(displayId) || confirmation != null) throw Error('Invalid desktop check area.')
      // Diagnostic evidence must never mint, replace, or consume an action anchor.
      // format: PowerShell passes a missing string as "", which Desktop.cs refuses.
      const result = await this.#desktop({op:'capture',displayId,region:r,probe:true,format:'jpeg'},signal)
      if (signal?.aborted) throw abortError()
      if (result.width!==r.width || result.height!==r.height) throw Error('Invalid desktop check dimensions.')
      return {width:r.width,height:r.height}
    }
    const baseline = confirmation ? this.#frame(confirmation,signal) : null
    const requested = { displayId:displayId ?? baseline?.displayId ?? null, region:region==null ? null : crop(region), format }
    const waitMs = confirmation?.waitForChangeMs ?? 0
    if (![0.25,0.5,1,2].includes(fps) || (waitMs !== 0 && !within(waitMs,100,2500))) {
      throw Error('Invalid capture timing.')
    }
    const intervalMs = 1000 / fps
    if (baseline) {
      const r = baseline.region
      const full = !r.x && !r.y && r.width===baseline.display.width && r.height===baseline.display.height
      if (!requested.region && !full) requested.region = r
      if (requested.displayId !== baseline.displayId ||
          waitMs && requested.region && Object.keys(r).some(k=>r[k]!==requested.region[k])) {
        throw Error('Observation must use the same display and wait for change in the original region.')
      }
    }
    this.#clicked = this.#edit = this.#latest = null
    // One short-lived native process may sample under the original anchor.
    // Intermediate images never leave that process, even on Stop/steering.
    const result = await this.#desktop(baseline ?
      { op:'observe', ...requested, frame:baseline, maxAge:FRAME_MS, waitMs, intervalMs } :
      series ? { op:'series', ...requested, frames, intervalMs:every } : { op:'capture', ...requested, ...(elements ? {elements:true} : {}) }, signal)
    if (signal?.aborted) throw abortError()
    const raw = baseline ? result.snapshot : series ? result.frame : result
    if (!raw) throw Error('Missing Windows screenshot.')
    const next = parseFrame(raw, requested, this.#now())
    // Earlier frames come back as one JPEG grid. It is evidence only: it has no
    // nonce and never becomes #latest, so it cannot authorize input.
    const grid = series ? motionGrid(result.grid, frames, every) : null
    const listed = elements ? elementList(raw, next) : null
    let observation
    if (baseline) {
      const {samples,elapsedMs} = result
      if (!within(samples,1,1+Math.floor(waitMs/intervalMs)) || !within(elapsedMs,intervalMs*(samples-1),20000) ||
          next.at<baseline.at || next.foreground!==baseline.foreground || next.displayState!==baseline.displayState ||
          next.desktopState!==baseline.desktopState || next.cursor.x!==baseline.cursor.x || next.cursor.y!==baseline.cursor.y ||
          JSON.stringify(next.display)!==JSON.stringify(baseline.display)) {
        throw Error('The desktop, pointer or focus changed during verification. No image was returned.')
      }
      const comparable = next.width===baseline.width && next.height===baseline.height &&
        JSON.stringify(next.region)===JSON.stringify(baseline.region) &&
        JSON.stringify(next.excludedRegions)===JSON.stringify(baseline.excludedRegions)
      const change = !comparable ? 'not-comparable' : next.hash===baseline.hash ? 'unchanged' : 'changed'
      observation = {change,samples,elapsedMs}
    }
    this.#latest = next
    return { ...structuredClone(next), ...(observation?{observation}:{}), dataUrl:'data:' + raw.mime + ';base64,' + raw.data,
      ...(within(raw.encodeMs,0,60_000)?{encodeMs:raw.encodeMs}:{}), ...(grid?{grid}:{}), ...listed }
  }

  #frame(frame, signal) {
    if (signal?.aborted) throw abortError()
    const f = this.#latest
    const age = this.#now() - f?.at
    if (!f || !frame || age < 0 || age > FRAME_MS || f.nonce !== frame.nonce) {
      throw Object.assign(Error('A fresh, unused capture is required before input.'), {code:'frame-stale',effect:'none'})
    }
    return f
  }

  async inspect({frame, signal, guard}) {
    const f = this.#frame(frame,signal)
    const editable = guard==='editableFocused'
    if (editable && (!f.pointedTarget || !f.focusOutsideAssistant ||
        this.#clicked?.x!==f.cursor.x || this.#clicked?.y!==f.cursor.y)) {
      throw Error('Click the intended field before checking it.')
    }
    const result = await this.#desktop({ op:'inspect', frame:f, maxAge:FRAME_MS, editable },signal)
    if (signal?.aborted) throw abortError()
    const keys = ['desktopStable','displayStable','windowStable','cursorStable','focusOutsideAssistant']
    if (keys.some(k=>typeof result[k] !== 'boolean')) throw Error('Windows could not verify the desktop.')
    if (editable) {
      if (keys.some(k=>!result[k]) || typeof result.editableFocused!=='boolean')
        throw Error('Cannot verify the clicked field. Check focus and capture again.')
      if (result.editableFocused) {
        if (typeof result.editableStamp!=='string' || !/^[a-f0-9]{64}$/.test(result.editableStamp) ||
            (this.#edit && this.#edit!==result.editableStamp)) throw Error('The clicked edit control could not be verified.')
        this.#edit = result.editableStamp
      }
      keys.push('editableFocused')
    }
    return Object.fromEntries(keys.map(k=>[k,result[k]]))
  }

  // Puts the user's pointer scheme back. It never waits for #busy: Stop must be able
  // to restore while an input process is being killed. Idempotent; without a set
  // pointer or a marker it does nothing and starts no process.
  // The marker is shared by every chat of the profile: a marker-only repair (this instance did not set the pointer)
  // never runs while another chat holds the desktop lock, because that chat's batch may be showing the agent pointer.
  #othersBatch() { const owner = this.#lock?.owner; return owner != null && owner !== this }
  restoreCursor() {
    if (this.#restoring) return this.#restoring
    if (!this.#cursor && (!this.#marked() || this.#othersBatch())) return Promise.resolve(false)
    this.#cursor = false
    const restoring = this.#run({ input:restoreCursorScript, timeoutMs:5000 }).then(out => {
      if (!out.startsWith('Exit code: 0\n')) throw Error('Could not restore the mouse pointer.')
      this.#unmark()
      return true
    }).finally(() => { if (this.#restoring === restoring) this.#restoring = null })
    return this.#restoring = restoring
  }

  // For app quit: synchronous, at most 3 seconds.
  restoreCursorSync() {
    if (!this.#cursor && (!this.#marked() || this.#othersBatch())) return false
    this.#cursor = false
    if (this.#platform !== 'win32') return false
    this.#execSync(powershell, [...hostArgs,'-Command',runCommand], { input:restoreCursorScript, timeout:3000,
      windowsHide:true, env:childEnv(), stdio:['pipe','pipe','ignore'] })
    this.#unmark()
    return true
  }

  #marked() { return Boolean(this.#marker) && existsSync(this.#marker) }
  #unmark() { if (this.#marker) rmSync(this.#marker, { force:true }) }
  // The marker is written before the pointer changes, so a crash is repaired at the next start.
  #mark() {
    if (!this.#marker) return false
    try { writeFileSync(this.#marker, JSON.stringify({ at:this.#now() })); return true } catch { return false }
  }

  async act({ action, frame, signal, batch = false }) {
    // A restore that is still running must finish before a new batch sets the pointer again.
    if (this.#restoring) await this.#restoring.catch(() => {})
    const f = this.#frame(frame,signal)
    const a = normalize(action, f)
    if (batch && (a.kind === 'type' || a.kind === 'key') && !f.pointedTarget)
      throw Error('Click the intended target before typing or pressing keys in a batch.')
    if (this.#busy) throw Error('Another desktop operation is in progress.')
    this.#latest = null
    // #11: the helper re-checks the same watch right before every SendInput.
    const watch = batch === true ? this.#watch : null
    if (watch?.active) throw userActiveError()
    const keyboard = a.kind==='type' || a.kind==='key'
    const verify = keyboard && this.#edit ? {editable:true,expectedEdit:this.#edit} : {}
    if (!keyboard) this.#clicked = this.#edit = null
    // The first input of a batch shows the agent pointer until the batch ends.
    const agentCursor = batch === true && !this.#cursor && this.#mark()
    if (agentCursor) this.#cursor = true
    const result = await this.#desktop({ op:'act', frame:f, maxAge:FRAME_MS, batch:batch===true, action:a, ...verify,
      ...(agentCursor ? {agentCursor:true} : {}), ...(watch ? {watchToken:watch.token,userEpoch:watch.epoch} : {}) }, signal)
    if (signal?.aborted) throw abortError()
    if (result.sent !== true) throw Error('Windows did not confirm input; capture again before retrying.')
    const message = a.kind + ' sent to Windows.'
    if (!batch) return message + ' Capture again to check the result.'
    // A sent gesture with no verified anchor cannot safely continue as a batch.
    if (result.reanchored !== true) return { message:message + ' Capture again before any more input.', frame:null }
    if (!opaque(result.foreground,256) || (result.pointedTarget !== '' && !opaque(result.pointedTarget,256)) ||
      typeof result.focusOutsideAssistant !== 'boolean') throw Error('Invalid Windows anchor. Capture again.')
    this.#latest = { ...f, nonce:randomUUID(), foreground:result.foreground, cursor:point(result.cursor),
      focusOutsideAssistant:result.focusOutsideAssistant, pointedTarget:result.pointedTarget }
    if (a.kind==='click') this.#clicked = {x:a.x,y:a.y}
    return { message, frame:structuredClone(this.#latest) }
  }
}
