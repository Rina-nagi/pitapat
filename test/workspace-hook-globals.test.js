'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const fixture = require('./fixtures/workspace-hooks.cjs');

const group = command => ({ matcher: '', hooks: [{ type: 'command', command }] });

test('全局目录的后台环境/HOME优先级与没有Claude窗口时的默认目录都从真实文件回读', async t => {
  for (const mode of ['environment-with-claude', 'environment-without-claude', 'home']) await t.test(mode, async sub => {
    const h = await fixture(sub, ({ root, windows }) => {
      windows[0].claudeHomeExplicit = false;
      windows[0].claudeHome = path.join(root, 'must-not-read');
      if (mode === 'environment-without-claude') windows[0].runner = 'pi';
    });
    const home = path.join(h.root, 'own-home');
    const directory = mode === 'home' ? path.join(home, '.claude') : path.join(h.root, 'own-environment');
    fs.mkdirSync(directory, { recursive: true });
    const file = path.join(directory, 'settings.json');
    fs.writeFileSync(file, JSON.stringify(fixture.source({ Stop: [group(`echo ${mode}`)] })));
    const previous = process.env.CLAUDE_CONFIG_DIR;
    try {
      if (mode === 'home') { delete process.env.CLAUDE_CONFIG_DIR; sub.mock.method(os, 'homedir', () => home); }
      else process.env.CLAUDE_CONFIG_DIR = directory;
      const result = await h.call('GET', '/api/workspaces/ws/hooks/claude');
      assert.equal(result.status, 200); assert.equal(JSON.stringify(result.body).includes(fixture.secret), false);
      assert.deepEqual(result.body.global, [{ path: file, counts: { Stop: 1 }, status: 'ready' }]);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = previous;
    }
  });
});
