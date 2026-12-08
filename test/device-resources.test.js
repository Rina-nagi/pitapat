const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const http = require('node:http');
const express = require('express');
const { readDeviceResources } = require('../src/lib/device-resources');
const { createServicesRouter } = require('../src/routes/services');

const GIB = 1024 ** 3;

function statfs({ bavail, bfree = 999, blocks = 100, bsize = GIB }) {
  return () => ({ bavail, bfree, blocks, bsize });
}

test('the device resource router owns its token gate', async (t) => {
  const requireToken = (req, res, next) => {
    if (req.get('Authorization') === 'Bearer route-token') return next();
    return res.status(401).json({ error: 'unauthorized' });
  };
  const app = express();
  app.use(createServicesRouter({
    services: {},
    directory: '/data/device',
    requireToken,
    readResources: () => ({ disk: null, memory: null }),
  }));
  const server = http.createServer(app);
  t.after(() => new Promise(resolve => server.close(resolve)));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/api/device/resources`)).status, 401);
  assert.equal((await fetch(`${base}/api/device/resources`, {
    headers: { Authorization: 'Bearer route-token' },
  })).status, 200);
});

test('device resources use the supplied directory, bavail, availableMemory, and exact response keys', () => {
  let seenDirectory = null;
  let availableReads = 0;
  const result = readDeviceResources({
    directory: '/data/device',
    statfs: (directory) => {
      seenDirectory = directory;
      return { bavail: 29.9, bfree: 80, blocks: 100, bsize: GIB };
    },
    availableMemory: () => { availableReads += 1; return 0.9 * GIB; },
    totalMemory: () => 16 * GIB,
  });

  assert.equal(seenDirectory, '/data/device');
  assert.equal(availableReads, 1);
  assert.deepEqual(result, {
    disk: { freeBytes: 29.9 * GIB, totalBytes: 100 * GIB, low: true },
    memory: { availableBytes: 0.9 * GIB, totalBytes: 16 * GIB, low: true },
  });
  assert.deepEqual(Object.keys(result).sort(), ['disk', 'memory']);
  assert.deepEqual(Object.keys(result.disk).sort(), ['freeBytes', 'low', 'totalBytes']);
  assert.deepEqual(Object.keys(result.memory).sort(), ['availableBytes', 'low', 'totalBytes']);
});

test('the default memory reader is process.availableMemory, never os.freemem', () => {
  const availableDescriptor = Object.getOwnPropertyDescriptor(process, 'availableMemory');
  const freeDescriptor = Object.getOwnPropertyDescriptor(os, 'freemem');
  Object.defineProperty(process, 'availableMemory', { configurable: true, value: () => 2 * GIB });
  Object.defineProperty(os, 'freemem', { configurable: true, value: () => 0.5 * GIB });
  try {
    const result = readDeviceResources({
      directory: '/data/device',
      statfs: statfs({ bavail: 40 }),
      totalMemory: () => 16 * GIB,
    });
    assert.deepEqual(result.memory, { availableBytes: 2 * GIB, totalBytes: 16 * GIB, low: false });
  } finally {
    Object.defineProperty(process, 'availableMemory', availableDescriptor);
    Object.defineProperty(os, 'freemem', freeDescriptor);
  }
});

test('device resource thresholds are strict: equality is not low', () => {
  const result = readDeviceResources({
    directory: '/data/device',
    statfs: statfs({ bavail: 30 }),
    availableMemory: () => GIB,
    totalMemory: () => 16 * GIB,
  });
  assert.equal(result.disk.low, false);
  assert.equal(result.memory.low, false);
});

for (const [total, free, low] of [[1000, 79.9, true], [1000, 80.1, false], [100, 29.9, true], [100, 30.1, false]]) {
  test(`disk low uses 8 percent with a 30 GiB floor: ${free} of ${total}`, () => {
    const result = readDeviceResources({ directory: '/data/device',
      statfs: statfs({ bavail: free, blocks: total }), availableMemory: undefined });
    assert.deepEqual(result.disk, { freeBytes: free * GIB, totalBytes: total * GIB, low });
    assert.deepEqual(Object.keys(result.disk).sort(), ['freeBytes', 'low', 'totalBytes']);
  });
}

test('disk failure is isolated and memory still reports', () => {
  const result = readDeviceResources({
    directory: '/data/device',
    statfs: () => { throw new Error('statfs unavailable'); },
    availableMemory: () => 2 * GIB,
    totalMemory: () => 16 * GIB,
  });
  assert.deepEqual(result, {
    disk: null,
    memory: { availableBytes: 2 * GIB, totalBytes: 16 * GIB, low: false },
  });
});

test('missing availableMemory reports null without falling back to another memory reading', () => {
  let totalReads = 0;
  const result = readDeviceResources({
    directory: '/data/device',
    statfs: statfs({ bavail: 40 }),
    availableMemory: undefined,
    totalMemory: () => { totalReads += 1; return 16 * GIB; },
  });
  assert.equal(result.memory, null);
  assert.equal(totalReads, 0);
  assert.deepEqual(result.disk, { freeBytes: 40 * GIB, totalBytes: 100 * GIB, low: false });
});
