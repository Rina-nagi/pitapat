'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const RetractClaudeFiles = require('../src/lib/runners/retract-claude-files');

test('keeps referenced tool output and removes deleted and unreferenced files', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-claude-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionFile = path.join(root, 'session.jsonl');
  const dir = path.join(root, 'session', 'tool-results');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['keep.txt', 'removed.txt', 'orphan.txt']) fs.writeFileSync(path.join(dir, name), name);
  const keep = `${JSON.stringify({ type: 'assistant', text: `stored: ${path.join(dir, 'keep.txt')}` })}\n`;
  const removed = `${JSON.stringify({ type: 'user', text: `stored: ${path.join(dir, 'removed.txt')}` })}\n`;
  const session = { original: Buffer.from(keep + removed), cut: Buffer.byteLength(keep) };
  const files = new RetractClaudeFiles(sessionFile, session);
  assert.deepEqual(files.manifest().map(item => item.name).sort(), ['orphan.txt', 'removed.txt']);
  files.remove();
  assert.equal(fs.readFileSync(path.join(dir, 'keep.txt'), 'utf8'), 'keep.txt');
  assert.equal(fs.existsSync(path.join(dir, 'removed.txt')), false);
  assert.equal(fs.existsSync(path.join(dir, 'orphan.txt')), false);
  files.restore();
  assert.equal(fs.readFileSync(path.join(dir, 'removed.txt'), 'utf8'), 'removed.txt');
  assert.equal(fs.readFileSync(path.join(dir, 'orphan.txt'), 'utf8'), 'orphan.txt');
});

test('subagent files referenced by the kept part are not deleted', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-claude-agent-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionFile = path.join(root, 'session.jsonl');
  const dir = path.join(root, 'session', 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, 'nested'));
  for (const name of ['agent-old.jsonl', 'nested/agent-new.jsonl', 'unknown.txt']) fs.writeFileSync(path.join(dir, name), name);
  const keep = `${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'call-old', name: 'Agent', input: { name: 'earlier' } }] } })}\n`
    + `${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-old' }] }, toolUseResult: { agentId: 'old' } })}\n`;
  const removed = `${JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'call-new' }] }, toolUseResult: { agentId: 'new' } })}\n`;
  const files = new RetractClaudeFiles(sessionFile, { original: Buffer.from(keep + removed), cut: Buffer.byteLength(keep) });
  assert.deepEqual(files.retainedManifest(), [{ kind: 'subagents', name: 'unknown.txt' }]);
  files.remove();
  assert.equal(fs.existsSync(path.join(dir, 'agent-old.jsonl')), true);
  assert.equal(fs.existsSync(path.join(dir, 'nested/agent-new.jsonl')), false);
  assert.equal(fs.existsSync(path.join(dir, 'unknown.txt')), true);
  files.restore();
  assert.equal(fs.readFileSync(path.join(dir, 'nested/agent-new.jsonl'), 'utf8'), 'nested/agent-new.jsonl');
});

test('refuses to retract a message sent to a subagent started in the kept section', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'retract-claude-relay-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sessionFile = path.join(root, 'session.jsonl');
  const dir = path.join(root, 'session', 'subagents');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-a123.jsonl'), 'earlier agent with later message');
  fs.writeFileSync(path.join(dir, 'agent-a123.meta.json'), JSON.stringify({ name: 'subby' }));
  const row = value => `${JSON.stringify(value)}\n`;
  const keep = row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'launch', name: 'Agent', input: {} }] } })
    + row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'launch' }] }, toolUseResult: { agentId: 'a123' } });
  const removed = row({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'send', name: 'SendMessage', input: { to: 'subby', message: 'private message' } }] } })
    + row({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'send' }] }, toolUseResult: { success: true, pin: { id: 'a123', name: 'subby' } } });
  assert.throws(() => new RetractClaudeFiles(sessionFile, { original: Buffer.from(keep + removed), cut: Buffer.byteLength(keep) }),
    error => error.code === 'retained_agent_continued');
  const pending = removed.split('\n')[0] + '\n';
  assert.throws(() => new RetractClaudeFiles(sessionFile, { original: Buffer.from(keep + pending), cut: Buffer.byteLength(keep) }),
    error => error.code === 'retained_agent_continued');
  assert.equal(fs.readFileSync(path.join(dir, 'agent-a123.jsonl'), 'utf8'), 'earlier agent with later message');
});
