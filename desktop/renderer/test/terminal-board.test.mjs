import { testElectron } from './test-electron.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { all, button, click, dispatch, failOnConsoleErrors, load, mount, mountHook, replaceGlobal, settled, submit, type } from './dom-harness.mjs';
import boardRows from '../src/boardRows.js';
import messageTimeline from '../src/messageTimeline.js';

failOnConsoleErrors();
const require = createRequire(import.meta.url), { buildSync } = require('esbuild');
const h = React.createElement;
const TerminalBoard = load('TerminalBoard.jsx'), BoardOutput = load('BoardOutput.jsx'), FlowEvent = load('FlowEvent.jsx'), useBoardMode = load('useBoardMode.js');

async function draw(t, Component, props) {
  const view = await mount(h(Component, props));
  t.after(view.unmount); await settled();
  const root = view.container;
  return {
    root, html: () => root.innerHTML, text: () => root.textContent,
    board: () => root.querySelector('section.terminal-board'),
    field: () => root.querySelector('textarea'),
    async update(next) { props = { ...props, ...next }; await view.rerender(h(Component, props)); await settled(); },
  };
}
const keydown = (key, init = {}) => new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
const shown = pre => pre.textContent.replace(/^⎿ {2}/, '');
const links = root => all(root, '.message-path-link').map(node => node.textContent);
const base = { id: 'message', role: 'assistant', text: 'original <literal>', phase: 'done' };

for (const [name, patch, kind, expected] of [
  ['user', { role: 'user' }, 'user', 'original <literal>'],
  ['assistant', {}, 'assistant', 'original <literal>'],
  ['system', { role: 'system' }, 'note', 'original <literal>'],
  ['command', { command: 'usage', text: '/usage' }, 'note', '命令 /usage'],
  ['command-output', { commandOutput: { command: 'usage' } }, 'command-output', '/usage'],
  ['session', { separator: true, text: '#2 · 新会话' }, 'separator', '— #2 · 新会话 —'],
  ['group delivery', { delivery: 'group', text: '收到一条群消息：Someone：hello' }, 'group', 'group · 收到一条群消息：Someone：hello'],
  ['heartbeat delivery', { delivery: 'lifetick' }, 'note', 'original <literal>'],
  ['wash hint', { washHint: {} }, 'note', 'original <literal>'],
  ['retry', { flow: { kind: 'retry', text: 'retry 2/8 · raw failure' } }, 'retry', 'retry 2/8 · raw failure'],
  ['error', { flow: { kind: 'error', text: 'raw error\nsecond line' } }, 'error', 'raw error\nsecond line'],
  ...['recovered', 'process', 'process-error'].map(kind => [kind, { flow: { kind, text: kind + ' original' } }, 'note', kind + ' original']),
]) test(`board preserves ${name} in its required row`, () => {
  const [row] = boardRows({ ...base, ...patch }); assert.equal(row.kind, kind); assert.equal(row.text, expected);
});

