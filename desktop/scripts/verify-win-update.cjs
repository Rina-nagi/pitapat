const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const { load } = require('js-yaml');
const { buildBlockMap } = require('app-builder-lib/out/targets/blockmap/blockmap');
const identity = require('../main/AppIdentity');
const { version } = require('../../package.json');

async function verifyWindowsUpdate({ artifacts, evidence }) {
  const updateText = fs.readFileSync(path.join(artifacts, 'latest.yml'), 'utf8');
  assert.ok(!/https?:\/\//.test(updateText), 'latest.yml must not carry a real publish address.');
  const update = load(updateText);
  assert.equal(update.version, version);
  const exeName = `${identity.displayName}-${version}-win-x64.exe`;
  assert.equal(update.path, exeName);
  const descriptor = (update.files || []).find(item => item.url === exeName);
  assert.ok(descriptor, `${exeName} is missing from latest.yml`);
  const exe = path.join(artifacts, exeName);
  const exeBytes = fs.statSync(exe).size;
  assert.equal(descriptor.size, exeBytes, 'latest.yml size does not match the exe bytes.');
  const expectedMap = path.join(evidence, `${exeName}.expected-blockmap`);
  const fresh = await buildBlockMap(exe, 'gzip', expectedMap);
  assert.equal(descriptor.sha512, fresh.sha512, 'latest.yml sha512 does not match the final exe.');
  const shippedMap = `${exe}.blockmap`;
  assert.ok(fs.existsSync(shippedMap), 'The nsis blockmap is missing.');
  assert.deepEqual(JSON.parse(gunzipSync(fs.readFileSync(shippedMap))), JSON.parse(gunzipSync(fs.readFileSync(expectedMap))), 'The shipped blockmap does not match the final exe.');
  return { exeName, exeBytes, sha512: fresh.sha512 };
}

module.exports = verifyWindowsUpdate;