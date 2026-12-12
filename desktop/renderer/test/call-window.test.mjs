import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import { buildCallPages } from './call-window-pages.mjs';

const DRIVER = fileURLToPath(new URL('./call-window-driver.cjs', import.meta.url));

test('the call window opens from the phone button, moves, hides, comes back, refuses other windows and hangs up on the close shortcut, a backend restart and the main window closing', { timeout: 180000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'call-window-'));
  try {
    await buildCallPages(dir);
    const output = process.env.CALL_WINDOW_SAMPLES || dir;
    mkdirSync(output, { recursive: true });
    const config = { dir, home: path.join(dir, 'home'), userData: path.join(dir, 'user-data'), output };
    const run = spawnSync(testElectron(), [DRIVER, JSON.stringify(config)], { env: testElectronEnv({ home: config.home }), encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(run.error, undefined, run.stderr);
    const report = JSON.parse(readFileSync(path.join(output, 'call-window-report.json'), 'utf8'));
    assert.equal(report.passed, true, report.error + '\n' + run.stderr);
    assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
    const steps = Object.fromEntries(report.steps.map(({ name, value }) => [name, value]));

    assert.deepEqual(report.paths, { home: config.home, userData: config.userData });
    assert.equal(steps['drag bar'], 'drag');
    assert.match(steps['card follows the call'], /通话中[\s\S]*在听 · 01:0\d/);
    assert.match(steps['hidden call keeps going'], /在说/);
    assert.equal(steps['back to the call shows the latest'].visible, true);

    const { dialog, put } = steps['picked a background'];
    assert.deepEqual(dialog.map(call => ({ ...call, options: { ...call.options, filters: call.options.filters.map(({ name }) => name) } })), [
      { fromCallWindow: true, options: { title: '选择通话背景', buttonLabel: '用这张', properties: ['openFile'], filters: ['图片'] } },
    ]);
    assert.ok(dialog[0].options.filters[0].extensions.includes('png'));
    assert.deepEqual(put.map(({ path: route, authorized, png }) => ({ route, authorized, png })), [{ route: '/api/agents/w1/call-background', authorized: true, png: true }]);
    assert.equal(steps['picked a background'].focus, '换背景', 'picking a picture hands focus back to 换背景 once it is enabled again');
    assert.equal(steps['default background'].focus, '换背景', 'the default background hands focus back to 换背景 once it is enabled again');

    const refused = steps['other windows are refused'];
    assert.deepEqual(refused.call.map(reply => reply.error?.code), ['call_sender', 'call_sender', 'call_sender']);
    assert.deepEqual(refused.main.map(reply => reply.ok), [false, false]);
    assert.equal(refused.dialogCalls, 1);

    assert.equal(steps['main reload closes the call'].hangUpIntent, true);
    for (const name of ['close-window shortcut hangs up', 'backend restart hangs up']) {
      assert.deepEqual(steps[name], { hangUpIntent: true, cleared: true, cardGone: true, mainOpen: true }, name);
    }
    assert.deepEqual(steps['no new call while the backend is away'], { restarting: 'call_unavailable', stopped: 'call_unavailable' });
    assert.equal(steps['main close closes the call'].hangUpIntent, true);
    assert.equal(steps['main close closes the call'].cleared, true);
    assert.deepEqual(report.errors, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
