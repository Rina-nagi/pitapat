const test = require('node:test');
const assert = require('node:assert');
const toolDisplay = require('../src/lib/runners/tool-display');
const { piToolDisplayName, piToolDisplayInput } = toolDisplay;

const cwd = '/workspace';

test('tool display covers the Claude and Pi action table without exposing sensitive inputs', () => {
  for (const name of ['Bash', 'bash']) {
    assert.deepEqual(toolDisplay(name, { description: 'Run the focused check' }, cwd), {
      note: 'Run the focused check',
    });
    assert.deepEqual(toolDisplay(name, { command: 'secret-command' }, cwd), { action: 'run' });
  }
  for (const name of ['Task', 'Agent']) {
    assert.deepEqual(toolDisplay(name, { description: 'Inspect the failing test' }, cwd), {
      note: 'Inspect the failing test',
    });
  }
  for (const [name, input] of [
    ['Read', { file_path: '/private/secret/INDEX.md' }],
    ['read', { path: '/private/secret/INDEX.md' }],
  ]) assert.deepEqual(toolDisplay(name, input, cwd), { action: 'read', file: 'INDEX.md' });
  for (const [name, input] of [
    ['Edit', { file_path: '/private/secret/INDEX.md' }],
    ['MultiEdit', { file_path: '/private/secret/INDEX.md' }],
    ['NotebookEdit', { notebook_path: '/private/secret/report.ipynb' }],
    ['edit', { path: '/private/secret/INDEX.md' }],
  ]) assert.deepEqual(toolDisplay(name, input, cwd), {
    action: 'edit', file: name === 'NotebookEdit' ? 'report.ipynb' : 'INDEX.md',
  });
  for (const [name, input] of [
    ['Write', { file_path: '/private/secret/INDEX.md' }],
    ['write', { path: '/private/secret/INDEX.md' }],
  ]) assert.deepEqual(toolDisplay(name, input, cwd), { action: 'write', file: 'INDEX.md' });
  for (const name of ['Grep', 'Glob', 'grep', 'find', 'ls']) {
    assert.deepEqual(toolDisplay(name, { pattern: 'secret-search' }, cwd), { action: 'search' });
  }
  for (const name of ['WebFetch', 'fetch_url']) {
    assert.deepEqual(toolDisplay(name, { url: 'https://secret.example' }, cwd), { action: 'fetch' });
  }
  for (const name of ['WebSearch', 'search_web']) {
    assert.deepEqual(toolDisplay(name, { query: 'secret-query' }, cwd), { action: 'web' });
  }
  assert.equal(toolDisplay('background_run', { command: 'secret-command' }, cwd), undefined);
  assert.equal(toolDisplay('mcp__server_tool', { token: 'secret-token' }, cwd), undefined);
  for (const name of ['constructor', 'toString', '__proto__']) {
    assert.equal(toolDisplay(name, {}, cwd), undefined);
  }
});

test('Pi gateway rows use qualified tool names and readable discovery labels', () => {
  for (const [toolName, args] of [
    ['mcp', { tool: 'mousecrew_crew_order_show' }],
    ['mcp', { server: 'mousecrew_crew', tool: 'order_show' }],
    ['mcp__mousecrew_crew', { tool: 'order_show' }],
  ]) {
    const params = { id: 'FIXTURE-17', headers: { Authorization: 'fixture-header' }, nested: { token: 'fixture-token', visible: true } };
    const event = { toolName, args: { ...args, args: args.server ? JSON.stringify(params) : params } };
    assert.equal(piToolDisplayName(event), 'mousecrew_crew_order_show');
    assert.deepEqual(piToolDisplayInput(event), { id: 'FIXTURE-17', nested: { visible: true } });
  }
  assert.deepEqual(piToolDisplayInput({ toolName: 'mcp', args: { search: '工单' } }), { search: '工单' });
  assert.equal(piToolDisplayName({ toolName: 'mcp', args: { search: '工单' } }), 'MCP 搜索 · 工单');
  assert.equal(piToolDisplayName({ toolName: 'mcp', args: { describe: 'order_show' } }), 'MCP 说明 · order_show');
  assert.equal(piToolDisplayName({ toolName: 'mcp', args: { server: 'mousecrew_crew' } }), 'MCP 工具列表 · mousecrew_crew');
  assert.equal(piToolDisplayName({ toolName: 'mcp', type: 'tool_execution_end', result: { details: { canonicalTool: 'mousecrew_crew_order_show' } } }), 'mousecrew_crew_order_show');
  assert.equal(piToolDisplayName({ toolName: 'mcp', type: 'tool_execution_end' }), undefined);
});

test('tool display reads the original description before the runner clips long input', () => {
  const input = { command: 'x'.repeat(400), description: 'Explain the complete command' };
  assert.deepEqual(toolDisplay('Bash', input, cwd), { note: 'Explain the complete command' });
});

test('tool display cleans and bounds notes and file names', () => {
  assert.deepEqual(toolDisplay('bash', {
    description: 'one\n\t two\u0007 three',
  }, cwd), { note: 'one two three' });
  assert.deepEqual(toolDisplay('Bash', { description: 'x'.repeat(150) }, cwd), {
    note: `${'x'.repeat(120)}…`,
  });
  assert.deepEqual(toolDisplay('read', { path: `${'x'.repeat(90)}.md` }, cwd), {
    action: 'read', file: `${'x'.repeat(80)}…`,
  });
  assert.deepEqual(toolDisplay('read', {}, cwd), { action: 'read' });
  assert.equal(toolDisplay('Task', { description: ' \n\t ' }, cwd), undefined);
});
