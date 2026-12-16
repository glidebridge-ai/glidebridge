// Reproducible per-user NSIS packaging after npm run pack:win. No Wine, admin prompt or post-install process.
// Requires makensis 3.11+ on PATH (or MAKENSIS set to its full path).
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const {NtExecutable,NtExecutableResource}=require('pe-library');
const {Data,Resource}=require('resedit');
const { version, stagePreviews, verifyPackage } = require('./verify-package.cjs');
const folder='dist/win-unpacked';
stagePreviews(process.env.GLIDEBRIDGE_PREVIEWS);
verifyPackage();
const binary=folder+'/Glidebridge.exe';
const input=fs.readFileSync(binary);
const exe=NtExecutable.from(input,{ignoreCert:true});
const res=NtExecutableResource.from(exe);
const group=res.entries.find(i=>i.type===14);
const icon=Data.IconFile.from(fs.readFileSync('ui/glidebridge.ico'));
Resource.IconGroupEntry.replaceIconsForResource(res.entries,group?.id??101,group?.lang??1033,icon.icons.map(i=>i.data));
const vi=Resource.VersionInfo.fromEntries(res.entries)[0];
if(!vi) throw Error('Missing executable version information');
{
  const parts=version.split('.').map(Number);
  vi.setFileVersion(...parts,0,1033);
  vi.setProductVersion(...parts,0,1033);
  for(const lang of vi.getAllLanguagesForStringValues()){
    vi.setStringValues(lang,{FileDescription:'Glidebridge',ProductName:'Glidebridge',CompanyName:'Glidebridge',InternalName:'Glidebridge',OriginalFilename:'Glidebridge.exe'});
  }
  vi.outputToResourceEntries(res.entries);
}
res.outputResource(exe);
fs.writeFileSync(binary,Buffer.from(exe.generate()));
const dirs=[],files=[];
function tree(dir){
  for(const name of fs.readdirSync(path.join(folder,dir)).sort()){
    if(/[\r\n"$]/.test(name))throw Error('Unsafe package path');
    const rel=path.join(dir,name);
    const stat=fs.lstatSync(path.join(folder,rel));
    if(!stat.isDirectory()&&!stat.isFile())throw Error('Unexpected link or non-file in package');
    if(stat.isDirectory()){
      dirs.push(rel);tree(rel);
    }else files.push(rel);
  }
}
tree('');
const win=p=>p.replaceAll('/','\\');
const nsis=fs.readFileSync('tools/setup.nsi','utf8')
 .replace('@version@',version)
 .replace('; @files',files.map(f=>'  Delete "$INSTDIR\\'+win(f)+'"').join('\n'))
 .replace('; @dirs',dirs.reverse().map(d=>'  RMDir "$INSTDIR\\'+win(d)+'"').join('\n'));
fs.writeFileSync('dist/private-setup.nsi',nsis);
cp.execFileSync(process.env.MAKENSIS||'makensis',['dist/private-setup.nsi'],{stdio:'inherit'});
