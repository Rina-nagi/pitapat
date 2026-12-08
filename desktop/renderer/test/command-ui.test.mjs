import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, all, button, click, dispatch, failOnConsoleErrors, load, mount, settled, type } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const Composer = load('Composer.jsx'), CommandPicker = load('CommandPicker.jsx'), CommandOutput = load('CommandOutput.jsx'), ChatMessage = load('Conversation.jsx');

const picker = root => root.querySelector('.command-picker');
const filterBox = root => root.querySelector('.command-picker-filter-input');
const filterLine = root => root.querySelector('.command-picker-filter').textContent;
const rows = root => all(root, '[role="option"]');
const rowNames = root => rows(root).map(node => node.querySelector('code').textContent);
const row = (root, name) => rows(root).find(node => node.querySelector('code').textContent === name);
const activeRow = root => rows(root).findIndex(node => node.getAttribute('aria-selected') === 'true');
const commandButton = root => button(root, '命令行');
const key = (node, name, init = {}) => dispatch(node, new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...init }));
const press = node => dispatch(node, new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
const later = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };

async function draw(t, Component, props) {
  const view = await mount(h(Component, props));
  t.after(view.unmount); await settled();
  return {
    root: view.container,
    async update(next) { props = { ...props, ...next }; await view.rerender(h(Component, props)); await settled(); },
  };
}

const COMMANDS = {
  known: true,
  commands: [
    { name: 'usage', description: '看额度', execution: 'local' },
    { name: 'skill:compaction', description: '写压缩块', execution: 'model' },
    { name: 'mystery', execution: 'unknown' },
  ],
};

function composerProps(overrides = {}) {
  return {
    value: '', onChange() {}, onSend() {}, onAbort() {},
    running: false, pending: false, disabled: false, recipient: '小鼠',
    runner: 'claude', provider: 'claude', capabilities: { slashCommands: true, liveCommandList: false, modelSelection: true, modelRequired: false }, launchReady: true,
    onSaveSettings() {}, model: 'opus', effort: '',
    attachments: [], attachmentsAllowed: true, onAddFiles() {}, onRemoveAttachment() {},
    ...overrides,
  };
}

async function composer(t, overrides) {
  const changes = [], { value, onChange, ...props } = composerProps(overrides);
  let setDraft;
  function Draft(rest) {
    const [draft, set] = React.useState(value);
    setDraft = set;
    return h(Composer, { ...rest, value: draft, onChange: next => { changes.push(next); onChange(next); set(next); } });
  }
  const view = await draw(t, Draft, props);
  return {
    ...view, changes,
    field: () => view.root.querySelector('textarea'),
    async draft(next) { await act(async () => setDraft(next)); await settled(); },
  };
}

const pickerProps = overrides => ({ state: COMMANDS, capabilities: { liveCommandList: true }, filter: '', active: 0, onHover() {}, onPick() {}, ...overrides });
const withCommands = overrides => ({ onSendCommand: async () => ({ ok: true }), onListCommands: async () => COMMANDS, ...overrides });

test('the command button only exists where commands can go, and greys with a reason when the backend is old', async t => {
  const without = await composer(t);
  assert.equal(commandButton(without.root) === undefined, true, 'no onSendCommand, no button');
  assert.equal(without.root.querySelector('[aria-label="命令行"]') === null, true, 'nothing else wears the label either');
  const grey = await composer(t, withCommands({ commandsSupported: false }));
  assert.equal(commandButton(grey.root).disabled, true);
  assert.equal(grey.root.querySelector('[aria-description="那台的后台升级以后才有"]') !== null, true);
  const ready = await composer(t, withCommands());
  assert.equal(commandButton(ready.root).disabled, false);
});

test('the picker lists labels and empty/unknown states in her words', async t => {
  const listed = await draw(t, CommandPicker, pickerProps());
  const tags = all(listed.root, '[class^="command-picker-tag"]').map(node => [node.className, node.textContent]);
  assert.deepEqual(tags, [
    ['command-picker-tag local', '当场出结果'],
    ['command-picker-tag model', '交给小机'],
    ['command-picker-tag unknown', '不确定'],
  ]);
  const asleepPi = await draw(t, CommandPicker, pickerProps({ state: { known: false, commands: [] } }));
  assert.match(asleepPi.root.textContent, /小机睡着了，先跟它说一句话，清单才拿得到/);
  const coldClaude = await draw(t, CommandPicker, pickerProps({ state: { known: false, commands: [] }, capabilities: { liveCommandList: false } }));
  assert.match(coldClaude.root.textContent, /这个窗口还没起过，说一句话以后就有清单/);
  const empty = await draw(t, CommandPicker, pickerProps({ state: { known: true, commands: [] } }));
  assert.match(empty.root.textContent, /这个窗口没有能用的命令/);
  const filteredOut = await draw(t, CommandPicker, pickerProps({ filter: 'zzz' }));
  assert.match(filteredOut.root.textContent, /没有配得上这个名字的命令/);
  const loading = await draw(t, CommandPicker, pickerProps({ state: 'loading' }));
  assert.match(loading.root.textContent, /问小机要清单/);
});

