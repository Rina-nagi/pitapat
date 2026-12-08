import test from 'node:test';
import assert from 'node:assert/strict';
import React, { useImperativeHandle } from 'react';
import { act, button, click, dispatch, failOnConsoleErrors, load, mount, settled, type } from './dom-harness.mjs';
import { applyAgentEvent, fromHistory, reconcileHistory } from '../src/messages.js';
import boardRows from '../src/boardRows.js';

failOnConsoleErrors();
const h = React.createElement;
const TerminalBoard = load('TerminalBoard.jsx'), ApprovalCard = load('ApprovalCard.jsx'), Composer = load('Composer.jsx'), CommandOutput = load('CommandOutput.jsx'), ConversationPage = load('ConversationPage.jsx');

async function draw(t, Component, props) {
  const view = await mount(h(Component, props));
  t.after(view.unmount); await settled();
  const root = view.container;
  return {
    root, text: () => root.textContent,
    board: () => root.querySelector('section.terminal-board'),
    field: () => root.querySelector('textarea'),
    async update(next) { props = { ...props, ...next }; await view.rerender(h(Component, props)); await settled(); },
  };
}
const keydown = (key, init = {}) => new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
const key = (b, name, init) => dispatch(b.field(), keydown(name, init));
const empty = () => ({ id: 'one', messages: [], active: null });
const startedAt = '2026-10-17T01:00:00.000Z', ts = '2026-10-17T01:00:01.000Z';
const start = { type: 'shell:start', id: 'shell-1', command: 'printf sample', startedAt };
const done = { ...start, type: 'shell:done', command: '!printf sample', ts, output: 'final\noutput', text: 'final\noutput', exitCode: 0, cancelled: false, stopped: false, truncated: false, durationMs: 1000 };
const history = event => ({ role: 'system', content: event.output, ts: event.ts, metadata: JSON.stringify({ ...event, type: 'command-output', sender: 'system' }) });
const running = () => applyAgentEvent(empty(), start);
const base = { name: 'Example', agent: { runner: 'pi', workDir: '/work/one' }, room: {}, messages: [], value: '', onChange() {}, onSend() {}, shellSupported: true };

for (const outcome of [
  { exitCode: 0 }, { exitCode: 3 }, { exitCode: null, cancelled: true, stopped: true },
  { truncated: true, output: 'last\n[output truncated: earlier output omitted]' },
]) test(`shell outcome ${JSON.stringify(outcome)} replaces increments and reads identically from JSON history`, async t => {
  let room = running();
  room = applyAgentEvent(room, { type: 'shell:output', id: start.id, command: start.command, text: '[intermediate output skipped]\n' });
  assert.match(room.messages[0].text, /intermediate output/); assert.equal(room.messages[0].shell.running, true);
  const final = { ...done, ...outcome };
  room = applyAgentEvent(room, final);
  room = applyAgentEvent(room, { type: 'command-output', command: final.command, text: final.text, ts });
  assert.equal(room.messages.length, 1); assert.equal(room.messages[0].text, final.output);
  const saved = fromHistory(history(final), 'one');
  assert.deepEqual(boardRows(saved).map(({ key, ...row }) => row), boardRows(room.messages[0]).map(({ key, ...row }) => row));
  const rows = boardRows(saved);
  if (final.cancelled) assert.equal(rows.find(row => row.kind === 'cancelled')?.text, 'cancelled');
  else if (final.exitCode) assert.equal(rows.find(row => row.kind === 'shell-error')?.text, 'exit 3');
  else assert.equal(rows.some(row => row.kind === 'shell-error'), false);
  assert.equal(rows[0].text, 'printf sample'); assert.equal(rows.at(-1).kind, 'shell-footer');
  room.messages = reconcileHistory([history(final)], room.messages, 'one');
  assert.equal(room.messages.length, 1); assert.equal(room.messages[0].shell.id, start.id);
  const b = await draw(t, TerminalBoard, { ...base, messages: room.messages });
  assert.equal(b.root.querySelector('.board-shell-footer')?.textContent, 'ran in /work/one · goes to Example with your next message');
});