test('turn items retain order and original values without doubling the assistant text', () => {
  const items = [{ type: 'text', text: 'answer' }, { type: 'thought', text: 'thinking', durationMs: 8000, effort: 'high' }, { type: 'tool', name: 'Read', input: { path: '/example' }, output: 'result', status: 'done' }, { type: 'flow', kind: 'retry', text: 'raw retry' }, { type: 'flow', kind: 'recovered', text: 'recovered' }];
  const rows = boardRows({ ...base, text: 'answer', turn: { items, durationMs: 65000 } });
  assert.deepEqual(rows.map(row => row.kind), ['assistant', 'thought', 'tool', 'retry', 'note', 'note']);
  assert.equal(rows.filter(row => row.text === 'answer').length, 1); assert.equal(rows[1].text, 'Thought for 8s'); assert.equal(rows[1].output, 'thinking');
  assert.match(rows[2].text, /Read\(.*\n.*path/s); assert.equal(rows[2].output, 'result'); assert.equal(rows.at(-1).text, '✓ 1m 05s');
  const old = boardRows({ ...base, traces: [items[1], { ...items[2], status: 'incomplete' }] });
  assert.deepEqual(old.map(row => row.kind), ['thought', 'tool', 'note', 'assistant']); assert.equal(old[2].text, '已中断');
});

test('split terminal turns draw one total and expose unique message ids for every segment', async t => {
  const turn = { ...base, id: 'split-turn', date: '2026-01-01T00:00:00.000Z', turn: { version: 1, id: 'record', startedAt: '2026-01-01T00:00:00.000Z', durationMs: 12000, items: [
    { type: 'tool', id: 'first', name: 'Read', status: 'done', startedAt: '2026-01-01T00:00:01.000Z' },
    { type: 'tool', id: 'second', name: 'Write', status: 'done', startedAt: '2026-01-01T00:00:03.000Z' },
  ] } };
  const delivery = { id: 'group', role: 'system', text: '收到群消息', date: '2026-01-01T00:00:02.000Z', delivery: 'group' };
  const messages = messageTimeline([turn, delivery]);
  const rows = messages.flatMap(message => boardRows(message));
  assert.equal(rows.filter(row => row.text === '✓ 12s').length, 1);
  assert.equal(rows.filter(row => row.kind === 'continuation').length, 1);
  assert.equal(rows.find(row => row.kind === 'continuation').text, '');
  const b = await draw(t, TerminalBoard, { name: 'Example', agent: {}, room: {}, messages, value: '', onSend() {}, onChange() {} });
  const ids = all(b.root, '[data-message-id]').map(node => node.getAttribute('data-message-id'));
  assert.deepEqual(ids, ['split-turn:timeline:0', 'group', 'split-turn:timeline:1']);
  assert.equal(new Set(ids).size, ids.length);
  const continuation = all(b.root, '.board-continuation');
  assert.deepEqual(continuation.map(node => [node.className, node.textContent]), [['board-row board-continuation', '↳']]);
});

test('running thought uses live whole seconds and completed thought stays fixed', () => {
  const startedAt = '2026-01-01T00:00:00.000Z', start = Date.parse(startedAt);
  const running = boardRows({ ...base, turn: { items: [{ type: 'thought', id: 'live', text: 'working', status: 'running', startedAt }] } }, start + 7600);
  assert.equal(running[0].text, 'Thinking · 7s'); assert.equal(running[0].status, 'running');
  const done = boardRows({ ...base, turn: { items: [{ type: 'thought', id: 'done', text: 'settled', status: 'done', startedAt, durationMs: 16000 }] } }, start + 60000);
  assert.equal(done[0].text, 'Thought for 16s'); assert.equal(done[0].status, 'done');
});

test('terminal tool rows carry a running class only until each tool finishes', async t => {
  const startedAt = new Date(Date.now() - 2100).toISOString();
  const tool = (id, status) => ({ type: 'tool', id, name: id, status, startedAt, durationMs: status === 'done' ? 2000 : undefined });
  const props = { name: 'Agent', room: {}, messages: [{ ...base, phase: 'streaming', turn: { items: [tool('one', 'running'), tool('two', 'running')] } }], value: '', onSend() {}, onChange() {} };
  const b = await draw(t, TerminalBoard, props);
  let rows = all(b.root, '.board-tool');
  assert.equal(rows.length, 2); assert.ok(rows.every(row => row.classList.contains('is-running')));
  await b.update({ messages: [{ ...base, turn: { items: [tool('one', 'done'), tool('two', 'done')] } }] }); rows = all(b.root, '.board-tool');
  assert.equal(rows.length, 2); assert.ok(rows.every(row => row.classList.contains('is-done') && !row.classList.contains('is-running')));
  const css = readFileSync(new URL('../src/terminal-board.css', import.meta.url), 'utf8');
  assert.match(css, /\.board-row\.is-running \.board-mark \{ animation: board-running-mark/);
});

test('pending, undelivered and delivered stay distinct for speech and commands', () => {
  for (const command of [undefined, 'usage']) for (const state of ['pending', 'undelivered', undefined]) {
    const rows = boardRows({ ...base, role: 'user', command, interjection: state });
    assert.equal(rows[0].interjection, state);
    if (state === 'pending') { assert.equal(rows.at(-1).kind, 'pending'); assert.equal(rows.at(-1).text, 'queued · delivered after the current tool call'); }
    else if (state === 'undelivered') { assert.equal(rows.at(-1).kind, 'undelivered'); assert.equal(rows.at(-1).text, 'not delivered'); }
    else assert.equal(rows.length, 1);
  }
});

test('login-held speech uses the dedicated marker and terminal banner instead of ordinary queue wording', async t => {
  const held = boardRows({ ...base, role: 'user', loginHeld: '2026-10-23T10:00:00Z' });
  assert.equal(held.at(-1).kind, 'pending'); assert.equal(held.at(-1).text, '攒着，登录好了一起递');
  const restored = boardRows({ ...base, role: 'user', interjection: 'pending' }, undefined, true);
  assert.equal(restored.at(-1).text, '攒着，登录好了一起递');
  const b = await draw(t, TerminalBoard, { name: 'Example', agent: { login: { needed: true, since: '2026-10-23T10:00:00Z', message: '后台原话' } }, room: {}, messages: [{ ...base, role: 'user', loginHeld: true }], value: '', onSend() {}, onChange() {}, mobile: true });
  assert.match(b.text(), /Example 要重新登录/); assert.match(b.text(), /攒着，登录好了一起递/);
});

test('compaction, failed sends, ordinary queue, attachments, incomplete and unknown items never disappear', () => {
  const compaction = { phase: 'done', count: 2, tokensBefore: 100, tokensAfter: 10 };
  assert.equal(boardRows({ ...base, compaction })[0].compaction, compaction);
  const rows = boardRows({ ...base, role: 'user', attachments: [{ name: 'picture.png' }, { name: 'notes.txt' }], sendFailed: 'offline', queueAhead: 2, phase: 'incomplete' });
  assert.deepEqual(rows.map(row => row.text), ['original <literal>', 'picture.png', 'notes.txt', 'send failed · offline', 'Turn incomplete · output above is kept']);
  assert.equal(rows[3].kind, 'error');
  assert.equal(boardRows({ ...base, queueAhead: 1 }).at(-1).text, 'queued · 1 turn ahead');
  assert.equal(boardRows({ ...base, queueAhead: 2 }).at(-1).text, 'queued · 2 turns ahead');
  assert.equal(boardRows({ ...base, traces: [{ type: 'future', text: 'preserve me' }] })[0].text, 'preserve me');
});

for (const count of [3, 4, 8]) test(`output ${count} lines uses three-line threshold and exact remaining count`, async t => {
  const b = await draw(t, BoardOutput, { text: Array.from({ length: count }, (_, i) => `line-${i}`).join('\n'), expansion: { revision: 0, expanded: false } });
  const more = () => b.root.querySelector('button');
  assert.equal(Boolean(more()), count > 3);
  assert.equal(shown(b.root.querySelector('pre')).split('\n').length, Math.min(3, count));
  if (!more()) return;
  assert.equal(more().textContent.trimStart(), `… +${count - 3} lines (click or ctrl+o to expand)`); await click(more());
  assert.equal(more().getAttribute('aria-expanded'), 'true'); assert.match(b.text(), new RegExp(`line-${count - 1}`));
  await b.update({ expansion: { revision: 1, expanded: false } }); assert.equal(more().getAttribute('aria-expanded'), 'false');
  await b.update({ expansion: { revision: 2, expanded: true } }); assert.equal(more().getAttribute('aria-expanded'), 'true');
});

test('running output shows the last six lines without a fold control', async t => {
  const b = await draw(t, BoardOutput, { text: '0\n1\n2\n3\n4\n5\n6\n7', running: true, expansion: { revision: 0, expanded: false } });
  assert.equal(shown(b.root.querySelector('pre')), '2\n3\n4\n5\n6\n7'); assert.equal(b.root.querySelector('button'), null);
});

test('board separates assistant quotes, machine output and human/system rows', async t => {
  const opened = [], fileContext = { deviceId: 'mac', workspaceId: 'desk', workspaceRoot: '/workspace', workDir: '/workspace/app' };
  const messages = [
    { id: 'assistant', role: 'assistant', text: '引用 `/workspace/docs/a.md:3`，散文 /tmp/no.md 不认。' },
    { id: 'turn', role: 'assistant', phase: 'done', turn: { items: [
      { type: 'thought', text: '`notes/thought.md`，散文 /tmp/thought.md 不认。', status: 'done' },
      { type: 'tool', name: 'Read', input: { file_path: 'docs/tool.md' }, output: 'see: reports/out.md\n/workspace/root.md:5', status: 'done' },
    ] } },
    { id: 'shell', role: 'user', commandOutput: { command: '!cat /tmp/command.md' }, text: 'reports/shell.md', shell: { running: false, exitCode: 0 } },
    { id: 'command-output', role: 'user', commandOutput: { command: 'usage' }, text: 'wrote /tmp/command-output.md' },
    { id: 'user', role: 'user', text: '/tmp/user.md' },
    { id: 'system', role: 'system', text: '/tmp/system.md' },
  ];
  const b = await draw(t, TerminalBoard, { name: 'Example', agent: { workDir: fileContext.workDir }, room: {}, messages, value: '', onSend() {}, onChange() {}, fileContext, onOpenFile: target => opened.push(target) });
  const lineLinks = all(b.root, '.board-line .message-path-link');
  assert.deepEqual(lineLinks.map(node => node.textContent), ['`/workspace/docs/a.md:3`', 'docs/tool.md']);
  for (const node of lineLinks) await click(node);
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [
    { deviceId: 'mac', location: 'workspace:desk', path: 'docs/a.md', line: 3 },
    { deviceId: 'mac', location: 'workspace:desk', path: 'app/docs/tool.md' },
  ]);
  assert.deepEqual(all(b.root, '.board-output').map(node => [links(node), shown(node.querySelector('pre'))]), [
    [['`notes/thought.md`'], '`notes/thought.md`，散文 /tmp/thought.md 不认。'],
    [['reports/out.md', '/workspace/root.md:5'], 'see: reports/out.md\n/workspace/root.md:5'],
    [['reports/shell.md'], 'reports/shell.md'],
    [['/tmp/command-output.md'], 'wrote /tmp/command-output.md'],
  ]);
  assert.equal(links(b.root).length, 7);
  for (const plain of ['/tmp/no.md', '/tmp/thought.md', '/tmp/command.md', '/tmp/user.md', '/tmp/system.md']) assert.ok(b.text().includes(plain), plain);
});

test('board output recognizes only visible lines and keeps quoted mode separate', async t => {
  const opened = [], props = { expansion: { revision: 0, expanded: false }, fileContext: { deviceId: 'mac', workDir: '/workspace/app' }, onOpenFile: target => opened.push(target), pathMode: 'bare' };
  const folded = await draw(t, BoardOutput, { ...props, text: 'one\ntwo\nthree\nhidden /tmp/hidden.md' });
  assert.deepEqual(links(folded.root), []);
  await click(folded.root.querySelector('.board-more'));
  assert.deepEqual(links(folded.root), ['/tmp/hidden.md']); await click(folded.root.querySelector('.message-path-link'));
  const running = await draw(t, BoardOutput, { ...props, running: true, text: '/tmp/old.md\n0\n1\n2\n3\n4\n5\n/tmp/current.md' });
  assert.deepEqual(links(running.root), ['/tmp/current.md']); await click(running.root.querySelector('.message-path-link'));
  const quoted = await draw(t, BoardOutput, { ...props, pathMode: 'quoted', text: '`notes/a.md` bare /tmp/plain.md' });
  assert.deepEqual(links(quoted.root), ['`notes/a.md`']); await click(quoted.root.querySelector('.message-path-link'));
  const machine = await draw(t, BoardOutput, { ...props, fileContext: { deviceId: 'mac', workspaceId: 'desk', workspaceRoot: '/workspace', workDir: '/workspace/app' }, text: 'reports/out.md /workspace/root.md:5' });
  for (const node of all(machine.root, '.message-path-link')) await click(node);
  assert.deepEqual(JSON.parse(JSON.stringify(opened)), [
    { deviceId: 'mac', location: 'disk', path: 'tmp/hidden.md' },
    { deviceId: 'mac', location: 'disk', path: 'tmp/current.md' },
    { deviceId: 'mac', location: 'disk', path: 'workspace/app/notes/a.md' },
    { deviceId: 'mac', location: 'workspace:desk', path: 'app/reports/out.md' },
    { deviceId: 'mac', location: 'workspace:desk', path: 'root.md', line: 5 },
  ]);
});

test('board without an open-file entry keeps its former DOM and production wires only desktop entries', async t => {
  const fileContext = { deviceId: 'mac', workspaceId: 'desk', workspaceRoot: '/workspace', workDir: '/workspace/app' };
  const props = { name: 'Example', agent: {}, room: {}, messages: [{ id: 'a', role: 'assistant', text: '`/tmp/a.md`' }], value: '', onSend() {}, onChange() {} }, b = await draw(t, TerminalBoard, props), before = b.html();
  assert.equal((await draw(t, TerminalBoard, { ...props, fileContext })).html(), before, 'a first mount with a file context draws the same DOM');
  await b.update({ fileContext }); assert.equal(b.html(), before);
  const main = readFileSync(fileURLToPath(new URL('../src/main.jsx', import.meta.url)), 'utf8');
  assert.match(main, /<TerminalWorkspace[\s\S]+?fileContext=\{groupFileContext\}[\s\S]+?onOpenFile=\{openFileInSidePanel\}/);
  assert.match(main, /<ConversationPage Board=\{TerminalBoard\}[\s\S]+?onOpenFile=\{openFileInSidePanel\}/);
  assert.match(readFileSync(fileURLToPath(new URL('../src/ConversationPage.jsx', import.meta.url)), 'utf8'), /<Board[\s\S]+?fileContext=\{fileContext\}[\s\S]+?onOpenFile=\{props\.onOpenFile\}/);
});

test('mode preference is scoped by device/window and survives remount; failed reads and writes select conversation', async t => {
  const data = new Map(), storage = { getItem: key => data.get(key), setItem: (key, value) => data.set(key, value) };
  replaceGlobal(t, 'localStorage', storage);
  const useMode = ({ scope }) => useBoardMode(scope);
  const hook = await mountHook(useMode, { scope: 'deviceA:window' }); t.after(hook.unmount);
  assert.equal(hook.current[0], 'conversation'); await settled(() => hook.current[1]('terminal')); assert.equal(hook.current[0], 'terminal');
  await hook.rerender({ scope: 'deviceB:window' }); assert.equal(hook.current[0], 'conversation');
  await hook.rerender({ scope: 'deviceA:window' }); assert.equal(hook.current[0], 'terminal');
  const again = await mountHook(useMode, { scope: 'deviceA:window' }); t.after(again.unmount); assert.equal(again.current[0], 'terminal');
  storage.setItem = () => { throw Error('blocked'); }; await settled(() => hook.current[1]('terminal')); assert.equal(hook.current[0], 'conversation');
  storage.getItem = () => { throw Error('blocked'); }; await hook.rerender({ scope: 'third' }); assert.equal(hook.current[0], 'conversation');
});

for (const mobile of [false, true]) test(`${mobile ? 'mobile' : 'desktop'} board input uses only supplied send; IME, Shift+Enter, empty and disabled/pending never send`, async t => {
  let sent = 0, changed;
  const b = await draw(t, TerminalBoard, { mobile, name: 'Example', agent: {}, room: {}, messages: [], value: 'hello', onSend: () => sent++, onChange: value => changed = value });
  const enter = init => dispatch(b.field(), keydown('Enter', init));
  await enter({ isComposing: true }); await enter({ keyCode: 229 }); await enter({ shiftKey: true }); assert.equal(sent, 0);
  await type(b.field(), 'edited'); assert.equal(changed, 'edited');
  const pressed = await enter(); assert.equal(sent, 1); assert.equal(pressed.defaultPrevented, true);
  const consumed = keydown('Enter'); consumed.preventDefault(); await dispatch(b.field(), consumed); assert.equal(sent, 1, 'the already-consumed Enter must not send again');
  await b.update({ pending: true }); assert.equal(b.field().disabled, true); await enter(); assert.equal(sent, 1);
  await b.update({ pending: false, disabled: true }); assert.equal(b.field().disabled, true); await enter(); assert.equal(sent, 1);
  await b.update({ disabled: false, value: '  ' }); await enter(); assert.equal(sent, 1);
  await b.update({ attachments: [{ id: 'a', file: { name: 'file.txt' } }] }); await enter(); assert.equal(sent, 2);
  for (const name of ['Escape', '/', '!']) await dispatch(b.field(), keydown(name)); assert.equal(sent, 2);
});

test('mobile board keeps plain chat, single-line input and stop but omits bulk expand, send and footer; desktop stays unchanged', async t => {
  let sent = 0, stopped = 0;
  const props = { name: 'Example', agent: {}, room: {}, messages: [{ ...base, traces: [{ type: 'tool', name: 'Read', output: 'one\ntwo\nthree\nfour', status: 'done' }] }], value: '!ls', onChange() {}, onSend: () => sent++, onAbort: () => stopped++, onSendShell: () => { throw Error('no shell'); }, shellSupported: true };
  const b = await draw(t, TerminalBoard, { ...props, mobile: true, running: true });
  await submit(b.root.querySelector('form')); assert.equal(sent, 1);
  const html = b.html(); assert.doesNotMatch(html, /shell-mode|! 跑 shell|esc to interrupt/); assert.equal(b.field().placeholder, '说点什么');
  await click(button(b.root, '停止')); assert.equal(stopped, 1);
  assert.doesNotMatch(html, /board-status|board-touch-actions|展开全部过程|收起全部过程/);
  assert.equal(all(b.root, 'button').some(n => (n.form && n.type === 'submit') || ['发送', '插话'].includes(n.textContent.trim())), false);
  assert.equal(b.field().getAttribute('rows'), '1');
  assert.equal(shown(b.root.querySelector('.board-output pre')), 'one\ntwo\nthree'); assert.equal(b.root.querySelector('.board-more').getAttribute('aria-expanded'), 'false');
  await dispatch(b.board(), keydown('o', { ctrlKey: true }));
  assert.equal(shown(b.root.querySelector('.board-output pre')), 'one\ntwo\nthree\nfour'); assert.equal(b.root.querySelector('.board-more').getAttribute('aria-expanded'), 'true');
  await b.update({ room: { disconnected: true } }); assert.equal(button(b.root, '停止').disabled, true);
  const desktop = await draw(t, TerminalBoard, props), defaultHtml = desktop.html();
  await desktop.update({ mobile: false }); assert.equal(desktop.html(), defaultHtml);
  assert.match(defaultHtml, /shell-mode/); assert.doesNotMatch(defaultHtml, /board-touch-actions|board-input-row/); assert.match(defaultHtml, /board-status/);
  assert.equal(desktop.field().getAttribute('rows'), null); assert.match(desktop.field().placeholder, /! 跑 shell/);
  assert.equal(all(desktop.root, 'button').some(n => ['发送', '插话', '停止', '展开全部过程'].includes(n.textContent.trim())), false);
});

test('board renders available welcome metadata and exact original content, omits unavailable version/session', async t => {
  const b = await draw(t, TerminalBoard, { name: 'Example', workspace: 'Desk', agent: { runner: 'pi', provider: 'example', model: 'model', effort: 'high', workDir: '/absolute/work' }, room: {}, messages: [{ ...base, role: 'user', interjection: 'undelivered' }], value: '', onSend() {}, onChange() {} });
  let html = b.html();
  for (const label of ['Welcome to Pitapat!', 'Example · Desk', '/absolute/work', 'pi · example', 'not delivered', 'original &lt;literal&gt;', '说点什么，或 / 看命令，! 跑 shell']) assert.ok(html.includes(label), label);
  assert.doesNotMatch(html, /Version:|Session:|<literal>/); assert.match(html, /board-undelivered/); assert.match(html, /is-dim/);
  await b.update({ version: '1.2.3', room: { localSessionId: 'abcdefghijklmnop' } }); html = b.html(); assert.match(html, /Pitapat 1.2.3/); assert.match(html, /abcdefghijkl/);
  await b.update({ messages: [{ ...base, sessionNumber: 7, separator: true }] }); assert.match(b.html(), /#7/);
});

test('native switch then Ctrl+O works without focusing input, including disabled input and reactivated boards; hidden/chat views do not respond', { timeout: 45000 }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'board-keyboard-'));
  try {
    const home = path.join(dir, 'home'), userData = path.join(dir, 'user');
    mkdirSync(home); mkdirSync(userData);
    buildSync({ stdin: { contents: `import React,{useState} from 'react';import{createRoot}from'react-dom/client';import BoardSwitch from './BoardSwitch.jsx';import TerminalBoard from './TerminalBoard.jsx';
      const messages=[{id:'tool',role:'assistant',phase:'done',turn:{items:[{type:'tool',name:'Read',output:'one\\ntwo\\nthree\\nfour',status:'done'},{type:'tool',name:'Bash',output:'a\\nb\\nc\\nd\\ne',status:'done'}]}}];
      const props={name:'Example',agent:{},room:{},messages,value:'',onChange(){},onSend(){}};
      function Scene(){const[mode,setMode]=useState('conversation'),[active,setActive]=useState(true),[disabled,setDisabled]=useState(false);return <><button id="activate" onClick={()=>setActive(!active)}>Other device</button><button id="disable" onClick={()=>setDisabled(!disabled)}>Toggle offline</button><div id="current" hidden={!active}><header><BoardSwitch mode={mode} onChange={setMode}/></header><main>{mode==='terminal'?<TerminalBoard {...props} active={active} disabled={disabled}/>:<textarea id="chat"/>}</main></div><div id="hidden" hidden><TerminalBoard {...props} active={false}/></div></>}
      createRoot(document.getElementById('root')).render(<Scene/>);window.keys=[];document.addEventListener('keydown',e=>{if(e.ctrlKey&&e.key==='o')keys.push(e.defaultPrevented)});
    `, resolveDir: fileURLToPath(new URL('../src', import.meta.url)), loader: 'jsx' }, bundle: true, format: 'iife', outfile: path.join(dir, 'app.js'), logLevel: 'silent' });
    writeFileSync(path.join(dir, 'index.html'), '<!doctype html><div id="root"></div><script src="./app.js"></script>');
    writeFileSync(path.join(dir, 'driver.cjs'), `const {app,BrowserWindow}=require('electron'),fs=require('node:fs'),assert=require('node:assert/strict');
      app.setPath('home',${JSON.stringify(home)});app.setPath('userData',${JSON.stringify(userData)});
      assert.equal(app.getPath('home'),${JSON.stringify(home)});assert.equal(app.getPath('userData'),${JSON.stringify(userData)});
      const delay=ms=>new Promise(r=>setTimeout(r,ms));let w;const states=[];const js=s=>w.webContents.executeJavaScript(s,true);
      const until=async(s)=>{for(let i=0;i<100;i++){if(await js(s))return;await delay(20)}throw Error('timeout: '+s)};
      const click=async selector=>{const r=await js('(()=>{const r=document.querySelector('+JSON.stringify(selector)+').getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');for(const type of ['mouseDown','mouseUp'])w.webContents.sendInputEvent({type,...r,button:'left',clickCount:1});await delay(100)};
      const key=async()=>{for(const type of ['keyDown','keyUp'])w.webContents.sendInputEvent({type,keyCode:'o',modifiers:['control']});await delay(100)};
      const check=async(label,expanded,handled)=>{const state=await js('({focus:document.activeElement.className,expanded:[...document.querySelectorAll("#current .board-more")].map(b=>b.getAttribute("aria-expanded")),hidden:[...document.querySelectorAll("#hidden .board-more")].map(b=>b.getAttribute("aria-expanded")),handled:keys.at(-1)})');states.push({label,...state});assert.deepEqual(state.expanded,expanded,label);assert.deepEqual(state.hidden,['false','false'],label+' hidden');if(handled!==undefined)assert.equal(state.handled,handled,label+' handled')};
      app.whenReady().then(async()=>{try{
        w=new BrowserWindow({show:false,width:1100,height:900,webPreferences:{contextIsolation:true,nodeIntegration:false}});await w.loadFile(${JSON.stringify(path.join(dir, 'index.html'))});await until('!!document.querySelector("[aria-label=切换到终端]")');
        await click('#current [aria-label=切换到终端]');await key();await check('direct after switch',['true','true'],true);await key();await check('second press',['false','false'],true);
        await click('#current [aria-label=回到对话]');await key();await check('conversation',[],false);
        await click('#disable');await click('#current [aria-label=切换到终端]');await key();await check('disabled composer',['true','true'],true);
        await click('#activate');await key();await check('inactive device',['true','true'],false);
        await click('#activate');await key();await check('reactivated device',['false','false'],true);
        fs.writeFileSync(${JSON.stringify(path.join(dir, 'result.json'))},JSON.stringify({pass:true,states}));
      }catch(error){fs.writeFileSync(${JSON.stringify(path.join(dir, 'result.json'))},JSON.stringify({pass:false,error:error.stack,states}));}finally{app.quit()}});
    `);
    const result = spawnSync(testElectron(), [path.join(dir, 'driver.cjs')], { encoding: 'utf8', timeout: 35000, env: { HOME: home, PATH: process.env.PATH, TMPDIR: dir, LANG: 'en_US.UTF-8', ...(process.platform === 'darwin' ? { CFFIXED_USER_HOME: home } : {}) } });
    const report = JSON.parse(readFileSync(path.join(dir, 'result.json'), 'utf8'));
    assert.equal(report.pass, true, JSON.stringify(report)); assert.equal(result.status, 0, result.stderr);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('board draws a flow kind raw as its own gray row with the raw mark', () => {
  const [row] = boardRows({ ...base, flow: { kind: 'raw', text: 'system/status · requesting' } });
  assert.equal(row.kind, 'raw');
  assert.equal(row.text, 'system/status · requesting');
});

test('turn items carry raw flow rows too', () => {
  const rows = boardRows({ ...base, turn: { items: [
    { type: 'flow', id: 'r1', kind: 'raw', text: 'zz_probe · x' },
  ], durationMs: 1000 } });
  assert.equal(rows[0].kind, 'raw');
});

test('the terminal row mark for raw differs from note', async () => {
  const src = readFileSync(fileURLToPath(new URL('../src/TerminalBoard.jsx', import.meta.url)), 'utf8');
  assert.match(src, /raw:\s*'°'/);
});

test('FlowEvent renders nothing for kind raw — the conversation view stays quiet', async t => {
  const raw = await draw(t, FlowEvent, { event: { kind: 'raw', text: 'zz_probe · x', ts: '2026-01-01T00:00:00Z' } });
  assert.equal(raw.html(), '');
  const process = await draw(t, FlowEvent, { event: { kind: 'process', text: 'stderr · hi', ts: '2026-01-01T00:00:00Z' } });
  assert.equal(process.root.querySelector('.flow-event.flow-process .flow-text')?.textContent, 'stderr · hi', 'ordinary flow kinds still render');
});
