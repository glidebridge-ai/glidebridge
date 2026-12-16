import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as nextTick} from 'node:timers/promises'
import {checkDesktop,DESKTOP_CHECK_MESSAGES} from '../app/device-desktop.mjs'

const primary = {id:'display-2',primary:true,width:2880,height:1620}
const secondary = {id:'display-1',primary:false,width:1920,height:1080,left:-1920}
const unexpected = () => assert.fail('Unexpected native work')
const fixtures = () => ({
  listDisplays:async()=>[secondary,primary],
  capture:async({region})=>({width:region.width,height:region.height})
})

test('desktop check is a single primary crop; only count, sample dimensions and duration reach UI',async()=>{
  let checks=0,startSignal,at=10
  const parent=new AbortController()
  const windows = {
    async listDisplays({signal}) {
      assert.equal(++checks,1)
      assert.equal(signal.aborted,false)
      startSignal=signal
      return [secondary,{...primary,name:'private monitor label'},{
        id:'display-3',primary:false,width:400,height:300
      }]
    },
    async capture({signal,...request}) {
      assert.equal(++checks,2)
      assert.equal(signal,startSignal)
      assert.deepEqual(request,{region:{x:0,y:0,width:32,height:32},displayId:primary.id,probe:true})
      at=12.6
      return {width:32,height:32,nonce:'must not cross',dataUrl:'phantom',hash:'no',foreground:'private'}
    },
    act:unexpected, shell:unexpected, inspect:unexpected
  }
  const result=await checkDesktop({windows,signal:parent.signal,now:()=>at})
  assert.deepEqual(result,{state:'pass',displays:3,width:32,height:32,ms:3})
  assert.equal(checks,2)
  assert.equal(parent.signal.aborted,false)
})

test('never widens a sample when a display is smaller, and never switches to another display',async()=>{
  const results=[]
  const windows={
    listDisplays:async()=>[secondary,{...primary,width:18,height:19}],
    capture:async request=>{
      results.push(request)
      return {width:18,height:19}
    }
  }
  const {ms,...result}=await checkDesktop({windows})
  assert.equal(Number.isSafeInteger(ms),true)
  assert.deepEqual(result,{state:'pass',displays:2,width:18,height:19})
  assert.equal(results.length,1)
  assert.deepEqual(results[0].region,{x:0,y:0,width:18,height:19})
  assert.equal(results[0].displayId,primary.id)
})

test('demo is explicitly simulated and already stopped requests never start a native job',async()=>{
  const windows={listDisplays:unexpected,capture:unexpected}
  assert.deepEqual(await checkDesktop({windows,demo:true}),{
    state:'pass',simulated:true,displays:2,width:32,height:32,ms:0
  })
  const signal=AbortSignal.abort(Error('must not forward private abort reason'))
  for(const demo of [false,true]) {
    const result=await checkDesktop({windows,signal,demo})
    assert.deepEqual(result,{state:'error',message:'Desktop check stopped.',ms:result.ms})
    assert.equal(Number.isSafeInteger(result.ms),true)
  }
})

test('the primary and sampled dimensions must be valid and exact; no display ID is reported',async()=>{
  for (const displays of [null,[],[secondary],[primary,{...primary,id:'display-9'}],
    [{...primary,id:'\\private\\display'}],[{...primary,width:NaN}],[{...primary,width:100_000}],
    Array.from({length:65},()=>primary)]) {
    const actual=await checkDesktop({windows:{listDisplays:async()=>displays,capture:unexpected}})
    assert.equal(actual.state,'error')
    assert.match(actual.message,/display list/)
  }
  for (const result of [null,[],{width:31,height:32},{width:32,height:'32'},{width:2880,height:1620},
    {width:32,height:Infinity}]) {
    const actual=await checkDesktop({windows:{...fixtures(),capture:async()=>result}})
    assert.equal(actual.state,'error')
    assert.match(actual.message,/test area/)
  }
})