for (const multiline of [true, false]) test(`running shell preview stays bounded across many ${multiline ? 'multiline' : 'unbroken'} frames without clipping authoritative output`, () => {
  let room = running();
  for (let i = 0; i < 256; i++) {
    const text = `${(multiline ? '汉🙂x\n' : '汉🙂x').repeat(256)}frame-${i}${multiline ? '\n' : ''}`;
    room = applyAgentEvent(room, { ...start, type: 'shell:output', text });
    const preview = room.messages[0].text;
    assert.ok(preview.length <= 32768, `running text must remain bounded at frame ${i}: ${preview.length}`);
    assert.ok(Array.from(preview).length <= 16384);
    assert.ok(preview.isWellFormed(), 'preview must not split a Unicode code point');
    assert.ok(preview.endsWith(text));
    assert.equal(room.messages.length, 1); assert.equal(room.messages[0].shell.running, true);
  }
  room = applyAgentEvent(room, { ...start, type: 'shell:output', text: '🙂'.repeat(20000) + '尾' });
  assert.equal(room.messages[0].text, '🙂'.repeat(16383) + '尾', 'an oversized unbroken frame keeps a complete Unicode tail');
  const final = { ...done, output: `FINAL_BEGIN\n${'汉🙂\n'.repeat(6000)}FINAL_END` };
  const completed = applyAgentEvent(room, final);
  assert.equal(completed.messages[0].text, final.output);
  assert.equal(completed.messages[0].shell.running, false);
  const restored = reconcileHistory([history(final)], room.messages, 'one');
  assert.equal(restored.length, 1); assert.equal(restored[0].text, final.output);
  assert.equal(boardRows(restored[0])[0].output, final.output);
});

test('status running restores a no-output row; disappearing snapshot cancels, later history replaces the inference by id', async t => {
  let room = applyAgentEvent(empty(), { type: 'status', shell: { ...start } });
  assert.equal(room.messages.length, 1); assert.equal(room.messages[0].shell.running, true);
  const b = await draw(t, TerminalBoard, { ...base, messages: room.messages });
  assert.equal(b.root.querySelector('.board-shell .board-output pre')?.textContent, '⎿  running…');
  room = applyAgentEvent(room, { type: 'status', shell: null });
  assert.equal(room.messages[0].shell.cancelled, true);
  assert.equal(room.messages[0].shell.inferred, true);
  room.messages = reconcileHistory([history(done)], room.messages, 'one');
  assert.equal(room.messages.length, 1); assert.equal(room.messages[0].shell.cancelled, false); assert.equal(room.messages[0].text, done.output);
  room = applyAgentEvent(room, { type: 'status', shell: start });
  room = applyAgentEvent(room, { ...start, type: 'shell:output', text: 'late' });
  assert.equal(room.messages[0].shell.running, false); assert.equal(room.messages[0].text, done.output);
});

test('separate shell identities with identical output remain two rows, and ordinary command-output is unchanged', () => {
  const next = { ...done, id: 'shell-2' };
  const room = applyAgentEvent(applyAgentEvent(empty(), done), next);
  const messages = reconcileHistory([history(done), history(next)], room.messages, 'one');
  assert.equal(messages.length, 2); assert.deepEqual(messages.map(m => m.shell.id), ['shell-1', 'shell-2']);
  const ordinary = applyAgentEvent(empty(), { type: 'command-output', command: 'usage', text: 'raw' });
  assert.equal(ordinary.messages[0].shell, undefined); assert.equal(boardRows(ordinary.messages[0])[0].kind, 'command-output');
});

test('Esc chooses only picker, then shell, then empty-draft model; never clears text', async t => {
  const calls = [];
  const b = await draw(t, TerminalBoard, { ...base, running: true, messages: running().messages, onAbort: () => calls.push('model'), onAbortShell: async () => { calls.push('shell'); return { ok: true }; }, onSendCommand: async () => ({ ok: true }), onListCommands: async () => ({ known: true, commands: [{ name: 'usage' }] }) });
  await type(b.field(), '/'); await b.update({ value: '/' });
  assert.ok(b.root.querySelector('.command-picker')); assert.doesNotMatch(b.root.innerHTML, /esc to interrupt/);
  await key(b, 'Escape'); assert.deepEqual(calls, []); assert.equal(b.field().value, '/');
  assert.equal(b.root.querySelector('.command-picker'), null); assert.match(b.text(), /esc to interrupt/);
  await key(b, 'Escape'); await settled(); assert.deepEqual(calls, ['shell']);
  await b.update({ messages: [], value: '' }); await key(b, 'Escape'); assert.deepEqual(calls, ['shell', 'model']);
  await b.update({ value: 'keep me' }); await key(b, 'Escape'); assert.deepEqual(calls, ['shell', 'model']); assert.equal(b.field().value, 'keep me'); assert.doesNotMatch(b.root.innerHTML, /esc to interrupt/);
  await b.update({ running: false, value: '' }); await key(b, 'Escape'); assert.equal(calls.length, 2);
  await b.update({ running: true, active: false }); await key(b, 'Escape'); assert.equal(calls.length, 2);
});

