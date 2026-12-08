import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// 真实组件与真实样式叠加里检查终端看板；行首记号和正文不叠、长行不横向溢出，
// 「展开更多」在流宽内、占位字和入口在，保留字号之外的原有回归保护。
test('real rendered terminal board: narrow layouts keep content visible and controls reachable', { timeout: 300000 }, () => {
  const repo = fileURLToPath(new URL('../../..', import.meta.url));
  const out = mkdtempSync(path.join(tmpdir(), 'terminal-board-fit-'));
  const home = mkdtempSync(path.join(tmpdir(), 'terminal-board-fit-home-'));
  let scene;
  try {
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('./theme-samples-terminal.mjs', import.meta.url)), repo, out, 'after'], {
      encoding: 'utf8', timeout: 240000,
      env: { HOME: home, PATH: process.env.PATH, TMPDIR: tmpdir(), LANG: 'en_US.UTF-8' },
    });
    scene = /Scene retained: (\S+)/.exec(result.stdout || '')?.[1];
    assert.equal(result.status, 0, `sample pipeline failed: ${(result.stderr || '').slice(-1200)}`);
    const report = JSON.parse(readFileSync(path.join(out, 'after-computed.json'), 'utf8'));
    assert.deepEqual(report.errors, [], `render errors: ${report.errors.join(' | ').slice(0, 600)}`);
    for (const tag of ['desktop-1440', 'desktop-1100-inspector', 'mobile-390']) {
      const fit = report.fit[tag];
      assert.ok(fit, `${tag}: board fit metrics missing`);
      assert.ok(fit.lines >= 8, `${tag}: expected the fabricated rows to render, got ${fit.lines}`);
      assert.equal(fit.overlaps, 0, `${tag}: row mark overlaps row text`);
      assert.ok(fit.streamOverflow <= 0, `${tag}: board stream overflows horizontally by ${fit.streamOverflow}px`);
      assert.equal(fit.moreInside, true, `${tag}: expand-more control escaped the stream`);
      assert.ok(fit.placeholder, `${tag}: composer placeholder missing`);
      const status = report.computed[tag]?.['.board-status'];
      if (tag === 'mobile-390') assert.equal(status, null, `${tag}: the mobile footer must be absent`);
      else {
        assert.ok(status, `${tag}: .board-status missing from the real board`);

      }
      const body = report.computed[tag]?.['.terminal-board'];
      assert.ok(body, `${tag}: .terminal-board missing`);
    }
    for (const tag of ['desktop-1440', 'desktop-1100-inspector', 'mobile-390']) {
      const body = report.computed[tag]['.terminal-board'];

      assert.match(body.fontFamily, /Menlo|monospace/, `${tag}: board body not on the mono stack`);
    }
    const switchButton = report.computed['desktop-1100-inspector']?.['[aria-label="回到对话"]'];
    assert.ok(switchButton, 'desktop-1100-inspector: terminal toggle missing');
    assert.equal(switchButton.pressed, 'true');

    const menu = report.computed['desktop-1100-inspector']['[aria-label="会话菜单"]'];
    assert.deepEqual([menu.width, menu.height, menu.svgWidth], [switchButton.width, switchButton.height, switchButton.svgWidth]);
    const mobileField = report.computed['mobile-390']?.['.board-composer textarea'];
    assert.ok(mobileField, 'mobile-390: composer textarea missing');

  } finally {
    rmSync(out, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
    if (scene) rmSync(scene, { recursive: true, force: true });
  }
});
