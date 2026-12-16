// Local, offline release checks. Run after pack:win, and again before creating a distribution ZIP.
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { extractFile, listPackage } = require('@electron/asar');
const pkg = require('../package.json');
const lock = require('../package-lock.json');
const { version } = pkg;
const unpacked = 'dist/win-unpacked';
const resources = unpacked + '/resources';
const docs = resources + '/docs';
const asar = resources + '/app.asar';
const previews = new Set([
  'home', 'compact', 'models', 'settings', 'skills', 'voice', 'chats',
  'usage', 'handsfree-disclosure', 'widget', 'trace', 'device-check', 'timing'
].map(key => key + '.png'));

assert.match(version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/);
assert(version.split('.').every(n => Number(n) <= 65535), 'Version is outside the PE range');
assert.equal(lock.version, version);
assert.equal(lock.packages[''].version, version);

function read(file) {
  assert(fs.lstatSync(file).isFile(), 'Not a regular file: ' + file);
  return fs.readFileSync(file);
}

function* files(dir) {
  assert(fs.lstatSync(dir).isDirectory(), 'Not a regular directory: ' + dir);
  for (const name of fs.readdirSync(dir).sort()) {
    const file = dir + '/' + name;
    const item = fs.lstatSync(file);
    if (item.isDirectory()) yield* files(file);
    else if (item.isFile()) yield file;
    else throw Error('Unexpected link or non-file: ' + file);
  }
}

const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function verifyPng(file) {
  const bytes = read(file);
  assert(bytes.length <= 8 * 1024 * 1024 && bytes.length >= 33 &&
    bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' &&
    bytes.subarray(12, 16).toString() === 'IHDR' &&
    bytes.readUInt32BE(16) > 20 && bytes.readUInt32BE(20) > 20,
    'Expected a nonempty Offline Demo capture: ' + file);
  return bytes;
}

// Only copy the named demo PNGs from an explicitly chosen smoke run. Never
// archive the rest of that directory (profiles, cache, diagnostics, etc.).
function stagePreviews(from) {
  if (!from) return;
  assert(fs.lstatSync(from).isDirectory(), 'Expected the Offline Demo smoke directory');
  for (const name of previews) {
    const file = path.join(from, name);
    if (name === 'trace.png' && !fs.existsSync(file)) continue;
    fs.writeFileSync(path.join(docs, name), verifyPng(file), { flag: 'wx' });
  }
}

function verifyPackage() {
  const archive = new Set(listPackage(asar).map(entry => entry.replaceAll('\\','/').replace(/^\//,'')));
  const installed = JSON.parse(extractFile(asar, 'package.json').toString());
  for (const key of ['name','version','main']) assert.equal(installed[key], pkg[key], key);
  let matched = 0;
  for (const dir of ['app','ui','vendor/siwc','vendor/mermaid']) {
    for (const file of files(dir)) {
      if (dir === 'vendor/siwc' && !/\.(js|json)$/.test(file)) continue;
      assert(archive.has(file), 'Missing ASAR resource: ' + file);
      assert.equal(hash(extractFile(asar, file.split('/').join(path.sep))), hash(read(file)), 'Stale ASAR resource: ' + file);
      matched++;
    }
  }
  for (const name of ['LICENSE','THIRD_PARTY_NOTICES.md']) {
    assert.equal(hash(read(resources + '/notices/' + name)), hash(read('vendor/siwc/' + name)), name);
  }
  for (const file of ['README.md', ...files('docs')]) {
    if (!/\.(md|txt)$/.test(file)) continue;
    assert.equal(hash(read(resources + '/' + file)), hash(read(file)), 'Stale manual: ' + file);
  }
  for (const file of files(docs)) {
    if (/\.(md|txt)$/.test(file)) continue;
    assert(previews.has(file.slice(docs.length + 1)), 'Unexpected document: ' + file);
    verifyPng(file);
  }
  const manifest = JSON.parse(read('native/whisper/payload-sha256.json'));
  assert.equal(hash(JSON.stringify(manifest, Object.keys(manifest).sort())),
    '0a84b7d47144bd71c571e6805f8c96fc67a92f65c0103c847e5396b45a96f152',
    'The pinned offline runtime manifest has changed. Review the asset sources.');
  for (const [name, digest] of Object.entries(manifest)) {
    assert.equal(hash(read(resources + '/native/whisper/' + name)), digest, name);
  }
  const native = [...files('native')];
  assert.deepEqual([...files(resources + '/native')].map(f => f.slice(resources.length + 1)), native);
  for (const file of native) {
    assert(/^native\/\w[\w.-]*\.cs$/.test(file) ||
      /^native\/whisper\/(?:LICENSE-[^/]+\.txt|SOURCES\.md|SHA256SUMS|payload-sha256\.json)$/.test(file) ||
      (file.startsWith('native/whisper/') && Object.hasOwn(manifest, file.slice('native/whisper/'.length))),
      'Unexpected native file: ' + file);
    assert.equal(hash(read(resources + '/' + file)), hash(read(file)), file);
  }
  const exe = read(unpacked + '/Glidebridge.exe');
  const pe = exe.readUInt32LE(0x3c);
  assert(exe.toString('ascii', 0, 2) === 'MZ' && exe.readUInt32LE(pe) === 0x4550 &&
    exe.readUInt16LE(pe + 4) === 0x8664, 'Expected a Windows x64 application');
  console.log('Verified ' + matched + ' ASAR sources, Windows x64 application, native helpers, seven pinned voice assets and manuals for ' + version);
}

if (require.main === module) verifyPackage();
module.exports = { version, stagePreviews, verifyPackage };
