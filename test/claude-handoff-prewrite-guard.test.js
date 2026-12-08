'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const guard = path.resolve(__dirname, '../kit/claude/handoffPrewriteGuard.js');
const handoff = path.resolve('/tmp/mousecrew-guard/handoff.md');

function run(tool_name, tool_input = {}) {
  return spawnSync(process.execPath, [guard, handoff], {
    input: JSON.stringify({ tool_name, tool_input }),
    encoding: 'utf8',
  });
}

test('the real Claude prewrite hook allows only reads, memory_search and the exact handoff Write', () => {
  for (const tool of ['Read', 'Grep', 'Glob', 'LS', 'mcp__mousecrew_memory__memory_search']) {
    const result = run(tool, { path: '/anywhere' });
    assert.equal(result.status, 0, tool);
    assert.equal(result.stderr, '');
  }
  assert.equal(run('Write', { file_path: handoff }).status, 0);
  for (const [tool, input] of [
    ['Write', { file_path: path.join(path.dirname(handoff), 'other.md') }],
    ['Edit', { file_path: handoff }],
    ['Bash', { command: 'true' }],
    ['mcp__mousecrew_crew__status', {}],
    ['mcp__mousecrew_memory__memory_add', { content: 'x', quote: 'x' }],
    ['mcp__mousecrew_crew__memory_search', { query: 'x' }],
  ]) {
    const result = run(tool, input);
    assert.equal(result.status, 2, tool);
    assert.match(result.stderr, /Blocked by handoff prewrite guard/);
  }
});
