import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import { buildCallPages } from './call-window-pages.mjs';

const DRIVER = fileURLToPath(new URL('./call-capsule-driver.cjs', import.meta.url));

const inside = (inner, outer) => inner.x >= outer.x && inner.y >= outer.y && inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;

test('a minimized call sits in a top capsule that follows the call window, takes no focus, opens on hover, mutes, drags, reopens and hangs up the call', { timeout: 180000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'call-capsule-'));
  try {
    await buildCallPages(dir);
    const output = process.env.CALL_CAPSULE_SAMPLES || dir;
    mkdirSync(output, { recursive: true });
    const config = { dir, home: path.join(dir, 'home'), userData: path.join(dir, 'user-data'), output };
    const run = spawnSync(testElectron(), [DRIVER, JSON.stringify(config)], { env: testElectronEnv({ home: config.home }), encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(run.error, undefined, run.stderr);
    const report = JSON.parse(readFileSync(path.join(output, 'call-capsule-report.json'), 'utf8'));
    assert.equal(report.passed, true, report.error + '\n' + run.stderr);
    assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
    const steps = Object.fromEntries(report.steps.map(({ name, value }) => [name, value]));

    assert.deepEqual(report.paths, { home: config.home, userData: config.userData });
    assert.deepEqual(steps['capsule window'], { alwaysOnTop: true, focusable: false, resizable: false });

    const shown = steps['minimized shows the capsule'];
    assert.match(shown.text, /在听[\s\S]*01:0\d/);
    assert.equal(shown.focused, false);
    assert.ok(inside(shown.bounds, shown.area), 'capsule stays on the screen');
    assert.ok(Math.abs(shown.bounds.x + shown.bounds.width / 2 - (shown.area.x + shown.area.width / 2)) <= 1, 'capsule sits at the top centre');
    if (process.platform === 'win32') {
      assert.deepEqual([shown.clicks.middle, shown.clicks.bottom], ['capsule', 'capsule']);
      if (shown.clicks.extra > 0) assert.equal(shown.clicks.below, 'other', 'the strip a frameless window is taller than its capsule passes clicks to the window below');
      const grown = steps['hover opens the buttons'].clicks;
      assert.deepEqual([grown.middle, grown.bottom], ['capsule', 'capsule'], 'the clickable area grows with the opened capsule');
    }

    const starting = steps['mouse starts speaking before its caption'];
    assert.equal(starting.ring, true, 'the ring follows the mouse speaking, not its caption');
    assert.equal(starting.saying, false, 'the person\'s last line is not shown as the mouse\'s caption');
    assert.ok(!starting.text.includes(starting.asked), 'the person\'s last line is not shown as the mouse\'s caption');
    const saying = steps['mouse speaking grows a caption'];
    assert.match(saying.text, /^…[^\n]*下午[\s\S]*01:0\d/, 'a caption longer than the capsule keeps its latest words and the duration');
    assert.equal(saying.inside, true, 'the caption and the duration stay inside the capsule');
    const coded = steps['a code block in the caption reads as the screen line'];
    assert.ok(!coded.text.includes('`') && !coded.text.includes('const rain'), 'the caption never shows the code or its fence');
    assert.ok(coded.text.includes('发在屏幕上了'), 'the caption says the screen line in place of the block');
    assert.ok(coded.unsaid.startsWith('发在屏幕上了'), 'speech stopped before the block leaves the screen line unsaid');
    assert.deepEqual(steps['hover opens the buttons'].buttons, ['打开通话窗口', '静音', '撤回最后一轮', '挂断']);
    const mute = steps['mute from the capsule changes the call window'];
    assert.equal(mute.callMuted, true);
    assert.deepEqual(mute.intents.map(({ type, muted }) => ({ type, muted })), [{ type: 'mute', muted: true }]);

    const { before, after } = steps['drag moves the capsule'];
    assert.ok(after.x > before.x && after.y > before.y, 'capsule follows the drag');

    const reopened = steps['open brings the call window back'];
    assert.equal(reopened.callVisible, true);
    assert.equal(reopened.byRule, true);

    assert.deepEqual(steps['other windows are refused'], { get: 'refused', pressesTaken: 0 });
    assert.deepEqual(steps['hang up from the capsule'], { hangUpIntent: true, cleared: true, capsuleGone: true });
    assert.deepEqual(steps['main close closes the capsule'], { capsuleGone: true, cleared: true });
    assert.deepEqual(report.errors, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
