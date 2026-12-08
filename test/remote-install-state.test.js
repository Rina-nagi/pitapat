const test = require('node:test');
const assert = require('node:assert/strict');
const remoteInstallState = require('../desktop/main/remoteInstallState');

for (const [description, observed, connectionState, kind, offer] of [
  ['未装且后台不通', { kind: 'none' }, 'backend_down', 'none', 'install'],
  ['旧版', { kind: 'app', version: '1.9.0' }, 'ready', 'app', 'upgrade'],
  ['同版正常', { kind: 'app', version: '1.10.0' }, 'ready', 'app', null],
  ['同版没起', { kind: 'app', version: '1.10.0' }, 'backend_down', 'app', 'install'],
  ['新版', { kind: 'app', version: '1.10.1' }, 'ready', 'app', 'update_app'],
  ['服务文件不归 App', { kind: 'self' }, 'backend_down', 'self', null],
  ['无服务文件但后台能连', { kind: 'none' }, 'ready', 'self', null],
  ['机器不支持', { kind: 'unsupported', reason: '缺 xz。' }, 'backend_down', 'unsupported', null],
  ['没读到状态', { kind: 'unknown' }, 'ready', 'unknown', null],
]) {
  test(`远处后台卡片：${description}`, () => {
    const state = remoteInstallState(observed, '1.10.0', connectionState);
    assert.equal(state.kind, kind);
    assert.equal(state.offer, offer);
    assert.equal(state.version, observed.version ?? null);
    assert.equal(state.appVersion, '1.10.0');
    if (['unknown', 'unsupported', 'self'].includes(kind)) assert.ok(state.reason);
  });
}

test('App 或已安装版本不是三段数字时不比较、不提供操作', () => {
  for (const [version, appVersion] of [['1.10.0-beta.2', '1.10.0'], ['1.10.0', '1.10']]) {
    const state = remoteInstallState({ kind: 'app', version }, appVersion, 'backend_down');
    assert.equal(state.offer, null);
    assert.match(state.reason, /认不出.*版本/);
  }
});

test('卡片带上明确的 linger 指引及安装步骤和结果，不捏造未知 yes/no', () => {
  const progress = { step: 'rollback' };
  const result = { ok: false, step: 'verify', text: '新版未能启动。' };
  assert.deepEqual(remoteInstallState({ kind: 'none', linger: false, lingerCommand: 'sudo loginctl enable-linger tester' },
    '1.10.0', 'backend_down', { progress, result }), {
    kind: 'none', version: null, appVersion: '1.10.0', offer: 'install', reason: null,
    linger: false, lingerCommand: 'sudo loginctl enable-linger tester', progress, result,
  });
  assert.equal(remoteInstallState(null, '1.10.0', 'backend_down').linger, null);
});