test('typing "/" opens the picker and asks the backend fresh; Escape closes it', async t => {
  let asked = 0;
  const reply = later();
  const c = await composer(t, withCommands({ onListCommands: () => { asked++; return reply.promise; } }));
  await type(c.field(), '/');
  assert.ok(picker(c.root), 'the picker opens on a bare "/"');
  assert.match(picker(c.root).textContent, /问小机要清单/);
  await settled(() => reply.resolve(COMMANDS));
  assert.equal(asked, 1);
  assert.deepEqual(rowNames(c.root), ['/usage', '/skill:compaction', '/mystery'], 'the fetched list reaches the picker');
  assert.deepEqual(rows(c.root).map(node => [node.querySelector('.command-picker-desc')?.textContent ?? null, node.querySelector('.command-picker-tag').textContent]),
    [['看额度', '当场出结果'], ['写压缩块', '交给小机'], [null, '不确定']], 'descriptions and run labels ride along');
  await key(c.field(), 'Escape');
  assert.equal(picker(c.root) === null, true);
  await type(c.field(), '');
  assert.equal(picker(c.root) === null, true);
  await type(c.field(), '/'); await settled();
  assert.equal(asked, 2, 'every open asks again, never a cached list');
});

test('picking a command fills the input without sending; typed text filters the list', async t => {
  let sent = false, commandSent = false;
  const c = await composer(t, withCommands({ onSend: () => { sent = true; }, onSendCommand: async () => { commandSent = true; return { ok: true }; } }));
  await type(c.field(), '/'); await settled();
  await type(c.field(), '/us'); await settled();
  assert.equal(filterLine(c.root), '/us');
  assert.deepEqual(rowNames(c.root), ['/usage']);
  await press(row(c.root, '/usage'));
  assert.deepEqual(c.changes.at(-1), '/usage', 'the pick lands in the input, not on the wire');
  assert.equal(sent, false);
  assert.equal(commandSent, false, 'nor as a command');
  assert.equal(picker(c.root) === null, true, 'picking closes the picker');
});

test('arrow keys move the active row and Enter picks it', async t => {
  const c = await composer(t, withCommands());
  await type(c.field(), '/'); await settled();
  assert.equal(activeRow(c.root), 0);
  await key(c.field(), 'ArrowDown');
  assert.equal(activeRow(c.root), 1);
  await key(c.field(), 'ArrowUp');
  assert.equal(activeRow(c.root), 0);
  await key(c.field(), 'ArrowDown');
  await key(c.field(), 'Enter');
  assert.deepEqual(c.changes.at(-1), '/skill:compaction');
});

test('the button-opened picker filters through its own box and never touches the draft', async t => {
  let sent = 0;
  const c = await composer(t, withCommands({ onSend: () => { sent++; }, onSendCommand: async () => { sent++; return { ok: true }; } }));
  await click(commandButton(c.root)); await settled();
  assert.ok(picker(c.root), 'the button opens the picker');
  assert.ok(filterBox(c.root), 'the button entry grows a real filter box');
  assert.equal(filterBox(c.root).value, '');
  await key(filterBox(c.root), 'ArrowDown');
  assert.equal(activeRow(c.root), 1);
  await key(filterBox(c.root), 'ArrowUp');
  assert.equal(activeRow(c.root), 0);
  await key(filterBox(c.root), 'ArrowDown');
  await type(filterBox(c.root), 'us'); await settled();
  assert.ok(picker(c.root), 'filtering keeps the list open');
  assert.equal(filterBox(c.root).value, 'us');
  assert.deepEqual(rowNames(c.root), ['/usage'], 'the box really filters the list');
  assert.equal(activeRow(c.root), 0, 'filtering resets the highlight');
  assert.deepEqual(c.changes, [], 'the draft is never touched while filtering');
  await press(row(c.root, '/usage'));
  assert.deepEqual(c.changes.at(-1), '/usage', 'the pick lands in the input');
  assert.equal(sent, 0, 'picking only fills the draft — nothing is sent');
  assert.equal(picker(c.root) === null, true, 'picking closes the picker');
});

