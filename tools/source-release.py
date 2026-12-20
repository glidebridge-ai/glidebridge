"""Build an auditable publisher-source ZIP from specific Glidebridge paths."""
import hashlib, json, re, sys
if not __debug__: sys.exit("Do not disable assertions")
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

root=Path(__file__).resolve().parents[1]
version=json.loads((root/'package.json').read_text(encoding='utf-8'))['version']
assert re.fullmatch(r'\d+\.\d+\.\d+',version)
lock=json.loads((root/'package-lock.json').read_text(encoding='utf-8'))
assert lock['version']==lock['packages']['']['version']==version
fixed=['.gitignore','.github/workflows/windows.yml','LICENSE','README.md','package.json','package-lock.json',
       'ui/glidebridge.ico','ui/glide.svg','ui/mark.svg','vendor/siwc/LICENSE',
       'vendor/siwc/THIRD_PARTY_NOTICES.md','vendor/siwc/package.json',
       'vendor/siwc/docs/dependency-inventory.json','vendor/mermaid/mermaid.min.js',
       'vendor/mermaid/LICENSE','vendor/mermaid/THIRD_PARTY_NOTICES.txt','vendor/mermaid/SOURCE.md']
whisper=['SOURCES.md','SHA256SUMS','payload-sha256.json','LICENSE-whisper.cpp.txt',
         'LICENSE-openai-whisper.txt','LICENSE-silero-vad.txt']
fixed += ['native/whisper/'+name for name in whisper]
patterns=['app/*.mjs','app/*.cjs','app/providers/*.mjs','app/capabilities.json','ui/*.html','ui/*.css','ui/*.js',
          'native/*.cs','vendor/siwc/*.js','vendor/siwc/*.d.ts',
          'tests/*.mjs','tests/*.cs','tests/*_test.py','tools/*.mjs','tools/*.cjs','tools/*.nsi',
          'tools/*.py','docs/**/*.md','docs/**/*.txt']
# The only member allowed over 512 KB: vendored Mermaid (text, pinned in vendor/mermaid/SOURCE.md).
# Exact size and SHA-256; the UTF-8 and NUL checks still apply to it.
LARGE={'vendor/mermaid/mermaid.min.js':(5757583,'9b5293fd4b93ee841010d1089147c585d2a29a7f9605070d2a0d8d3c32f90820')}

def check(name,b,ico=False):
    if not ico:
        b.decode('utf-8')
    pinned=LARGE.get(name)
    if pinned and (len(b),hashlib.sha256(b).hexdigest())!=pinned:
        raise SystemExit(f'Pinned archive member changed: {name}')
    if (len(b)>512*1024 and not pinned) or (not ico and b'\x00' in b):
        raise SystemExit(f'Unexpected binary or oversized archive member: {name}')
    return hashlib.sha256(b).hexdigest()

if __name__=='__main__':
    paths={root/name for name in fixed}
    for pattern in patterns:
        paths.update(root.glob(pattern))
    out=root.parent/f'Glidebridge-{version}-Source.zip'
    expected={}
    for p in sorted(paths):
        if not p.is_file() or p.is_symlink() or not p.resolve().is_relative_to(root):
            raise SystemExit(f'Unsafe or missing archive member: {p}')
        name=p.relative_to(root).as_posix()
        if any(part.startswith('.') for part in p.relative_to(root).parts) and name not in {'.gitignore','.github/workflows/windows.yml'}:
            raise SystemExit(f'Unexpected hidden file: {name}')
        expected[name]=check(name,p.read_bytes(),p.suffix=='.ico')
    with ZipFile(out,'w',ZIP_DEFLATED) as z:
        for p in sorted(paths):
            z.write(p,p.relative_to(root).as_posix())
    with ZipFile(out) as z:
        assert z.testzip() is None and set(z.namelist())==expected.keys()
        assert all(hashlib.sha256(z.read(name)).hexdigest()==digest for name,digest in expected.items())
    print(out, out.stat().st_size, hashlib.sha256(out.read_bytes()).hexdigest(),len(expected),'files')
