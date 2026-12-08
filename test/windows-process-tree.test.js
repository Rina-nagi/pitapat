'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const Module = require('node:module');

const row = (pid, ppid, birthMs, birthTicks) => ({ pid, ppid, birthMs, birthTicks });

test('Windows window cleanup refuses a new child of a reused parent pid', async () => {
  const before = [row(10, 1, 100, '100'), row(20, 10, 200, '200'), row(21, 20, 300, '300')];
  const after = [row(20, 1, 400, '400'), row(21, 20, 300, '300'),
    row(22, 20, 500, '500'), row(23, 10, 250, '250')];
  const tables = [before, after];
  const sent = [];
  const load = Module._load;
  const modulePath = require.resolve('../kit/core/background/stopWindowsProcessTree');
  const stopPath = require.resolve('../kit/core/background/stopWindowsProcessIdentities');
  const root = process.env.SystemRoot;
  process.env.SystemRoot = root || '/fake-windows';
  Module._load = function(request, parent, isMain) {
    if (parent?.filename === modulePath && request === './readWindowsProcesses') return () => ({});
    if (parent?.filename === modulePath && request === './runWindowsStepsAsync') return async () => tables.shift();
    if (parent?.filename === stopPath && request === 'node:child_process') return {
      execFile(_program, _args, _options, callback) {
        const stdin = new EventEmitter();
        stdin.end = value => { sent.push(...JSON.parse(value)); process.nextTick(() => callback(null, '')); };
        return { stdin };
      },
    };
    return load.call(this, request, parent, isMain);
  };
  let stopWindowsProcessTree;
  delete require.cache[stopPath];
  try { stopWindowsProcessTree = require(modulePath); }
  finally { Module._load = load; delete require.cache[modulePath]; delete require.cache[stopPath]; }
  const warnings = [];
  const proc = { pid: 10, kill: () => true, stdin: { end() {} } };
  try {
    await stopWindowsProcessTree(proc, 90, 105, () => {}, message => warnings.push(message));
    assert.deepEqual(sent.map(item => item.pid).sort((a, b) => a - b), [21, 23]);
    assert.ok(warnings.some(message => message.includes('父进程身份无法确认')));
    assert.ok(warnings.some(message => message.includes('身份已变化')));
  } finally {
    if (root === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = root;
  }
});

test('Windows window cleanup reports whether the identified tree was collected', async t => {
  const root = row(10, 1, 100, '100');
  const child = row(20, 10, 200, '200');
  const cases = [
    { name: 'all collected', before: [root, child], after: [child], result: true },
    { name: 'identity changed before stopping a child', before: [root, child], after: [child], failures: '20:changed', result: true },
    { name: 'before read failed', before: new Error('read'), after: [], result: false },
    { name: 'root identity missing', before: [], after: [], result: false },
    { name: 'root signal failed', before: [root], after: [], killed: false, result: false },
    { name: 'root signal threw', before: [root], after: [], killError: true, result: false },
    { name: 'descendant stop failed', before: [root, child], after: [child], failures: '20:unavailable', result: false },
    { name: 'after read failed', before: [root], after: new Error('read'), result: false },
    { name: 'parent identity ambiguous', before: [root, child], after: [row(20, 1, 400, '400'), row(22, 20, 500, '500')], result: false },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const tables = [item.before, item.after];
    const load = Module._load;
    const modulePath = require.resolve('../kit/core/background/stopWindowsProcessTree');
    Module._load = function(request, parent, isMain) {
      if (parent?.filename === modulePath && request === './readWindowsProcesses') return () => ({});
      if (parent?.filename === modulePath && request === './runWindowsStepsAsync') return async () => {
        const value = tables.shift();
        if (value instanceof Error) throw value;
        return value;
      };
      if (parent?.filename === modulePath && request === './stopWindowsProcessIdentities') return async () => item.failures || '';
      return load.call(this, request, parent, isMain);
    };
    let stop;
    try { delete require.cache[modulePath]; stop = require(modulePath); }
    finally { Module._load = load; delete require.cache[modulePath]; }
    const proc = { pid: 10, stdin: { end() {} }, kill() {
      if (item.killError) throw new Error('kill');
      return item.killed !== false;
    } };
    assert.equal(await stop(proc, 90, 105, () => {}, () => {}), item.result);
  });
});

