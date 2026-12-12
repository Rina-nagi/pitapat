'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: realTimeout } = require('node:timers');
const { rig } = require('./fixtures/acp-effort-rig.cjs');
const { normalCommandTimeoutMs } = require('./windows-fake-command');

const settings = provider => provider === 'kiro'
  ? { catalogModels: [{ model_id: 'model-a' }], effortModels: { 'model-a': ['low'] } }
  : { standardModels: { 'model-a': ['low'] } };
const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { if (error.code === 'ESRCH') return false; throw error; } };
async function until(read, accept, timeout = 15000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = read(); if (accept(value)) return value;
    assert.ok(Date.now() < deadline, 'probe tree did not reach the expected state');
    await new Promise(resolve => realTimeout(resolve, 10));
  }
}
const cacheFile = (r, provider) => path.join(r.root, 'acp-models', provider, 'catalog.json');
async function failedQuery(provider, promise) {
  if (provider === 'kiro') assert.deepEqual((await promise).map(model => model.thinkingLevels), [[]]);
  else await assert.rejects(promise, error => error.code === 'acp_models_unavailable');
}

for (const provider of ['kiro', 'antigravity']) {
  test(`${provider} deadline really stops the probe and its child; failure is not cached and the next caller retries`, async t => {
    t.after(() => t.mock.timers.reset());
    const r = rig(t, provider, settings(provider)), file = path.join(r.root, 'child.json');
    r.update({ hangInitialize: true, probeChildFile: file });
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = r.login.listModels(provider); pending.catch(() => {});
    const tree = await until(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')), Boolean);
    assert.equal(alive(tree.parent), true); assert.equal(alive(tree.child), true);
    t.mock.timers.tick(20001); t.mock.timers.reset();
    await failedQuery(provider, pending);
    assert.equal(alive(tree.parent), false, 'query settles after its own process has closed');
    await until(() => [alive(tree.parent), alive(tree.child)], result => result.every(value => !value));
    assert.equal(fs.existsSync(cacheFile(r, provider)), false);
    r.update({ hangInitialize: false, probeChildFile: null });
    assert.deepEqual((await r.login.listModels(provider))[0].thinkingLevels, ['low']);
    assert.equal(r.readLog().filter(row => row.kind === 'agent').length, 2);
  });

  test(`${provider} LoginService destruction joins probe-tree cleanup and never publishes a cancelled result`, async t => {
    const r = rig(t, provider, settings(provider)), file = path.join(r.root, 'child.json');
    r.update({ hangInitialize: true, probeChildFile: file });
    const pending = r.login.listModels(provider); pending.catch(() => {});
    const tree = await until(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')), Boolean);
    assert.equal(alive(tree.parent), true); assert.equal(alive(tree.child), true);
    await r.login.destroy();
    await assert.rejects(pending, error => error.code === 'login_cancelled');
    assert.equal(alive(tree.parent), false, 'destruction joins the query process close event');
    await until(() => [alive(tree.parent), alive(tree.child)], result => result.every(value => !value));
    assert.equal(fs.existsSync(cacheFile(r, provider)), false);
  });

  for (const mode of ['cancel', 'deadline', 'success', 'cancel without held output']) {
    test(`${provider} held output does not delay probe ${mode} or publish a failed query`, async t => {
      t.after(() => t.mock.timers.reset());
      const r = rig(t, provider, settings(provider));
      const file = path.join(r.root, 'pipe-child.json'), releaseFile = path.join(r.root, 'release-child');
      r.update({ hangInitialize: mode !== 'success',
        probePipeChild: { file, releaseFile, inherit: mode !== 'cancel without held output', limitMs: normalCommandTimeoutMs(5000) } });
      if (mode === 'deadline') t.mock.timers.enable({ apis: ['setTimeout'] });
      let settled = false, outcome, failure, tree;
      const pending = r.login.listModels(provider).then(value => { outcome = value; }, error => { failure = error; }).finally(() => { settled = true; });
      try {
        tree = await until(() => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')), Boolean);
        assert.equal(alive(tree.child), true, 'the helper is holding its handles until explicitly released');
        let destroyed = mode !== 'cancel' && mode !== 'cancel without held output';
        const stopping = destroyed ? Promise.resolve() : Promise.resolve(r.login.destroy()).then(() => { destroyed = true; });
        if (mode === 'deadline') { t.mock.timers.tick(20001); t.mock.timers.reset(); }
        await until(() => settled && destroyed, Boolean);
        await Promise.all([pending, stopping]);
        assert.equal(alive(tree.parent), false, 'the probe itself has exited before its owner settles');
        assert.equal(alive(tree.child), process.platform !== 'win32', 'POSIX detached output holders must not be needed for settlement or chased; Windows owns its descendant tree');
        if (mode.startsWith('cancel')) assert.equal(failure?.code, 'login_cancelled');
        else if (mode === 'deadline') {
          if (provider === 'kiro') { assert.equal(failure, undefined); assert.deepEqual(outcome.map(model => model.thinkingLevels), [[]]); }
          else assert.equal(failure?.code, 'acp_models_unavailable');
        } else { assert.equal(failure, undefined); assert.deepEqual(outcome[0].thinkingLevels, ['low']); }
        assert.equal(fs.existsSync(cacheFile(r, provider)), mode === 'success', 'only a completed query publishes its catalog');
      } finally {
        t.mock.timers.reset();
        fs.writeFileSync(releaseFile, 'release');
        if (tree) await until(() => alive(tree.child), value => !value);
        await pending;
      }
    });
  }

  test(`${provider} a self-exiting probe leaves no cached success and a later caller can retry`, async t => {
    const r = rig(t, provider, { ...settings(provider), exitOnInitialize: true });
    await failedQuery(provider, r.login.listModels(provider));
    const pid = r.readLog().find(row => row.kind === 'agent').pid;
    await until(() => alive(pid), value => !value);
    assert.equal(fs.existsSync(cacheFile(r, provider)), false);
    r.update({ exitOnInitialize: false });
    assert.deepEqual((await r.login.listModels(provider))[0].thinkingLevels, ['low']);
  });
}

test('an existing but unstartable Antigravity executable reports models unavailable and writes no cache', async t => {
  const r = rig(t, 'antigravity');
  fs.writeFileSync(r.command, '#!/missing-acp-interpreter\n', { mode: 0o700 });
  await assert.rejects(r.login.listModels('antigravity'), error => error.code === 'acp_models_unavailable');
  assert.equal(fs.existsSync(cacheFile(r, 'antigravity')), false);
});
