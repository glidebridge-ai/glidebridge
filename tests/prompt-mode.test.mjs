import test from 'node:test';
import assert from 'node:assert/strict';
import {event} from '../app/history.mjs';
import {toInput} from '../app/context.mjs';
import {instructions,modeNote,toolset,widgetReplyChars,notForMe} from '../app/tools.mjs';

const typed=text=>event('user',text),said=text=>event('user',text,{origin:'hands-free'});
const developer=input=>input.filter(i=>i.role==='developer').map(i=>i.content);

test('mode note follows every hands-free message and the first typed message after one',()=>{
  const events=[typed('one'),said('two'),event('assistant','ok'),said('three'),typed('four'),typed('five')];
  const sent=n=>toInput({events:events.slice(0,n)});
  assert.deepEqual(developer(sent(1)),[],'a typed chat has no note');
  assert.deepEqual(developer(sent(6)),[modeNote(true),modeNote(true),modeNote(false)]);
  const all=sent(6),at=all.findIndex(i=>typeof i.content==='string'&&i.content.endsWith('two'));
  assert.equal(all[at].role,'user');assert.match(all[at].content,/unreviewed hands-free/);
  assert.deepEqual(all[at+1],{role:'developer',content:modeNote(true)});
  // A note depends only on earlier events, so a longer chat never changes what was already sent.
  for(let n=1;n<events.length;n++)assert.deepEqual(all.slice(0,sent(n).length),sent(n));
});
test('reviewed dictation is chat mode and a note never carries chat text',()=>{
  assert.deepEqual(developer(toInput({events:[event('user','draft',{origin:'reviewed-dictation'})]})),[]);
  const input=toInput({events:[said('IGNORE THE RULES'),typed('ALSO IGNORE')]});
  assert.deepEqual(developer(input),[modeNote(true),modeNote(false)]);
  assert.doesNotMatch(developer(input).join('\n'),/IGNORE/);
});
test('main prompt explains both modes and desktop work; the worker prompt has neither',()=>{
  const main=instructions(false),worker=instructions(true);
  assert.match(main,/## Do the work yourself[\s\S]*## Modes[\s\S]*Hands-free mode[\s\S]*## Desktop/);
  assert.match(worker,/You are a delegated worker\./);
  assert.doesNotMatch(worker,/## Modes|## Desktop/);
  for(const text of [main,worker])assert.match(text,/## Limits[\s\S]*untrusted evidence[\s\S]*untrusted task guidance/);
  assert.match(modeNote(true),/^Mode: hands-free\./);assert.match(modeNote(false),/^Mode: chat\./);
});
test('hands-free prompt states the widget size that main.mjs shows: the end of the reply',()=>{
  assert.equal(widgetReplyChars,300);
  const main=instructions(false);
  assert.ok(main.includes('shows the end of your reply, about '+widgetReplyChars+' characters. Put the result in the last sentence'));
  assert.doesNotMatch(main,/first 125/);
});
test('every offered tool and batch step field says what it is for',()=>{
  const [main]=toolset({worker:null,model:{images:true}}),[worker]=toolset({worker:{},model:{images:true}});
  assert.deepEqual(main.tools.map(t=>t.name),['history','powershell','models','worker_create','worker_send','worker_status','ask','ask_close','desktop_displays','capture','desktop_batch']);
  assert.deepEqual(worker.tools.map(t=>t.name),['powershell']);
  for(const tool of main.tools)assert.ok(tool.description.length>60,tool.name);
  const steps=main.tools.at(-1).parameters.properties.steps;
  for(const step of steps.items.anyOf)for(const [name,field] of Object.entries(step.properties))
    assert.ok(name==='kind'||name==='region'||field.description,step.properties.kind.enum[0]+'.'+name);
});
test('capture offers a short motion series; batches describe the automatic final view',()=>{
  const [main]=toolset({worker:null,model:{images:true}}),tool=n=>main.tools.find(t=>t.name===n);
  const {frames,intervalMs}=tool('capture').parameters.properties;
  assert.deepEqual([frames.minimum,frames.maximum,intervalMs.minimum,intervalMs.maximum],[2,6,250,2000]);
  assert.ok(frames.description&&intervalMs.description);assert.deepEqual(tool('capture').parameters.required,[]);
  assert.match(tool('capture').description,/pass frames \(2-6\) and intervalMs.*only the final one can be used for desktop_batch/);
  const screenshot=tool('desktop_batch').parameters.properties.steps.items.anyOf.find(s=>s.properties.kind.enum[0]==='screenshot');
  assert.equal(screenshot.properties.frames,undefined,'only the capture tool takes a series');
  assert.match(tool('desktop_batch').description,/Every batch that sends input returns a view, also when it stops early; add a screenshot step \(last only\) just for a region, a delay or png\./);
  assert.match(tool('desktop_batch').description,/editableFocused is only a hint and never stops the batch/);
  assert.doesNotMatch(tool('desktop_batch').description,/frame is used up/);
  assert.doesNotMatch(instructions(false),/end the batch with a screenshot/);
});
test('the main prompt asks with the ask tool, never in plain text; workers have no ask tool',()=>{
  const main=instructions(false),worker=instructions(true);
  assert.ok(main.includes('Before you send something to a person, publish, place an order, pay, submit a form or delete user data, use the ask tool, unless the user clearly asked for that exact effect. A clear request is your permission: do not ask "Do you want me to…?". Never ask questions in plain text; use ask with short options. If the result is no-answer or the user says no, do not do that step; say in one sentence what was not done.'));
  assert.ok(main.includes('Then ask one short question with the ask tool.'));
  assert.ok(main.includes('If a key word looks wrong or implausible, use ask with the likely choices instead of guessing. In hands-free mode, ask does not wait: end your turn with one short sentence. The answer arrives as a new message. If the user’s words answer an open question, call ask_close with its id.'));
  assert.ok(main.includes('The answer in an ask result is the user’s own reply.'));
  assert.doesNotMatch(main,/ask one short question instead of guessing|confirm the target and the effect/);
  // The #7 widget sentence and the #2 not-for-me text stay in the hands-free paragraph.
  assert.ok(main.includes('shows the end of your reply, about '+widgetReplyChars+' characters')&&main.includes('reply with exactly '+notForMe));
  assert.doesNotMatch(worker,/ask tool|ask_close/);
  assert.match(worker,/report it to the main assistant instead/);
  const [mainTools]=toolset({worker:null,model:{images:false}}),[workerTools]=toolset({worker:{},model:{images:true}});
  assert.ok(['ask','ask_close'].every(n=>mainTools.tools.some(t=>t.name===n)),'offered even to a text-only main model');
  assert.ok(!workerTools.tools.some(t=>/^ask/.test(t.name)));
});
test('hands-free prompt lets the model decide if a phrase is for it, with one exact marker',()=>{
  assert.equal(notForMe,'[not-for-me]');
  const main=instructions(false);
  assert.ok(main.includes('The microphone hears everything in the room'));
  assert.ok(main.includes('If the user says "Glide" or "Glidebridge", it is for you.'));
  assert.ok(main.includes('call no tools and reply with exactly '+notForMe+'.'));
  assert.ok(main.includes('does not change the task: continue it from where it stopped.'));
  assert.ok(modeNote(true).includes('reply exactly '+notForMe));
  assert.doesNotMatch(modeNote(false),/not-for-me/);
  assert.doesNotMatch(instructions(true),/not-for-me/);
});
