import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';
import { buildCallLinePages } from './call-window-pages.mjs';

const DRIVER = fileURLToPath(new URL('./call-line-driver.cjs', import.meta.url));
const standInMicrophone = process.platform === 'darwin';

test('the real call page asks for the microphone, connects with a ticket, sends 16k microphone frames, shows what comes down, stops sending on mute and hangs up', { timeout: 180000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'call-line-'));
  try {
    await buildCallLinePages(dir, { standInMicrophone });
    const config = { dir, home: path.join(dir, 'home'), userData: path.join(dir, 'user-data'), output: dir, standInMicrophone };
    const run = spawnSync(testElectron(), [DRIVER, JSON.stringify(config)], { env: testElectronEnv({ home: config.home }), encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 });
    assert.equal(run.error, undefined, run.stderr);
    const report = JSON.parse(readFileSync(path.join(dir, 'call-line-report.json'), 'utf8'));
    assert.equal(report.passed, true, report.error + '\n' + run.stderr);
    assert.equal(run.status, 0, run.stdout + '\n' + run.stderr);
    const steps = Object.fromEntries(report.steps.map(({ name, value }) => [name, value]));

    const system = steps['the system refuses the microphone'];
    assert.match(system.text, /没有麦克风权限[\s\S]*重新拨打/);
    assert.deepEqual({ tickets: system.tickets, sockets: system.sockets }, { tickets: 0, sockets: 0 });

    if (!standInMicrophone) {
      assert.match(steps['the page refuses the microphone'].text, /没有麦克风权限/);
      assert.equal(steps['the page refuses the microphone'].frames, 0);
      assert.equal(steps['the page refuses the microphone'].hangup, 1);
    }
    const lines = standInMicrophone ? 1 : 2;
    assert.deepEqual(steps['the line opens with a ticket'], { tickets: lines, authorized: true, ticketInUrl: lines });

    const up = steps['microphone frames go up'];
    assert.ok(up.sizes.every(size => size % 2 === 0 && size >= 600 && size <= 680), `20ms of 16k samples per frame: ${up.sizes}`);
    assert.equal(up.sound, true);

    assert.match(steps['downstream events and audio arrive'].card, /在听/);
    assert.equal(steps['downstream events and audio arrive'].reply, true);
    assert.deepEqual(steps['mute stops the microphone frames'], { afterMute: 0, pressed: 'false' });
    assert.deepEqual(steps['hang up closes the line'], { hangup: 1, asked: 0 });
    assert.deepEqual(report.errors, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
