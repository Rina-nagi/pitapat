const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { findCommand } = require('../kit/core/tailnet/TailscaleCommand');

// 在不是 Windows 的机器上模拟 win32：分隔符和连接符取的是跑测试这台机器的，
// 这里验的是候选名带不上带 .exe、以及 PATH 与默认位置之间谁先谁后。
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tailscale-command-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const make = (...parts) => {
    const file = path.join(root, ...parts);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\nexit 91\n', { mode: 0o755 });
    return file;
  };
  const dir = (...parts) => {
    const full = path.join(root, ...parts);
    fs.mkdirSync(full, { recursive: true });
    return full;
  };
  return { root, make, dir };
}

test('win32: 用 PATH 上的 tailscale.exe，不带扩展名的同名文件不算', t => {
  const { root, make } = fixture(t);
  make('plain', 'tailscale');
  make('tailscale-dir', 'tailscale.exe');
  make('ProgramFiles', 'Tailscale', 'tailscale.exe');
  const owner = {
    platform: 'win32',
    pathEnv: [path.join(root, 'plain'), path.join(root, 'tailscale-dir')].join(path.delimiter),
    programFiles: path.join(root, 'ProgramFiles'),
  };
  assert.equal(findCommand(owner), path.join(root, 'tailscale-dir', 'tailscale.exe'));
});

test('win32: PATH 上没有时找得到默认位置那个', t => {
  const { root, make, dir } = fixture(t);
  const installed = make('ProgramFiles', 'Tailscale', 'tailscale.exe');
  const owner = {
    platform: 'win32',
    pathEnv: dir('empty'),
    programFiles: path.join(root, 'ProgramFiles'),
  };
  assert.equal(findCommand(owner), installed);
});

test('win32: 两处都没有就是没装', t => {
  const { root, dir } = fixture(t);
  const owner = {
    platform: 'win32',
    pathEnv: dir('empty'),
    programFiles: path.join(root, 'ProgramFiles'),
  };
  assert.equal(findCommand(owner), null);
});

test('不是 Windows 的平台照旧找不带扩展名的 tailscale', t => {
  const { root, make } = fixture(t);
  make('bin', 'tailscale.exe');
  const tailscale = make('bin', 'tailscale');
  const owner = { platform: 'darwin', pathEnv: path.join(root, 'bin') };
  assert.equal(findCommand(owner), tailscale);
});