import fs from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';

const validName = s => /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s) && s.length <= 64;
const unsafe = /[\p{Cc}\p{Cf}]/u;
function local(p) {
  if (typeof p !== 'string' || unsafe.test(p) || !path.isAbsolute(p) ||
      /^(?:\\|\/){2}/.test(p) || p.split(path.sep).includes('..')) return false;
  if (process.platform === 'win32' && (!/^[a-z]:[\\/]/i.test(p) ||
      /:/.test(p.slice(2)) || p.split(/[\\/]/).some(x=>/[. ]$/.test(x)))) return false;
  return path.resolve(p) !== path.parse(p).root;
}

// Deliberately small scalar subset. No tags, anchors, evaluation or tool grants.
function parse(text, name) {
  const lines = text.replace(/\r\n/g,'\n').split('\n');
  const end = lines.indexOf('---', 1);
  if (lines[0] !== '---' || end < 2 || end > 256) return;
  const fields = new Map();
  for (let i=1; i<end; i++) {
    if (!lines[i].trim() || /^\s*#/.test(lines[i])) continue;
    const m = /^([\w-]+):(?: +(.*))?$/.exec(lines[i]);
    if (!m || fields.has(m[1])) return;
    let value = (m[2] || '').trim();
    const nested = [];
    while (i+1<end && /^( |$)/.test(lines[i+1])) nested.push(lines[++i].trim());
    if (['name','description'].includes(m[1])) {
      if (/^[|>][-+]?$/.test(value)) value = nested.join(' ');
      else {
        if (nested.some(Boolean)) return;
        if (value.startsWith('"')) value = JSON.parse(value);
        else if (/^'(?:[^']|'')*'$/.test(value)) value = value.slice(1,-1).replaceAll("''","'");
        else if (/^[!&*'[{#]|:\s/.test(value)) return;
        else value = value.replace(/ +#.*/, '');
      }
      if (unsafe.test(value)) return;
      value = value.trim().replace(/ +/g,' ');
    }
    fields.set(m[1],value);
  }
  const description = fields.get('description');
  if (fields.get('name') !== name || !description || description.length>1024) return;
  const body = lines.slice(end+1).join('\n').trim();
  if (!body || Buffer.byteLength(body)>16384 || body.includes('\0')) return;
  return {name,description,body};
}

async function roots({cwd,home,configured}) {
  const out = [];
  async function add(base,scope,sub='') {
    if (!local(base)) return;
    const source = path.resolve(base,sub);
    // Refuse redirected collection roots (including junctions in ancestors).
    try {
      let ancestor=path.parse(source).root;
      for (const segment of source.slice(ancestor.length).split(path.sep)) {
        ancestor=path.join(ancestor,segment);
        if (!(await fs.lstat(ancestor)).isDirectory()) return;
      }
      if (path.relative(source,await fs.realpath(source)) !== '') return;
      out.push({source,scope,canonical:sub==='.agents/skills'});
    } catch { /* missing or inaccessible */ }
  }
  await add(cwd,'project','.agents/skills');
  for (const dir of (Array.isArray(configured)?configured:[configured]).slice(0,8))
    await add(dir,'configured');
  await add(home,'user','.agents/skills');
  await add(home,'user','.config/agents/skills');
  return out;
}

async function readEntry(root,name,collections) {
  let dir = path.join(root.source,name);
  if ((await fs.lstat(dir)).isSymbolicLink()) {
    let link = await fs.readlink(dir);
    if (process.platform==='win32' && /^\\\\\?\\[a-z]:\\/i.test(link)) link=link.slice(4);
    if (unsafe.test(link) || /^(?:\\|\/){2}/.test(link)) return;
    dir = path.resolve(root.source,link);
    if (!collections.some(r=>(r===root || r.canonical) && path.join(r.source,name)===dir)) return;
  }
  if (!(await fs.lstat(dir)).isDirectory()) return;
  const source = path.join(dir,'SKILL.md');
  const before = await fs.lstat(source,{bigint:true});
  if (!before.isFile() || before.nlink!==1n || before.size>24576n ||
      path.relative(source,await fs.realpath(source))!=='') return;
  const file = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW||0) | (constants.O_NONBLOCK||0));
  try {
    const st = await file.stat({bigint:true});
    if (!st.isFile() || st.ino!==before.ino || st.dev!==before.dev || st.nlink!==1n ||
        path.relative(source,await fs.realpath(source))!=='') return;
    const buf=Buffer.alloc(24577);
    let n=0;
    while (n<buf.length) {
      const {bytesRead}=await file.read(buf,n,buf.length-n,n);
      if (!bytesRead) break;
      n+=bytesRead;
    }
    if (n===buf.length) return;
    const data=buf.subarray(0,n);
    const skill=parse(new TextDecoder('utf-8',{fatal:true}).decode(data),name);
    if (!skill) return;
    const id=createHash('sha256').update(JSON.stringify([root.scope,source])).update(data).digest('hex');
    return {...skill,id,scope:root.scope,source};
  } finally { await file.close(); }
}

async function scan(options) {
  const collections=await roots(options);
  const found=new Map();
  for (const root of collections) {
    let count=0;
    try {
      for await (const entry of await fs.opendir(root.source)) {
        if (++count>256) break;
        if (!validName(entry.name) || found.has(entry.name)) continue;
        try {
          const skill=await readEntry(root,entry.name,collections);
          if (skill) found.set(skill.name,skill);
          if (found.size>=128) return [...found.values()];
        } catch { /* malformed or inaccessible entry */ }
      }
    } catch { /* collection removed */ }
  }
  return [...found.values()];
}
export async function discoverSkills(options) {
  return (await scan(options)).map(({body,...info})=>info).sort((a,b)=>a.name.localeCompare(b.name));
}
export async function loadSkills(options,ids) {
  if (!Array.isArray(ids) || ids.length>5 || new Set(ids).size!==ids.length ||
      Array.from(ids).some(id=>typeof id!=='string'||!/^[0-9a-f]{64}$/.test(id)))
    throw Error('Select up to five distinct skills.');
  if (!ids.length) return [];
  const skills=await scan(options);
  return ids.map(id=>{
    const skill=skills.find(s=>s.id===id);
    if (!skill) throw Error('Skill changed or unavailable. Refresh and select it again.');
    return skill;
  });
}