test('the button in command mode keeps the textarea driving, and a typed slash takes the filter back', async t => {
  const c = await composer(t, withCommands({ value: '/us' }));
  await click(commandButton(c.root)); await settled();
  assert.equal(filterBox(c.root) === null, true, 'command mode stays on the textarea');
  assert.equal(filterLine(c.root), '/us');

  const idle = await composer(t, withCommands());
  await click(commandButton(idle.root)); await settled();
  assert.ok(filterBox(idle.root));
  await type(idle.field(), '/us'); await settled();
  assert.equal(filterBox(idle.root) === null, true, 'a slash typed in the field takes the filter back');
  assert.equal(filterLine(idle.root), '/us');
});

test('typing in the field over a button-opened picker lends the slash and keeps filtering', async t => {
  const c = await composer(t, withCommands());
  await click(commandButton(c.root)); await settled();
  assert.ok(filterBox(c.root));
  await type(c.field(), 'us'); await settled();
  assert.ok(picker(c.root), 'the list survives typing in the field');
  assert.equal(filterLine(c.root), '/us');
  assert.equal(filterBox(c.root) === null, true, 'the field is driving now');
  assert.deepEqual(c.changes, ['/us'], 'the keystroke became the start of a command, never a plain draft');
});

test('the filter box never submits the form: Enter without matches is consumed and sends nothing', async t => {
  for (const [name, state] of [
    ['no matches', { ...COMMANDS }],
    ['list still loading', 'loading'],
    ['list unknown (window asleep)', { known: false, commands: [] }],
    ['list known but empty', { known: true, commands: [] }],
  ]) {
    const calls = [];
    const view = await draw(t, CommandPicker, {
      state, capabilities: { liveCommandList: false }, filter: name === 'no matches' ? 'zzz' : '', active: 0,
      filterEditable: true,
      onFilterChange: value => calls.push(['filter', value]),
      onPick: item => calls.push(['pick', item.name]),
      onClose: () => calls.push(['close']),
      onNavigate() {}, onHover() {},
    });
    const box = filterBox(view.root);
    assert.ok(box, `${name}: the filter box renders`);
    const enter = await key(box, 'Enter');
    assert.equal(enter.defaultPrevented, true, `${name}: Enter's default (form submit) is consumed`);
    assert.deepEqual(calls, [], `${name}: nothing is picked, closed, or sent`);
  }
});

test('a leading space over a button-opened picker stays plain speech, verbatim', async t => {
  const c = await composer(t, withCommands());
  await click(commandButton(c.root)); await settled();
  assert.ok(filterBox(c.root));
  await type(c.field(), ' /usage'); await settled();
  assert.deepEqual(c.changes, [' /usage'], 'her text lands verbatim — no slash is lent over a leading space');
  assert.equal(picker(c.root) === null, true, 'plain speech closes the picker');
  assert.equal(c.root.querySelector('.command-badge') === null, true, 'a leading space never wears the command badge');
});

test('the editable filter box filters, navigates, picks without sending, and Escape closes', async t => {
  const calls = [];
  const view = await draw(t, CommandPicker, {
    state: COMMANDS, capabilities: { liveCommandList: false }, filter: 'us', active: 0,
    filterEditable: true,
    onFilterChange: value => calls.push(['filter', value]),
    onNavigate: step => calls.push(['nav', step]),
    onPick: item => calls.push(['pick', item.name]),
    onClose: () => calls.push(['close']),
    onHover() {},
  });
  const box = filterBox(view.root);
  assert.ok(box, 'the top line is a real input when opened from the button');
  assert.equal(box.value, 'us');
  const options = rows(view.root);
  assert.equal(options.length, 1, 'the list is filtered to the matching command');
  assert.match(options[0].textContent, /usage/);
  await type(box, 'usa');
  await key(box, 'ArrowDown');
  await key(box, 'Enter');
  await key(box, 'Escape');
  assert.deepEqual(calls, [['filter', 'usa'], ['nav', 1], ['pick', 'usage'], ['close']]);
  const fieldDriven = await draw(t, CommandPicker, { state: COMMANDS, capabilities: { liveCommandList: false }, filter: 'us', active: 0, onHover() {}, onPick() {} });
  assert.equal(filterBox(fieldDriven.root) === null, true, 'the "/" entry keeps the read-only filter line');
});

