'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork } = require('node:child_process');
const { open } = require('../src/db');
const { createThreadWatchStore } = require('../src/lib/thread-watch-store');

const CHILD = path.join(__dirname, 'fixtures/thread-watcher-restart-child.js');

function waitForMessage(child, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), 8_000);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('message', (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(message.error));
      else resolve(message);
    });
  });
}

function waitForExit(child) {
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
}

test('a SIGKILL after firing is recovered exactly once on the restarted watcher first beat', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-watcher-restart-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'watch.db');
  const deliveryPath = path.join(dir, 'deliveries.log');
  const children = new Set();
  t.after(() => {
    for (const child of children) {
      try { child.kill('SIGKILL'); } catch {}
    }
  });
  const spawn = (mode) => {
    const child = fork(CHILD, [mode, dbPath, deliveryPath], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    children.add(child);
    child.once('exit', () => children.delete(child));
    return child;
  };

  const first = spawn('arm');
  assert.deepEqual(await waitForMessage(first, 'firing child'), { state: 'firing' });
  const beforeKill = open(dbPath);
  assert.equal(createThreadWatchStore({ store: beforeKill }).list()
    .find((row) => row.thread === '强杀恢复线').state, 'firing');
  beforeKill.close();
  const firstExit = waitForExit(first);
  first.kill('SIGKILL');
  assert.deepEqual(await firstExit, { code: null, signal: 'SIGKILL' });

  const restarted = spawn('recover');
  assert.deepEqual(await waitForMessage(restarted, 'restarted first beat'), { state: 'done' });
  const restartedExit = await waitForExit(restarted);
  assert.equal(restartedExit.code, 0);
  const deliveries = fs.readFileSync(deliveryPath, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(deliveries.length, 1);
  assert.match(deliveries[0], /强杀恢复线/);
});
