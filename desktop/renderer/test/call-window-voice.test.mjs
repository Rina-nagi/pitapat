import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import { buildCallVoicePages } from './call-window-pages.mjs';

const DRIVER = fileURLToPath(new URL('./call-window-voice-driver.cjs', import.meta.url));

test('语音设置 on a failed turn tucks the call window away, brings the main window up on that voice section and keeps the call going', { timeout: 180000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'call-window-voice-'));
  try {
    await buildCallVoicePages(dir);
    const output = process.env.CALL_WINDOW_SAMPLES || dir;
    mkdirSync(output, { recursive: true });
    const config = { dir, home: path.join(dir, 'home'), userData: path.join(dir, 'user-data'), output };
    const run = spawnSync(testElectron(), [DRIVER, JSON.stringify(config)], { env: testElectronEnv({ home: config.home }), encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(run.error, undefined, run.stderr);
    const report = JSON.parse(readFileSync(path.join(output, 'call-window-voice-report.json'), 'utf8'));
    assert.equal(report.passed, true, report.error + '\n' + run.stderr);
    assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
    assert.deepEqual(report.paths, { home: config.home, userData: config.userData });
    const steps = Object.fromEntries(report.steps.map(({ name, value }) => [name, value]));

    for (const [name, focused] of [['missed words go to speech-to-text', 1], ['silent reply goes to text-to-speech', 2]]) {
      const { mainFocused, callOpen, hangUpIntent, card } = steps[name];
      assert.deepEqual({ mainFocused, callOpen, hangUpIntent }, { mainFocused: focused, callOpen: true, hangUpIntent: false }, name);
      assert.match(card, /通话中/, name);
    }
    assert.deepEqual(report.errors, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
