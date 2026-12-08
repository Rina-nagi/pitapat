const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const QuotaStore = require('../src/lib/QuotaStore');
const { quotaProfileFor } = require('../src/lib/runners');

const observedAt = '2026-01-02T03:00:00.000Z';
const windows = [{ minutes: 10080, usedPercent: 17, resetsAt: '2026-01-08T08:00:00.000Z' }];

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-account-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('a Claude window tells its account by the directory it was given, and the default window has none even though its brain names .claude', t => {
  const root = directory(t);
  const accounts = path.join(root, 'claude-accounts', 'account-x');
  const defaultWindow = quotaProfileFor({ runner: 'claude', claudeHome: path.join(root, '.claude'), claudeHomeExplicit: false });
  const namedWindow = quotaProfileFor({ runner: 'claude', claudeHome: accounts, claudeHomeExplicit: true });
  assert.deepEqual(defaultWindow, { identity: 'claude', billing: 'subscription', quotaWindow: 'all' });
  assert.deepEqual(namedWindow, { identity: 'claude', billing: 'subscription', quotaWindow: 'all', account: 'account-x' });
  assert.deepEqual(quotaProfileFor({ runner: 'claude' }), defaultWindow, 'a row that never chose a directory is the default account');
  assert.deepEqual(quotaProfileFor({ runner: 'claude', claudeHome: accounts }), namedWindow,
    'the shape a restore body or a workspace brain has, with no flag, names the same account');
  assert.deepEqual(quotaProfileFor({ runner: 'claude', claudeHome: path.join(accounts, '.') }), namedWindow);
  assert.equal(quotaProfileFor({ runner: 'claude', claudeHome: path.join(root, '.claude'), claudeHomeExplicit: true }).account, '.claude',
    'an explicit default directory is its own directory name, never silently dropped');
  for (const cfg of [
    { runner: 'pi', pi: { provider: 'openai-codex' } },
    { runner: 'pi', pi: { provider: 'kimi-coding' } },
    { runner: 'acp', acp: { provider: 'kiro' } },
  ]) assert.equal('account' in quotaProfileFor(cfg), false, 'only Claude carries an account');
});

test('two Claude accounts keep one sample each on disk and both survive a restart; an old file without account is the default one', t => {
  const root = directory(t);
  const file = path.join(root, 'quota-snapshots.json');
  const now = Date.parse(observedAt);
  const store = new QuotaStore(root, { now: () => now });
  const defaultProfile = quotaProfileFor({ runner: 'claude', claudeHome: path.join(root, '.claude'), claudeHomeExplicit: false });
  const namedProfile = quotaProfileFor({ runner: 'claude', claudeHome: path.join(root, 'claude-accounts', 'account-x'), claudeHomeExplicit: true });
  store.record({ provider: 'claude', observedAt, windows });
  store.record({ provider: 'claude', account: 'account-x', observedAt, windows: [{ ...windows[0], usedPercent: 96 }] });
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.samples.length, 2);
  assert.deepEqual(disk.samples.map(sample => sample.account || null).sort(), [null, 'account-x'].sort());
  assert.equal('account' in store.forWindow(defaultProfile), false, 'the default account reads exactly as it did before accounts existed');
  assert.equal(store.forWindow(defaultProfile).windows[0].usedPercent, 17);
  assert.equal(store.forWindow(namedProfile).account, 'account-x');
  assert.equal(store.forWindow(namedProfile).windows[0].usedPercent, 96);
  const restarted = new QuotaStore(root);
  assert.equal(restarted.forWindow(defaultProfile).windows[0].usedPercent, 17);
  assert.equal(restarted.forWindow(namedProfile).windows[0].usedPercent, 96);
  assert.equal(restarted.sameQuota(restarted.forWindow(namedProfile), { provider: 'claude', account: 'account-x' }), true);
  assert.equal(restarted.sameQuota(restarted.forWindow(namedProfile), restarted.forWindow(defaultProfile)), false);
  assert.equal(restarted.sameQuota(restarted.forWindow(defaultProfile), { provider: 'claude' }), true);
  assert.equal(restarted.sameQuota(restarted.forWindow(defaultProfile), { provider: 'kimi' }), false);
  assert.equal(restarted.sameQuota(undefined, { provider: 'claude' }), false, 'nothing is not a quota, and never matches one');

  fs.writeFileSync(file, `${JSON.stringify({ version: 1, samples: [{ provider: 'claude', observedAt, windows }] })}\n`);
  const old = new QuotaStore(root);
  assert.equal(old.forWindow(defaultProfile).windows[0].usedPercent, 17);
  assert.equal(old.forWindow(namedProfile).observedAt, null, 'the one old claude sample belongs to the default account only');

  store.record({ provider: 'claude', observedAt: '2026-01-02T02:00:00.000Z', windows: [{ ...windows[0], usedPercent: 5 }] });
  assert.equal(store.forWindow(defaultProfile).windows[0].usedPercent, 17, 'an older reading never replaces a newer one of the same account');
  store.record({ provider: 'claude', account: 'account-x', observedAt: '2026-01-02T04:00:00.000Z', windows: [{ ...windows[0], usedPercent: 99 }] });
  assert.equal(store.forWindow(defaultProfile).windows[0].usedPercent, 17, 'one account never overwrites the other');
  assert.equal(store.forWindow(namedProfile).windows[0].usedPercent, 99);
});

test('an account this provider cannot have is dropped instead of stored as a second allowance', t => {
  const root = directory(t);
  const store = new QuotaStore(root);
  const quota = store.record({ provider: 'kimi', account: 'account-x', observedAt, windows });
  assert.equal('account' in quota, false);
  assert.equal('account' in store.forWindow({ identity: 'kimi-coding', billing: 'subscription', account: 'account-x' }), false);
  const bogus = store.record({ provider: 'claude', account: 42, observedAt, windows });
  assert.equal('account' in bogus, false);
});
