import {spawn} from 'node:child_process'

const HELLO = Buffer.from('GBSTT01\n')
const decoder = new TextDecoder('utf-8', {fatal: true})
const script = `$ErrorActionPreference='Stop'
try {
  Add-Type -LiteralPath $env:GLIDE_DECODER_SOURCE
  [Environment]::CurrentDirectory = $env:GLIDE_SPEECH_ASSETS
  [GlideDecoder]::Run($env:GLIDE_LANGUAGE,$env:GLIDE_STRATEGY,$env:GLIDE_THREADS,$env:GLIDE_MODEL)
} catch { exit 1 }`

export function readTranscript(bytes) {
  const value = decoder.decode(bytes).replace(/\s+/g, ' ').trim()
  return value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value) &&
    /[\p{L}\p{N}]/u.test(value) && !/^[\[(*♪].*[\])♪*]$/u.test(value) ? value : ''
}

const fault = (code='helper') => Object.assign(new Error('Local speech decoder stopped.'), {code})

// One pipe and one child per activation. A single outstanding request avoids
// ambiguity if the child dies part-way through a result. No retry of audio.
// strategy ('beam' or 'greedy') and threads (1-8) are checked again by Decoder.cs.
// model: '' = bundled base; else the full path of the verified large-v3-turbo file (Decoder.cs checks the name).
export function openDecoder({launch=spawn, host, source, cwd, culture, env, signal, strategy='beam', threads=4, model='',
  onFailure=()=>{}, bootTimeout=30000, decodeTimeout=60000}) {
  return new Promise((ready, reject) => {
    if (signal.aborted) return reject(fault('aborted'))
    const child = launch(host, ['-NoLogo','-NoProfile','-NonInteractive','-Command',script], {
      cwd, windowsHide: true, stdio:['pipe','pipe','ignore'],
      env:{...env,GLIDE_DECODER_SOURCE:source,GLIDE_SPEECH_ASSETS:cwd,GLIDE_LANGUAGE:culture,GLIDE_STRATEGY:strategy,GLIDE_THREADS:String(threads),GLIDE_MODEL:model}
    })
    let active=false, ended=false, pending=null, incoming=Buffer.alloc(0)
    let timer = setTimeout(() => close(fault()), bootTimeout)
    const abort = () => close(fault('aborted'))
    function close(error) {
      if (ended) return
      ended=true
      clearTimeout(timer)
      signal.removeEventListener('abort',abort)
      incoming.fill(0)
      child.kill()
      if (!active) reject(error)
      else if (pending) pending.reject(error)
      else if (!signal.aborted) onFailure(error)
      pending=null
    }
    function decode(pcm) {
      if (ended || pending || !Buffer.isBuffer(pcm) || !pcm.length || pcm.length>640000 || pcm.length%2)
        return Promise.reject(fault())
      return new Promise((resolve,reject) => {
        pending={resolve,reject}
        timer=setTimeout(() => close(fault()), decodeTimeout)
        const packet=Buffer.alloc(4+pcm.length)
        packet.writeUInt32LE(pcm.length)
        pcm.copy(packet,4)
        try { child.stdin.write(packet,error => { packet.fill(0); if(error) close(fault()) }) }
        catch { packet.fill(0); close(fault()) }
      })
    }
    signal.addEventListener('abort',abort,{once:true})
    for(const stream of [child,child.stdin,child.stdout]) stream.on('error',() => close(fault()))
    child.on('close',status => close(fault((status>>>0)===0xc000001d?'cpu':(status>>>0)===0xc0000135?'runtime':'helper')))
    child.stdout.on('data',data => {
      if (ended) return
      try {
        if (incoming.length+data.length>12004 || (active&&!pending)) return close(fault())
        incoming=Buffer.concat([incoming,data])
        if (!active) {
          if (incoming.length<HELLO.length) return
          if (!incoming.equals(HELLO)) return close(fault())
          incoming=Buffer.alloc(0)
          clearTimeout(timer)
          active=true
          return ready({decode})
        }
        if (incoming.length<4) return
        const size=incoming.readUInt32LE()
        if (size>12000 || incoming.length>size+4) return close(fault())
        if (incoming.length<size+4) return
        const text=readTranscript(incoming.subarray(4))
        incoming.fill(0)
        incoming=Buffer.alloc(0)
        clearTimeout(timer)
        pending.resolve(text)
        pending=null
      } catch { close(fault()) }
    })
    if(signal.aborted) abort()
  })
}
