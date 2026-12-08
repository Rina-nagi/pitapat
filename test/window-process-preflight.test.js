'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { fixture, until, tick, table, tree, killBackend, cleanupIdentities } = require('./window-process-fixture.cjs');
const { PI_CLI, fakeUpstream } = require('./watchdog-live-fixture');

for (const runner of ['claude', 'pi']) {
  test(`Windows preflight: taskkill backend with ${runner} window`, {
    skip: process.platform !== 'win32', timeout: 85000,
  }, async t => {
    const f = fixture(t);
    let upstream;
    if (runner === 'pi') {
      upstream = await fakeUpstream();
      t.after(() => upstream.close());
      fs.writeFileSync(path.join(f.root, 'agent', 'models.json'), JSON.stringify({ providers: {
        fake: { baseUrl: upstream.url, api: 'openai-completions', apiKey: 'fake-key',
          models: [{ id: 'fake-1', contextWindow: 100000, maxTokens: 4096 }] },
      } }));
      Object.assign(f.raw[0], { runner: 'pi', pi: {
        provider: 'fake', model: 'fake-1', sessionDir: path.join(f.root, 'sessions'),
        extensions: [], args: ['--no-skills'], command: [process.execPath, PI_CLI], env: {
          HOME: path.join(f.root, 'home'), PI_CODING_AGENT_DIR: path.join(f.root, 'agent'),
          PI_OFFLINE: '1', PI_TELEMETRY: '0', PI_SKIP_VERSION_CHECK: '1',
        },
      } });
    }
    const backend = await f.launch();
    if (runner === 'pi') backend.call('send', 'worker', 'WATCHDOG-LIVE-START').catch(() => {});
    else await backend.call('send', 'worker', 'preflight');
    await until(async () => {
      if (runner === 'pi' && !upstream.requests.some(row => row.kind === 'foreground-tool')) return false;
      const status = await backend.call('status');
      return status.pid;
    }, 'window and foreground work');
    const pid = (await backend.call('status')).pid;
    const deadline = Date.now() + 15000;
    let before = await table();
    while (runner === 'pi' && Date.now() < deadline) {
      const root = before.find(row => row.pid === pid);
      if (root && tree(root, before).length >= 2) break;
      await tick(25);
      before = await table();
    }
    const root = before.find(row => row.pid === pid);
    if (runner === 'pi' && (!root || tree(root, before).length < 2)) {
      t.diagnostic(JSON.stringify({ runner, root: root || null, children: before.filter(row => row.ppid === pid) }));
      assert.fail('window has a real descendant before backend kill');
    }
    assert.ok(root, 'window root has a process identity');
    const branch = tree(root, before);
    f.identities.push(...branch);
    assert.ok(branch.length >= 2, 'window has a real descendant before backend kill');
    await killBackend(backend);
    const after = await table();
    const surviving = branch.filter(saved => after.some(row => row.pid === saved.pid && row.birthTicks === saved.birthTicks));
    t.diagnostic(JSON.stringify({ runner, backendPid: backend.child.pid, rootPid: pid,
      before: branch, after: surviving, rootSurvived: surviving.some(row => row.pid === pid),
      upstreamKinds: upstream?.requests.map(row => row.kind) || [] }));
    await cleanupIdentities(surviving);
  });
}