test('Windows window cleanup waits for a slow first process-table read before killing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = row(10, 1, 100, '100');
  const shell = row(20, 10, 200, '200');
  const sleeper = row(21, 20, 300, '300');
  let release;
  const reads = [new Promise(resolve => { release = resolve; }), Promise.resolve([sleeper])];
  const sent = [];
  const load = Module._load;
  const modulePath = require.resolve('../kit/core/background/stopWindowsProcessTree');
  Module._load = function(request, parent, isMain) {
    if (parent?.filename === modulePath && request === './readWindowsProcesses') return () => ({});
    if (parent?.filename === modulePath && request === './runWindowsStepsAsync') return () => reads.shift();
    if (parent?.filename === modulePath && request === './stopWindowsProcessIdentities') return async targets => {
      sent.push(...targets.map(item => item.pid));
      return '';
    };
    return load.call(this, request, parent, isMain);
  };
  let stop;
  try { delete require.cache[modulePath]; stop = require(modulePath); }
  finally { Module._load = load; delete require.cache[modulePath]; }
  let kills = 0;
  const proc = { pid: 10, stdin: { end() {} }, kill() { kills += 1; return true; } };
  const warnings = [];
  const done = stop(proc, 90, 105, () => {}, message => warnings.push(message));
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(kills, 0);
  release([root, shell, sleeper]);
  assert.equal(await done, true);
  assert.equal(kills, 1);
  assert.deepEqual(sent, [21]);
  assert.deepEqual(warnings, []);
});

test('Windows tree receipts confirm children that exit between the snapshot and termination', async t => {
  const root = row(10, 1, 100, '100');
  const child = row(20, 10, 200, '200');
  const cases = [
    { name: 'already exited', failures: '20:gone', clean: true, warnings: false },
    { name: 'exit cannot be confirmed', failures: '20:unavailable', clean: false, warnings: true },
    { name: 'changed receipt stays unchanged', failures: '20:changed', clean: true, warnings: true },
  ];
  for (const item of cases) await t.test(item.name, async () => {
    const tables = [[root, child], [child]];
    const load = Module._load;
    const modulePath = require.resolve('../kit/core/background/stopWindowsProcessTree');
    const stopPath = require.resolve('../kit/core/background/stopWindowsProcessIdentities');
    const windowsRoot = process.env.SystemRoot;
    process.env.SystemRoot = windowsRoot || '/fake-windows';
    Module._load = function(request, parent, isMain) {
      if ([modulePath, stopPath].includes(parent?.filename) && request === './readWindowsProcesses') return () => ({});
      if ([modulePath, stopPath].includes(parent?.filename) && request === './runWindowsStepsAsync') return async () => {
        const value = tables.shift();
        if (value instanceof Error) throw value;
        return value;
      };
      if (parent?.filename === stopPath && request === 'node:child_process') return {
        execFile(_program, _args, _options, callback) {
          const stdin = new EventEmitter();
          stdin.end = () => process.nextTick(() => callback(null, item.failures));
          return { stdin };
        },
      };
      return load.call(this, request, parent, isMain);
    };
    let stop;
    delete require.cache[modulePath]; delete require.cache[stopPath];
    try { stop = require(modulePath); }
    finally { Module._load = load; delete require.cache[modulePath]; delete require.cache[stopPath]; }
    try {
      const warnings = [];
      const proc = { pid: 10, stdin: { end() {} }, kill: () => true };
      assert.equal(await stop(proc, 90, 105, () => {}, message => warnings.push(message)), item.clean);
      assert.equal(warnings.length > 0, item.warnings);
      assert.equal(tables.length, 0);
    } finally {
      if (windowsRoot === undefined) delete process.env.SystemRoot;
      else process.env.SystemRoot = windowsRoot;
    }
  });
});
