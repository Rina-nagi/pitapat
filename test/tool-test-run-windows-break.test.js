const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { toolPython: PYTHON, spawnPath: PYTHON_PATH, flags: PYTHON_FLAGS, toolSkip: PYTHON_SKIP } = require('./system-python');
const { spawnSyncInShell, skip: SHELL_SKIP } = require('./agent-shell');
const { tmpdir, removeTree, waitFor, envFor, windowsTreeCheck, windowsBreakWhileRunning } = require('./tool-test-run-windows-helpers');
const ROOT = path.resolve(__dirname, '..');
const TIMEOUT = path.join(ROOT, 'kit', 'tools', 'timeout.py');
const TEST_RUN = path.join(ROOT, 'kit', 'tools', 'test-run.py');
const MUTATE = path.join(ROOT, 'kit', 'tools', 'mutate.py');
const TOOL = path.join(ROOT, 'bin', 'mousecrew-tool');

test('timeout：Windows 运行中 Ctrl-Break 收回命令', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  windowsBreakWhileRunning(t, TIMEOUT);
});

test('test-run：Windows 运行中 Ctrl-Break 收回命令', { skip: process.platform !== 'win32' || PYTHON_SKIP, timeout: 90000 }, (t) => {
  windowsBreakWhileRunning(t, TEST_RUN);
});
