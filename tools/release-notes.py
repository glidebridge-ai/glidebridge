"""Print the release notes of one version and of the previous release, from docs/RELEASE_NOTES.md.

Usage: python tools/release-notes.py [--version X.Y.Z] [--repo owner/name] [--out notes.md] [--strict] [--no-git]
Without --version the package.json version is used. The previous release is the newest older version
found in the notes file or in the `v*` git tags. --strict (release builds) fails when this version has
no section; otherwise a missing section is only a warning. A badly formed notes file always fails.
"""
import argparse, json, re, subprocess, sys
from pathlib import Path

root=Path(__file__).resolve().parents[1]
NOTES=root/'docs'/'RELEASE_NOTES.md'
HEAD=re.compile(r'^## (\d+)\.(\d+)\.(\d+) [\u2014-] (\d{4}-\d{2}-\d{2}|Unreleased)\s*$')

def fmt(v): return '.'.join(map(str,v))

def version_of(text):
    m=re.fullmatch(r'v?(\d+)\.(\d+)\.(\d+)',(text or '').strip())
    return tuple(map(int,m.groups())) if m else None

def parse(text):
    """Return [(version, date, body)] in file order. Raise ValueError when the file breaks the format."""
    sections=[]; current=None
    for line in text.splitlines():
        if line.startswith('## '):
            m=HEAD.match(line)
            if not m: raise ValueError(f'Bad release notes heading: {line.strip()}')
            current=(tuple(map(int,m.group(1,2,3))),m.group(4),[]); sections.append(current)
        elif current: current[2].append(line)
    out=[(v,d,'\n'.join(body).strip()) for v,d,body in sections]
    versions=[v for v,_,_ in out]
    if not versions: raise ValueError('The release notes have no version section.')
    if versions!=sorted(set(versions),reverse=True): raise ValueError('Versions must be unique and newest first.')
    if any(d=='Unreleased' for _,d,_ in out[1:]): raise ValueError('Only the newest version may be Unreleased.')
    for v,_,body in out:
        if not re.search(r'^- \S',body,re.M): raise ValueError(f'Version {fmt(v)} has no bullet point.')
    return out

def git_tags(cwd=root):
    try: text=subprocess.run(['git','tag','--list','v*'],cwd=cwd,capture_output=True,text=True,check=True).stdout
    except (OSError,subprocess.CalledProcessError): return []
    return [v for v in map(version_of,text.split()) if v]

def previous(version,sections,tags):
    return max([v for v,_,_ in sections if v<version]+[v for v in tags if v<version],default=None)

def render(version,sections,tags=(),repo=None):
    """Return (markdown, missing): this version's notes, then the previous release."""
    by={v:(d,body) for v,d,body in sections}
    missing=version not in by
    if missing: lines=[f'## What is new in {fmt(version)}','',f'No section for {fmt(version)} in docs/RELEASE_NOTES.md.']
    else: lines=[f'## What is new in {fmt(version)} ({by[version][0]})','',by[version][1]]
    prev=previous(version,sections,tags)
    if prev is None: lines+=['','## Previous release','','None: this is the first version in the notes.']
    else:
        date,body=by.get(prev,(None,None))
        lines+=['',f'## Previous release: {fmt(prev)}'+(f' ({date})' if date else ''),'',
                body or f'No section for {fmt(prev)} in docs/RELEASE_NOTES.md.']
        if repo and prev in tags: lines+=['',f'Release page: https://github.com/{repo}/releases/tag/v{fmt(prev)}']
    return '\n'.join(lines)+'\n',missing

def main(argv=None):
    a=argparse.ArgumentParser(description='Release notes for one version and the previous release.')
    a.add_argument('--version',help='X.Y.Z (default: package.json)')
    a.add_argument('--file',default=str(NOTES))
    a.add_argument('--repo',help='owner/name, for the previous release link')
    a.add_argument('--out',help='write the Markdown to this file instead of stdout')
    a.add_argument('--strict',action='store_true',help='fail when this version has no section (release builds)')
    a.add_argument('--no-git',action='store_true',help='do not read git tags')
    args=a.parse_args(argv)
    if hasattr(sys.stdout,'reconfigure'): sys.stdout.reconfigure(encoding='utf-8')
    version=version_of(args.version or json.loads((root/'package.json').read_text(encoding='utf-8'))['version'])
    if not version:
        print('::error::The version must be X.Y.Z.'); return 2
    try: sections=parse(Path(args.file).read_text(encoding='utf-8'))
    except (OSError,UnicodeDecodeError,ValueError) as e:
        print(f'::error::{e}'); return 1
    text,missing=render(version,sections,[] if args.no_git else git_tags(),args.repo)
    if missing:
        print(f"::{'error' if args.strict else 'warning'}::docs/RELEASE_NOTES.md has no section for {fmt(version)}.")
        if args.strict: return 1
    elif args.strict and sections[0][0]==version and sections[0][1]=='Unreleased':
        print(f'::warning::Version {fmt(version)} is still marked Unreleased in docs/RELEASE_NOTES.md.')
    if args.out:
        Path(args.out).write_text(text,encoding='utf-8'); print(f'Wrote the notes for {fmt(version)} to {args.out}')
    else: sys.stdout.write(text)
    return 0

if __name__=='__main__': sys.exit(main())