test('native error details never reach the check result, whether from listing or capture',async()=>{
  assert.equal(Object.isFrozen(DESKTOP_CHECK_MESSAGES),true)
  assert.equal(DESKTOP_CHECK_MESSAGES.length,4)
  const privateFailure=new Error('Very private failure naming owner and C:\\source\\project with bearer abc')
  for (const [name,message] of [['listDisplays',/display list/],['capture',/test area/]]) {
    const windows={...fixtures(),[name]:async()=>{throw privateFailure}}
    const result=await checkDesktop({windows})
    assert.equal(result.state,'error')
    assert.match(result.message,message)
    assert.ok(DESKTOP_CHECK_MESSAGES.includes(result.message))
    assert.deepEqual(Object.keys(result).sort(),['message','ms','state'])
    assert.doesNotMatch(JSON.stringify(result),/private|bearer|source/)
  }
})

test('timeout aborts stalled enumeration and its late response does not trigger capture',async()=>{
  let late,signals=[],captures=0
  const deferred=new Promise(resolve=>{late=resolve})
  const pending=checkDesktop({
    windows:{
      async listDisplays({signal}) {signals.push(signal); return deferred},
      async capture(){captures++;return {width:32,height:32}}
    },timeoutMs:30
  })
  assert.equal(signals.length,1)
  const result=await pending
  assert.equal(result.state,'error')
  assert.match(result.message,/timed out/)
  assert.equal(signals[0].aborted,true)
  late([primary])
  await nextTick()
  assert.equal(captures,0)
})

test('capture shares the enumeration timeout and its late reject is harmless',async()=>{
  let late,signal
  const ready=Promise.withResolvers()
  const delayed=new Promise((_,reject)=>{late=reject})
  const pending=checkDesktop({
    windows:{
      async listDisplays(options){signal=options.signal;return [primary]},
      async capture(options){assert.equal(options.signal,signal);ready.resolve();return delayed}
    },timeoutMs:30
  })
  await ready.promise
  const result=await pending
  assert.equal(result.state,'error')
  assert.match(result.message,/timed out/)
  assert.equal(signal.aborted,true)
  late(Error('must not leak or become unhandled'))
  await nextTick()
})

test('caller abort wins during an in-flight capture; a subsequent attempt is independent',async()=>{
  const controller=new AbortController()
  const ready=Promise.withResolvers(), delayed=Promise.withResolvers()
  const windows={
    ...fixtures(),async capture({signal}){ready.resolve(signal);return delayed.promise}
  }
  const running=checkDesktop({windows,signal:controller.signal})
  const signal=await ready.promise
  controller.abort(Error('must not leak private reason'))
  const result=await running
  assert.equal(signal.aborted,true)
  assert.equal(result.state,'error')
  assert.equal(result.message,'Desktop check stopped.')
  delayed.resolve({width:32,height:32})
  await nextTick()
  assert.equal((await checkDesktop({windows:fixtures()})).state,'pass')
  assert.equal(result.state,'error')
})

test('a just-completed sample cannot outlive an abort in the same turn',async()=>{
  const controller=new AbortController()
  const result=await checkDesktop({signal:controller.signal,windows:{
    ...fixtures(),async capture(){controller.abort();return {width:32,height:32}}
  }})
  assert.equal(result.state,'error')
  assert.equal(result.message,'Desktop check stopped.')
})

test('a wall-clock deadline cannot be bypassed by a helper resolving before the timer callback runs',async()=>{
  let now=10,captured=0
  const result=await checkDesktop({now:()=>now,timeoutMs:1000,windows:{
    async listDisplays(){now=3010;return [primary]},
    async capture(){captured++;return {width:32,height:32}}
  }})
  assert.equal(result.state,'error')
  assert.match(result.message,/timed out/)
  assert.equal(captured,0)
  assert.equal(result.ms,3000)
})