test('command mode shows the badge and hint, disables the paperclip, and a leading space stays plain speech', async t => {
  const c = await composer(t, withCommands({ value: '/usage' }));
  const paperclip = () => button(c.root, '添加图片或文件');
  assert.equal(all(c.root, '.command-badge').some(node => node.textContent === '命令'), true);
  assert.match(c.root.textContent, /开头带个空格就是普通的话/);
  assert.equal(paperclip().disabled, true);
  assert.equal(all(c.root, '[class*="command-input"]').length > 0, true);
  await c.draft(' /usage');
  assert.equal(c.root.querySelector('.command-badge') === null, true);
  assert.equal(paperclip().disabled, false);
  await c.draft('/usage'); await c.update({ onSendCommand: undefined });
  assert.equal(c.root.querySelector('.command-badge') === null, true, 'where commands cannot go, "/"-text is plain text');
});

test('sending in command mode goes to onSendCommand, never onSend; rejections keep the draft and say why', async t => {
  let sent = false, command;
  const c = await composer(t, withCommands({
    value: '/compact',
    onSend: () => { sent = true; },
    onSendCommand: async text => {
      command = text;
      return { ok: false, status: 409, error: '/compact changes shell-owned session or model state; use the existing window control instead' };
    },
  }));
  await key(c.field(), 'Enter'); await settled();
  assert.equal(command, '/compact');
  assert.equal(sent, false, 'command mode never touches the chat path');
  assert.match(c.root.querySelector('[role="alert"]').textContent, /这个用右下角那个按钮（压缩）/);
  assert.equal(c.field().value, '/compact', 'the refused command stays in the box');
  assert.deepEqual(c.changes, [], 'the draft is never cleared or rewritten');
});

test('busy composer sends text, attachments and commands through the usual path; empty stays stop', async t => {
  const calls = [];
  const c = await composer(t, { running: true, value: '还有一句',
    onSend: () => calls.push('chat'), onAbort: () => calls.push('stop'),
    onSendCommand: async value => { calls.push(value); return { ok: true }; },
  });
  const send = () => c.root.querySelector('.composer-send');
  const enter = init => key(c.field(), 'Enter', init);
  assert.equal(send().getAttribute('aria-label'), 'Send message');
  assert.equal(send().type, 'submit'); assert.equal(send().disabled, false);
  await enter(); assert.deepEqual(calls, ['chat']);
  await enter({ isComposing: true }); assert.deepEqual(calls, ['chat']);
  await c.draft('/usage'); await enter(); await settled();
  assert.deepEqual(calls, ['chat', '/usage']);
  await c.draft(''); await c.update({ attachments: [{ id: 'file', file: new File(['hello'], 'note.txt', { type: 'text/plain' }) }] });
  assert.equal(send().getAttribute('aria-label'), 'Send message');
  await click(send()); await settled();
  assert.deepEqual(calls, ['chat', '/usage', 'chat']);
  await c.draft('  '); await c.update({ attachments: [] });
  assert.equal(send().getAttribute('aria-label'), 'Interrupt reply'); assert.equal(send().type, 'button');
  await enter(); assert.equal(calls.length, 3);
  await click(send()); assert.equal(calls.at(-1), 'stop');
  for (const lock of ['pending', 'disabled']) {
    await c.draft('还不能发送'); await c.update({ [lock]: true });
    assert.equal(send().disabled, true); assert.equal(c.field().disabled, true); await enter();
    assert.equal(calls.length, 4); await c.update({ [lock]: false });
  }
  await c.update({ running: false }); await enter(); assert.equal(calls.at(-1), 'chat');
});

test('a sent command clears the error line and stays out of the picker', async t => {
  let reply = { ok: false, error: '命令没有发出去' };
  const c = await composer(t, withCommands({ onSendCommand: async () => reply }));
  await type(c.field(), '/'); await settled();
  await type(c.field(), '/usage 今天'); await settled();
  assert.ok(picker(c.root), 'the picker is still up while the command takes an argument');
  await key(c.field(), 'Enter'); await settled();
  assert.equal(c.root.querySelector('[role="alert"]') !== null, true, 'a refused command leaves an error line first');
  reply = { ok: true };
  await key(c.field(), 'Enter'); await settled();
  assert.equal(c.root.querySelector('[role="alert"]') === null, true);
  assert.equal(picker(c.root) === null, true);
});

