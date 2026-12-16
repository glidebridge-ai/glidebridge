"""Verify the NSIS installer and build matching private Windows and source ZIPs."""
from pathlib import Path
from collections import Counter
import os, subprocess, sys
if not __debug__: sys.exit("Do not disable assertions")
import hashlib,json,struct,zlib,zipfile
os.chdir(Path(__file__).resolve().parents[1])
subprocess.run(['node', 'tools/verify-package.cjs'], check=True)
version=json.loads(Path('package.json').read_text(encoding='utf-8'))['version']
installer=Path(f'dist/Glidebridge-{version}-Setup-x64.exe')
def stream_sha(f):
 h=hashlib.sha256()
 while chunk:=f.read(1024*1024): h.update(chunk)
 return h.hexdigest()

def file_sha(p):
 with p.open('rb') as f: return stream_sha(f)

with installer.open('rb') as f:
 prefix=f.read(1024*1024)
 i=prefix.index(b"\xef\xbe\xad\xdeNullsoftInst")-4
 assert installer.stat().st_size==i+struct.unpack_from('<I',prefix,i+24)[0]
 f.seek(-4,2)
 crc_expected=int.from_bytes(f.read(4),'little')
 f.seek(512)
 crc=0; dec=zlib.decompressobj(-15); pending=b''; left=None; block=None; blocks=Counter()
 def verify_parts(data):
  global pending,left,block
  data=memoryview(data)
  while data:
   if left is None:
    take=min(4-len(pending),len(data))
    pending+=bytes(data[:take]); data=data[take:]
    if len(pending)<4: continue
    left=int.from_bytes(pending,'little'); pending=b''; block=hashlib.sha256()
    if left==0:
     blocks[block.hexdigest()]+=1; left=None
   else:
    take=min(left,len(data)); block.update(data[:take]); left-=take; data=data[take:]
    if left==0:
     blocks[block.hexdigest()]+=1; left=None
 end=installer.stat().st_size-4
 while f.tell()<end:
  start=f.tell(); chunk=f.read(min(65536,end-start))
  crc=zlib.crc32(chunk,crc)
  if start+len(chunk)>i+28:
   verify_parts(dec.decompress(chunk[max(0,i+28-start):]))
 verify_parts(dec.flush())
 assert crc==crc_expected and dec.eof and not dec.unused_data and not pending and left is None
print("NSIS stream and CRC pass:",len(blocks),"distinct blocks")
files=[p for p in Path('dist/win-unpacked').rglob('*') if p.is_file()]
missing=[p for p in files if not blocks[file_sha(p)]]
print('Verified',len(files),'payload files. Missing:',missing)
assert not missing
portable=Path('dist/win-unpacked/resources')
native=Path('native')
native_files=[p for p in native.rglob('*') if p.is_file()]
for p in native_files:
 installed=portable/p
 assert installed.is_file() and file_sha(installed)==file_sha(p), p
assets=native/'whisper'
manifest=json.loads((assets/'payload-sha256.json').read_text())
assert len(manifest)==7 and all(file_sha(portable/assets/f)==expected for f,expected in manifest.items())
assert file_sha(portable/'README.md')==file_sha(Path('README.md'))
print('Verified native sources and pinned Whisper runtime against the unpacked bundle')
digest=file_sha(installer)
print("Installer SHA-256",digest)
subprocess.run([sys.executable, 'tools/source-release.py'], check=True)
source_zip=Path(f'../Glidebridge-{version}-Source.zip')
out=Path(f'../Glidebridge-{version}-Windows-x64.zip')
manuals=[Path('README.md'),Path('vendor/siwc/LICENSE'),Path('vendor/siwc/THIRD_PARTY_NOTICES.md')]
for doc in sorted((portable/'docs').rglob('*')):
 if doc.is_file():
  assert not doc.is_symlink() and doc.suffix.lower() in {'.md','.txt','.png'}
  manuals.append(doc)
entry=lambda p:p.relative_to(portable).as_posix() if p.is_relative_to(portable) else p.as_posix()
start=f'''Glidebridge {version} | Windows x64 | Private noncommercial preview

1. Extract the ZIP. Read README.md and vendor/siwc/LICENSE.
2. Verify {installer.name} against SHA256SUMS.txt.
   This installer is unsigned. If you trust it, run it as a normal user.
3. Open Glidebridge Offline Demo from Start before trying the live app.

Live mode can send chat text and screen content and run Windows commands
without asking each time. Avoid sensitive tasks and close private windows.
The source folder contains the code and tests. For a rebuild, see
source/docs/BOOTSTRAP.md to restore the offline speech payload.

Installer SHA-256: {digest}
'''
with zipfile.ZipFile(source_zip) as src, zipfile.ZipFile(out,'w',compression=zipfile.ZIP_DEFLATED,compresslevel=6) as z:
 z.write(installer,installer.name,compress_type=zipfile.ZIP_STORED)
 z.writestr('SHA256SUMS.txt',digest+'  '+installer.name+'\r\n')
 z.writestr('START HERE.txt',start.replace('\n','\r\n'))
 for doc in manuals: z.write(doc,entry(doc))
 for name in src.namelist(): z.writestr('source/'+name,src.read(name))

with zipfile.ZipFile(out) as z,zipfile.ZipFile(source_zip) as src:
 assert z.testzip() is None
 with z.open(installer.name) as f: assert stream_sha(f)==digest
 assert len(z.namelist()) == len(set(z.namelist()))
 assert not any('node_modules/' in p or '.env' in p for p in z.namelist())
 assert {name[7:] for name in z.namelist() if name.startswith('source/')}==set(src.namelist())
 for name in src.namelist():
  assert z.read('source/'+name)==src.read(name)==Path(name).read_bytes(), name
 for doc in manuals: assert z.read(entry(doc))==doc.read_bytes(), doc
 assert not any('source/'+(assets/f).as_posix() in z.namelist() for f in manifest)
 assert 'source/tools/restore-whisper.py' in z.namelist()
 for p in native_files:
  if assets not in p.parents:
   with z.open('source/'+p.as_posix()) as f: assert stream_sha(f)==file_sha(p)
 print('Verified ZIP',len(z.namelist()),'entries;',len(src.namelist()),'matching source files')
print(out.resolve(),out.stat().st_size,file_sha(out))