test('Esc stops shell, not model, when both run and the input is empty; disabled/IME do nothing', async t => {
  const calls = [];
  const b = await draw(t, TerminalBoard, { ...base, running: true, messages: running().messages, onAbort: () => calls.push('model'), onAbortShell: async () => { calls.push('shell'); return { ok: true }; } });
  await key(b, 'Escape'); await settled(); assert.deepEqual(calls, ['shell']);
  await b.update({ disabled: true }); assert.equal(b.field().disabled, true);
  await dispatch(b.board(), keydown('Escape')); await settled(); assert.deepEqual(calls, ['shell']);
  await b.update({ disabled: false }); await key(b, 'Escape', { isComposing: true }); await settled(); assert.deepEqual(calls, ['shell']);
});

test('shell stop sends once while busy, retains the draft on failure, and retries', async t => {
  let resolve, calls = 0;
  const b = await draw(t, TerminalBoard, { ...base, value: 'draft', messages: running().messages,
    onAbortShell: () => ++calls === 1 ? new Promise(done => { resolve = done; }) : Promise.resolve({ ok: true }) });
  await key(b, 'Escape'); await key(b, 'Escape'); assert.equal(calls, 1);
  await settled(() => resolve({ ok: false, error: 'stop denied' }));
  assert.match(b.text(), /stop denied/); assert.equal(b.field().value, 'draft');
  await key(b, 'Escape'); await settled(); assert.equal(calls, 2);
});

test('slash list uses shared picker, arrows, Enter/Tab fill only, then original command sender', async t => {
  let changed, sends = 0, chats = 0;
  const b = await draw(t, TerminalBoard, { ...base, onChange: text => changed = text, onSend: () => chats++, onSendCommand: async () => { sends++; return { ok: true }; }, onListCommands: async () => ({ known: true, commands: [{ name: 'usage' }, { name: 'help' }] }) });
  for (const selectKey of ['Tab', 'Enter']) {
    await type(b.field(), '/'); await b.update({ value: '/' });
    await key(b, 'ArrowDown'); assert.equal(b.root.querySelector('.command-picker-item.active code')?.textContent, '/help');
    await key(b, selectKey); assert.equal(changed, '/help'); assert.equal(sends, 0);
    assert.equal(b.root.querySelector('.command-picker'), null);
    await b.update({ value: '' });
  }
  await b.update({ value: '/help' }); await key(b, 'Enter'); await settled(); assert.equal(sends, 1); assert.equal(chats, 0);
});

test('shell yellow mode reverts on deleting !; unsupported sends no request and every rejection keeps the draft', async t => {
  let calls = 0, changed;
  const b = await draw(t, TerminalBoard, { ...base, value: '!echo hi', shellSupported: false, onChange: value => changed = value, onSendShell: async () => { calls++; throw Error('raw backend failure'); } });
  assert.ok(b.root.querySelector('form.board-composer.shell-mode'));
  await key(b, 'Enter'); await settled(); assert.equal(calls, 0); assert.match(b.text(), /this device's backend can't run ! commands yet/);
  await b.update({ shellSupported: true, messages: running().messages }); await key(b, 'Enter'); await settled(); assert.equal(calls, 0); assert.match(b.text(), /one ! command at a time/);
  await b.update({ messages: [] }); await key(b, 'Enter'); await settled(); assert.equal(calls, 1); assert.match(b.text(), /raw backend failure/); assert.equal(b.field().value, '!echo hi');
  await type(b.field(), 'echo hi'); await b.update({ value: changed }); assert.doesNotMatch(b.root.innerHTML, /shell-mode/);
});

test('shell Enter forwards the exact submitted draft once and the board does not clear the parent draft', async t => {
  let resolve; const calls = [], changes = [];
  const b = await draw(t, TerminalBoard, { ...base, value: '! printf exact; echo; pwd', onChange: text => changes.push(text), onSendShell: text => { calls.push(text); return new Promise(yes => resolve = yes); } });
  await key(b, 'Enter'); await key(b, 'Enter'); assert.deepEqual(calls, ['! printf exact; echo; pwd']);
  await settled(() => resolve()); assert.deepEqual(changes, []);
  await b.update({ value: '!second' }); await key(b, 'Enter'); assert.deepEqual(calls, ['! printf exact; echo; pwd', '!second']);
  await settled(() => resolve()); assert.deepEqual(changes, []);
});