test('history command rows render as one monospace line with a marker and time', async t => {
  const message = {
    id: 'm1', role: 'user', name: 'You', text: '/usage 今天', command: 'usage',
    date: '2026-01-01T13:07:00Z', phase: 'done', attachments: [],
  };
  const h1 = await draw(t, ChatMessage, { message, showTraces: true });
  const line = h1.root.querySelector('.command-row');
  assert.ok(line, 'the command row renders');
  assert.match(line.textContent, /命令/);
  assert.equal(line.querySelector('code').textContent, '/usage 今天');
  assert.ok(line.querySelector('time'), 'the send time rides along');
  assert.equal(line.querySelector('time').getAttribute('datetime'), new Date(message.date).toISOString(), 'the time is when it was sent');
  const plain = await draw(t, ChatMessage, {
    message: { id: 'm2', role: 'user', name: 'You', text: '普通的话', date: '2026-01-01T13:08:00Z', phase: 'done', attachments: [] },
    showTraces: true,
  });
  assert.equal(plain.root.querySelector('.command-row') === null, true, 'plain rows stay plain');
  const output = await draw(t, ChatMessage, {
    message: { id: 'm3', role: 'system', name: 'system', text: '额度还有 80%', commandOutput: { command: 'usage' }, date: '2026-01-01T13:09:00Z', phase: 'done', attachments: [] },
    showTraces: true,
  });
  const block = output.root.querySelector('.command-output');
  assert.ok(block, 'the output block renders');
  assert.equal(block.querySelector('pre').textContent, '额度还有 80%');
  assert.equal(block.dataset.command, 'usage');
});

test('a queued command row says so on the row, and goes quiet when the turn comes', async t => {
  const queued = await draw(t, ChatMessage, {
    message: {
      id: 'q1', role: 'user', name: 'You', text: '/usage', command: 'usage',
      date: '2026-01-01T13:07:00Z', phase: 'done', optimistic: true, queueAhead: 2, attachments: [],
    },
    showTraces: true,
  });
  const line = queued.root.querySelector('.command-row');
  assert.ok(line, 'the command row renders');
  assert.match(line.textContent, /queued · 2 turns ahead/, 'the queue position rides on the command row');
  assert.equal(line.querySelector('.command-queue-state').textContent, 'queued · 2 turns ahead', 'the mark that goes quiet later is this one');
  const single = await draw(t, ChatMessage, {
    message: {
      id: 'q2', role: 'user', name: 'You', text: '/usage', command: 'usage',
      date: '2026-01-01T13:07:00Z', phase: 'done', optimistic: true, queueAhead: 1, attachments: [],
    },
    showTraces: true,
  });
  assert.match(single.root.querySelector('.command-row').textContent, /queued · 1 turn ahead/);
  const running = await draw(t, ChatMessage, {
    message: {
      id: 'q3', role: 'user', name: 'You', text: '/usage', command: 'usage',
      date: '2026-01-01T13:07:00Z', phase: 'done', optimistic: true, attachments: [],
    },
    showTraces: true,
  });
  assert.equal(running.root.querySelector('.command-queue-state') === null, true, 'no position, no mark');
});

test('command output folds past six lines and expands to the exact full text', async t => {
  const longText = Array.from({ length: 9 }, (_, i) => `第 ${i + 1} 行`).join('\n');
  const folded = await draw(t, CommandOutput, { text: longText, command: 'usage' });
  const details = folded.root.querySelector('details');
  assert.ok(details, 'long output folds');
  assert.equal(details.open, false, 'starts collapsed');
  assert.equal(folded.root.querySelector('.command-output-preview').textContent, Array.from({ length: 6 }, (_, i) => `第 ${i + 1} 行`).join('\n'));
  assert.match(folded.root.textContent, /还有 3 行 · 点开看全文/);
  // happy-dom opens <details> mid-bubble, before React's root listener can cancel the click; a browser opens only an uncancelled click.
  const opening = await dispatch(details.querySelector('summary'), new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
  assert.equal(opening.defaultPrevented, false, 'nothing cancels the click on the summary');
  assert.equal(details.open, true, 'clicking the summary opens it');
  assert.equal(folded.root.querySelector('.command-output-full').textContent, longText);
  const shortText = '一行\n两行';
  const flat = await draw(t, CommandOutput, { text: shortText, command: 'usage' });
  assert.equal(flat.root.querySelector('details') === null, true, 'short output stays flat');
  assert.equal(flat.root.querySelector('pre').textContent, shortText);
});
