import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, failOnConsoleErrors, load, mountHook } from './dom-harness.mjs';

failOnConsoleErrors();
const useConversationJump = load('useConversationJump.js');
const useJumpMode = load('useJumpMode.js');
const useWindowBoard = load('useWindowBoard.js');

function useJumpCaller(props) {
  const [view, setView] = React.useState('dashboard');
  const [selection, setSelection] = React.useState(null);
  const { jump, leave } = useConversationJump({
    crew: { agentsReady: true, agents: { kept: {} } }, deviceId: 'local', meetingId: null,
    setTab: () => {}, chooseMeeting: () => {}, onActivateDevice: () => {},
    ...props, view, selected: selection?.windowId ?? null, setView, setSelection,
  });
  return { jump, leave, mode: useJumpMode(jump), view, setView };
}

const navigateTo = section => ({ navigation: { serial: 1, section }, homeOnly: false });

test('a hit in a window the roster no longer has opens straight into its history around the hit, not the latest page', async t => {
  const hook = await mountHook(useJumpCaller, navigateTo({ name: 'conversation', windowId: 'gone', hit: { id: 7 } }));
  t.after(hook.unmount);
  assert.equal(hook.current.view, 'conversation');
  assert.equal(hook.current.jump?.archived, true);
  assert.equal(hook.current.mode.segment, true);
  assert.equal(hook.current.mode.focus, null);
});

test('a hit in the old local group keeps the jump when a home-linked device swaps the group view for the home group', async t => {
  const hook = await mountHook(useJumpCaller, { ...navigateTo({ name: 'conversation', kind: 'group', hit: { id: 3 } }), homeOnly: true });
  t.after(hook.unmount);
  assert.equal(hook.current.view, 'group');
  await act(async () => hook.current.setView('home-group'));
  assert.deepEqual(hook.current.jump?.hit, { id: 3 });
  await hook.rerender({ homeOnly: false });
  assert.equal(hook.current.jump, null);
});

test('a hit in a window saved as a terminal board shows the conversation, and the board switch still returns to the terminal without changing the saved choice', async t => {
  const saved = 'mousecrew:conversation-mode:local:window:kept';
  localStorage.setItem(saved, 'terminal');
  t.after(() => localStorage.removeItem(saved));
  const hook = await mountHook(props => {
    const caller = useJumpCaller(props);
    return { ...caller, board: useWindowBoard('local:window:kept', { jump: caller.jump, leaveJump: caller.leave, conversationOnly: false }) };
  }, navigateTo({ name: 'conversation', windowId: 'kept', hit: { id: 5 } }));
  t.after(hook.unmount);
  assert.equal(hook.current.board.mode, 'conversation');
  await act(async () => hook.current.board.choose('terminal'));
  assert.equal(hook.current.board.mode, 'terminal');
  assert.equal(hook.current.jump?.hit, null);
  assert.equal(localStorage.getItem(saved), 'terminal');
});

test('a jump to a window waits for the device roster: listed opens it, missing falls back to the dashboard, a newer navigation while waiting wins', async t => {
  const waiting = { agentsReady: false, agents: {} }, open = { name: 'conversation', windowId: 'main' };
  for (const [ready, next, view, place] of [
    [{ agentsReady: true, agents: { main: {} } }, null, 'conversation', 'window:main'],
    [{ agentsReady: true, agents: {} }, null, 'dashboard', undefined],
    [{ agentsReady: true, agents: { main: {}, other: {} } }, { serial: 2, section: { name: 'conversation', windowId: 'other' } }, 'conversation', 'window:other'],
  ]) {
    const hook = await mountHook(useJumpCaller, { ...navigateTo(open), crew: waiting });
    await act(async () => hook.current.setView('files'));
    await hook.rerender({ crew: { ...waiting } });
    assert.equal(hook.current.view, 'files'); assert.equal(hook.current.jump, null);
    if (next) await hook.rerender({ navigation: next });
    await hook.rerender({ crew: ready });
    assert.equal(hook.current.view, view); assert.equal(hook.current.jump?.place, place);
    await hook.unmount();
  }
});
