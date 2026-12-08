const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const appInstallVersion = require('../desktop/main/appInstallVersion');
const releaseVersion = require('../desktop/main/releaseVersion');
const remoteInstallState = require('../desktop/main/remoteInstallState');

const root = path.join(__dirname, '..');

test('源码版读根 manifest，不会把 Electron 版本当 Pitapat 版本', () => {
  const expected = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
  assert.equal(appInstallVersion({ isPackaged: false, getVersion: () => assert.fail('源码版不走 Electron 版本') }), expected);
});

test('打包版使用 Electron API 给出的发布版本', () => {
  let called = 0;
  assert.equal(appInstallVersion({ isPackaged: true, getVersion() { called++; return '5.6.7'; } }), '5.6.7');
  assert.equal(called, 1);
});

test('源码版清单缺失、损坏或版本不合法时，未装和 App 已装都不提供操作', () => {
  const file = path.join(root, 'desktop/main/appInstallVersion.js');
  const text = fs.readFileSync(file, 'utf8');
  for (const content of [undefined, '{invalid', '{}', '{"version":"5.6.7-beta"}']) {
    const module = { exports: {} };
    vm.runInNewContext(text, { __dirname: path.dirname(file), module, require(name) {
      if (name === 'node:fs') return { readFileSync(filePath, encoding) {
        assert.equal(filePath, path.join(root, 'package.json'));
        assert.equal(encoding, 'utf8');
        if (content === undefined) throw new Error('not found');
        return content;
      } };
      return name === './releaseVersion' ? releaseVersion : require(name);
    } });
    const version = module.exports({ isPackaged: false, getVersion: () => '44.4.5' });
    assert.equal(version, null);
    for (const observation of [{ kind: 'none' }, { kind: 'app', version: '1.0.0' }]) {
      const state = remoteInstallState(observation, version, 'backend_down');
      assert.equal(state.offer, null);
      assert.match(state.reason, /认不出.*版本号/);
    }
  }
});
