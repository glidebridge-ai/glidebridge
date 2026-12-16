import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {discoverSkills,loadSkills} from '../app/skills.mjs';

async function setup(t) {
  const temp=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'local-skills-'));
  t.after(()=>fs.rm(temp,{recursive:true,force:true}));
  const opts={cwd:path.join(temp,'project'),home:path.join(temp,'home'),configured:path.join(temp,'extra')};
  const project=path.join(opts.cwd,'.agents','skills'), user=path.join(opts.home,'.agents','skills');
  async function put(root,name,body='hello',description='>-\n  short\n  example') {
    const dir=path.join(root,name);
    await fs.mkdir(dir,{recursive:true});
    await fs.writeFile(path.join(dir,'SKILL.md'),"---\nname: "+name+"\ndescription: "+description+"\n---\n"+body);
    return dir;
  }
  return {temp,opts,project,user,put};
}
test('precedence, bounded metadata, selected body only and stale selection',async t=>{
  const {opts,project,user,put}=await setup(t);
  for(const dir of [user,opts.configured,project]) await put(dir,'review',dir);
  await put(user,'other');
  await put(opts.configured,'other');
  const [other,item]=await discoverSkills(opts);
  assert.equal(other.scope,'configured');
  assert.equal(item.scope,'project');
  assert.equal(item.description,'short example');
  assert.ok(!('body' in item));
  assert.equal((await loadSkills(opts,[item.id]))[0].body,project);
  await put(project,'review','changed');
  await assert.rejects(loadSkills(opts,[item.id]),/changed/);
  for (const ids of [['../../file'],[item.id,item.id],{},new Array(6)]) await assert.rejects(loadSkills(opts,ids));
});
test('malformed and out-of-scope entries are ignored',async t=>{
  const {temp,opts,project,put}=await setup(t);
  for (const [i,d] of ['!!malicious','"bad','a\nname: x','a\u202Eb',''].entries())
    await put(project,'bad-'+i,'hello',d);
  await put(project,'big','x'.repeat(16385));
  await put(project,'huge','x'.repeat(32000));
  await put(path.join(project,'nested'),'not-direct');
  await put(temp,'external');
  opts.configured=['.',path.join(temp,'other')+path.sep+'..','//server/share',{},null];
  assert.deepEqual(await discoverSkills(opts),[]);
});
test('accept installed alias but reject escaped directory and redirected file',async t=>{
  const {temp,opts,project,user,put}=await setup(t);
  const safe=await put(user,'good'),bad=await put(temp,'bad');
  await fs.mkdir(project,{recursive:true});
  await fs.symlink(safe,path.join(project,'good'),'junction');
  await fs.symlink(bad,path.join(project,'bad'),'junction');
  await fs.mkdir(path.join(project,'linked'));
  if(process.platform!=='win32')
    await fs.symlink(path.join(await put(temp,'linked'),'SKILL.md'),path.join(project,'linked','SKILL.md'));
  const results=await discoverSkills(opts);
  assert.deepEqual(results.map(x=>x.name),['good']);
  assert.equal(results[0].scope,'project');
});
