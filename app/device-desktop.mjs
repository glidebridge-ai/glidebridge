import {DESKTOP_PROBE_EDGE} from './windows.mjs'

const TIMEOUT_MS = 10_000
const ABORTED = Symbol('desktop-check-aborted')
const STOPPED = 'Desktop check stopped.'
const TIMEOUT = 'Desktop check timed out. Try again with Windows unlocked and the pointer still.'
const DISPLAYS = 'Could not read the Windows display list. Unlock Windows and try again.'
const CAPTURE = 'Could not capture the test area. Keep the pointer still and move Glidebridge away from the upper-left corner of your main display.'
export const DESKTOP_CHECK_MESSAGES = Object.freeze([STOPPED,TIMEOUT,DISPLAYS,CAPTURE])

const between = (n,min,max) => Number.isSafeInteger(n) && n>=min && n<=max

/**
 * Call only in direct response to the user running the desktop device check.
 * The adapter captures a single tiny local sample. No frame enters chat storage,
 * logs, renderer state, or a request to a provider.
 */
export async function checkDesktop({
  windows, signal, demo=false, now=()=>performance.now(), timeoutMs=TIMEOUT_MS
} = {}) {
  const start = now()
  const elapsed = () => {
    const delta = now()-start
    return Number.isFinite(delta) ? Math.max(0,Math.round(delta)) : 0
  }
  const error = message => ({state:'error',message,ms:elapsed()})
  if (signal?.aborted) return error(STOPPED)
  if (demo === true) return {state:'pass',simulated:true,displays:2,width:DESKTOP_PROBE_EDGE,height:DESKTOP_PROBE_EDGE,ms:0}

  const timeout = new AbortController()
  const limit = signal ? AbortSignal.any([signal,timeout.signal]) : timeout.signal
  const budget = between(timeoutMs,1,TIMEOUT_MS) ? timeoutMs : TIMEOUT_MS
  const timer = setTimeout(() => timeout.abort(),budget)
  const checkDeadline = () => {
    // A blocked event loop can delay the timer even after a device job exits.
    if (!limit.aborted && now()-start>=budget) timeout.abort()
    limit.throwIfAborted()
  }
  let onAbort, failure = DISPLAYS
  const stopped = new Promise(resolve => {
    onAbort = () => resolve(ABORTED)
    limit.addEventListener('abort',onAbort,{once:true})
    if (limit.aborted) onAbort()
  })
  const cancelled = () => error(signal?.aborted ? STOPPED : TIMEOUT)
  try {
    const checked = await Promise.race([stopped,(async () => {
      checkDeadline()
      const displays = await windows.listDisplays({signal:limit})
      checkDeadline()
      if (!Array.isArray(displays) || !between(displays.length,1,64)) throw Error()
      const primary = displays.filter(d=>d?.primary===true)
      const d = primary[0]
      if (primary.length!==1 || typeof d.id!=='string' || !/^display-[0-9]{1,6}$/.test(d.id) ||
          !between(d.width,1,16384) || !between(d.height,1,16384)) throw Error()

      failure = CAPTURE
      const width = Math.min(DESKTOP_PROBE_EDGE,d.width), height = Math.min(DESKTOP_PROBE_EDGE,d.height)
      const result = await windows.capture({displayId:d.id,region:{x:0,y:0,width,height},signal:limit,probe:true})
      checkDeadline()
      if (result?.width!==width || result?.height!==height) throw Error()
      return {displays:displays.length,width,height}
    })()])
    // Ignore even fulfilled results from an adapter that did not stop in time.
    if (checked===ABORTED) return cancelled()
    checkDeadline()
    return {state:'pass',...checked,ms:elapsed()}
  } catch {
    // Never reflect arbitrary native stderr/errors, process/window identities,
    // display metadata, source paths, or caller/timeout reasons back to the UI.
    return limit.aborted ? cancelled() : error(failure)
  } finally {
    clearTimeout(timer)
    limit.removeEventListener('abort',onAbort)
  }
}
