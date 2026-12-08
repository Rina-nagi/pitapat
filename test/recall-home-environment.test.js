'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeAgent } = require('../src/config');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const dmLivesAtHome = require('../src/lib/dm-lives-at-home');
const { createHomeDmForward } = require('../src/lib/home-dm-forward');

for (const [kind, home, expected] of [['mousecrew', true, true], ['external', true, false], [null, true, false], ['mousecrew', false, false]]) {
  test(`spawn recall location follows the shared DM predicate: ${kind}, home=${home}`, t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-env-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const cfg = normalizeAgent({
      id: 'member-window', workspace: 'desk', transport: 'local', runner: 'claude', workDir: root,
      claudeHome: path.join(root, 'claude'), localMcp: false,
      ...(home ? { homeIdentity: { id: 'home-window', name: '家里窗', aliases: [] } } : {}),
    });
    assert.equal(cfg.homeIdentity?.id, home ? 'home-window' : undefined);
    const runtime = new AgentRuntime(cfg, { dataDir: root, homeKind: kind });
    t.after(() => runtime.destroy());
    assert.equal(dmLivesAtHome(kind, cfg), expected);
    const forward = createHomeDmForward({ homeBridge: { config: { kind } } });
    assert.deepEqual(forward.gate(cfg), expected ? { target: 'home-window' } : null);
    assert.equal(forward.gate(cfg, { delivery: 'group' }), null);
    const env = runtime.buildSpawnArgs().env;
    assert.equal(env.MOUSECREW_RECALL_HOME, expected ? '1' : undefined);
    assert.equal(env.MOUSECREW_RECALL_ARCHIVE, undefined);
    assert.equal(env.MOUSECREW_RECALL_WINDOW, undefined);
    assert.ok(env.MOUSECREW_RECALL_RECORDS);
  });
}

test('non-local windows never enter the shared home DM road', () => {
  for (const transport of ['terminal', 'remote']) {
    const cfg = { transport, homeIdentity: { id: 'home-window' } };
    assert.equal(dmLivesAtHome('mousecrew', cfg), false);
    assert.equal(createHomeDmForward({ homeBridge: { config: { kind: 'mousecrew' } } }).gate(cfg), null);
  }
});