test('keyboard reaches only latest unresolved card from active empty board, leaving text/IME and other views alone', async t => {
  const calls = [];
  function Card({ request, keyboardRef }) {
    useImperativeHandle(keyboardRef, () => ({ handleKey(e) { calls.push(`${request.requestId} ${e.key}`); e.preventDefault(); return true; } }));
    return h('div', { className: 'card', 'data-keyboard': keyboardRef ? 'yes' : 'no' }, request.requestId);
  }
  const children = ['old', 'latest'].map(requestId => h(Card, { key: requestId, request: { requestId } }));
  const b = await draw(t, TerminalBoard, { ...base, children });
  assert.deepEqual([...b.root.querySelectorAll('.card')].map(card => card.getAttribute('data-keyboard')), ['no', 'yes']);
  await key(b, '2'); assert.deepEqual(calls, ['latest 2']);
  await b.update({ value: 'draft' }); await key(b, '1'); assert.equal(calls.length, 1);
  await b.update({ value: '', active: false }); await key(b, 'Enter'); assert.equal(calls.length, 1);
  await b.update({ active: true }); await key(b, '1', { isComposing: true }); assert.equal(calls.length, 1);
});

test('private page hands the terminal board real approval cards: empty field answers the latest pending one, text keeps the keys', async t => {
  const answers = [];
  const page = {
    Board: TerminalBoard, boardMode: 'terminal', scope: 'window:one', selected: 'one', name: 'Example', active: true, ready: true,
    agent: { runner: 'pi', workDir: '/work/one' }, approvalTitle: () => '',
    room: { messages: [], approvalsReady: true, approvals: { old: { requestId: 'old', tool: 'read', decision: 'allow' }, latest: { requestId: 'latest', tool: 'write' } } },
    client: { deviceId: 'mac', device: () => ({ kind: 'local', capabilities: [] }), key: (...parts) => parts.join(':'), revision: () => 0 },
    crew: { agents: {}, avatars: {}, profile: {}, sideWindows: [], approvalStream: 'one', answerApproval: (windowId, requestId, decision) => { answers.push(`${windowId} ${requestId} ${decision}`); return Promise.resolve(); } },
    chat: { drafts: {}, attachmentDrafts: {}, pending: () => false, setDraft() {} },
  };
  const b = await draw(t, ConversationPage, page);
  assert.deepEqual([...b.root.querySelectorAll('[data-approval]')].map(card => card.getAttribute('data-approval')), ['latest']);
  await key(b, 'ArrowDown'); await key(b, 'Enter');
  assert.deepEqual(answers, ['one latest deny']);
  await b.update({ chat: { ...page.chat, drafts: { 'window:one': 'draft' } } });
  await key(b, '1'); assert.equal(answers.length, 1);
});

test('approval keyboard and mouse share original pending lock; disabled requests and repeats never answer', async t => {
  const keyboardRef = { current: null }, calls = []; let resolve;
  const b = await draw(t, ApprovalCard, { request: { requestId: 'r', tool: 'read' }, name: 'Example', keyboardRef, onAnswer: decision => { calls.push(decision); return new Promise(yes => resolve = yes); } });
  const handle = (name, init) => act(async () => { keyboardRef.current.handleKey(keydown(name, init)); });
  await handle('ArrowDown'); await handle('Enter');
  await click(button(b.root, '允许')); await handle('3');
  assert.deepEqual(calls, ['deny']); await settled(() => resolve());
  await b.update({ disabled: true }); await handle('1'); assert.equal(calls.length, 1);
  await b.update({ disabled: false }); await handle('3', { repeat: true }); assert.equal(calls.length, 1);
  await handle('3'); assert.deepEqual(calls, ['deny', 'allow_session']); await settled(() => resolve());
});

test('dialogue keeps its original Tab behavior after sharing the picker', async t => {
  const changes = [];
  const b = await draw(t, Composer, { value: '', onChange: value => changes.push(value), onSend() {}, onSendCommand: async () => ({ ok: true }), onListCommands: async () => ({ known: true, commands: [{ name: 'usage' }] }) });
  await type(b.field(), '/'); await b.update({ value: changes.at(-1) });
  const e = await key(b, 'Tab');
  assert.equal(e.defaultPrevented, false); assert.deepEqual(changes, ['/']);
  assert.ok(b.root.querySelector('.command-picker'));
});

test('conversation output adds just the shell command line, without exit decoration or changes to ordinary output', async t => {
  const shell = await draw(t, CommandOutput, { command: '!printf x', text: 'out' });
  assert.deepEqual([...shell.root.querySelectorAll('pre')].map(pre => pre.textContent), ['! printf x', 'out']); assert.doesNotMatch(shell.root.innerHTML, /exit|cancelled|ran in/);
  const ordinary = await draw(t, CommandOutput, { command: 'usage', text: 'out' });
  assert.deepEqual([...ordinary.root.querySelectorAll('pre')].map(pre => pre.textContent), ['out']); assert.doesNotMatch(ordinary.root.innerHTML, /! usage/);
});
