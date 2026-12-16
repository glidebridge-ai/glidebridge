import {isAbsolute,win32} from 'node:path';
import {lstatSync,realpathSync} from 'node:fs';

const unsafe=()=>Error('Glidebridge needs an existing, local app-data or temporary directory.');
const plainDirectory=info=>info?.isDirectory()&&!info.isSymbolicLink();

function windowsPrefixes(location){
  if(typeof location!=='string'||!/^[A-Za-z]:[\\/]/.test(location))throw unsafe();
  const parts=location.slice(3).split(/[\\/]+/u).filter(Boolean);
  if(parts.some(p=>p==='.'||p==='..'||/[. ]$/u.test(p)||/[\x00-\x1f\x7f<>:"|?*]/u.test(p)))throw unsafe();
  const dirs=[location.slice(0,2)+'\\'];
  for(const part of parts)dirs.push(win32.join(dirs.at(-1),part));
  return dirs;
}

// Call only on an existing, OS-supplied AppData or temp parent, before
// deriving any of our paths. In particular, never normalize an attachment or
// image path here: the storage guards must still reject redirected children.
export function managedRoot(location,{
  platform=process.platform,
  inspect=p=>lstatSync(p,{bigint:true}),
  resolveNative=realpathSync.native
}={}){
  if(platform!=='win32'){
    if(typeof location!=='string'||!isAbsolute(location))throw unsafe();
    const actual=resolveNative(location);
    // On POSIX the OS may itself name a symlink such as /var → /private/var.
    if(typeof actual!=='string'||!isAbsolute(actual)||!plainDirectory(inspect(actual)))throw unsafe();
    return actual;
  }

  // lstat each prefix before following an OS path. Windows 8.3 aliases are
  // directories, while junctions/reparse links must not become trusted roots.
  const original=windowsPrefixes(location);
  const entries=original.map(directory=>{
    const info=inspect(directory);
    if(!plainDirectory(info))throw unsafe();
    return info;
  });
  const canonical=windowsPrefixes(resolveNative(original.at(-1)));
  if(original.length!==canonical.length||
    win32.relative(original[0],canonical[0])!=='')throw unsafe();
  for(const [i,directory] of canonical.entries()){
    if(directory===original[i])continue;
    // An alias or different case is accepted only if the filesystem actually
    // resolved it to the same directory, not merely an equal-looking string.
    const actual=inspect(directory);
    const expected=entries[i];
    if(!plainDirectory(actual)||typeof expected.ino!=='bigint'||expected.ino===0n||
      actual.ino!==expected.ino||actual.dev!==expected.dev)throw unsafe();
  }
  return canonical.at(-1);
}
