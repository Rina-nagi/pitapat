import test from 'node:test';
import assert from 'node:assert/strict';
import { act, failOnConsoleErrors, type } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';

failOnConsoleErrors();

const noMessageHits = ({ route }) => route === '/api/messages/search' ? Response.json({ hits: [], more: false, total: 0 }) : null;

test('opening another device\'s window from the sidebar search hands focus to the same result row on the device now shown', async t => {
  const h = await appHarness(t, { names: { B: '远端那扇' }, reply: noMessageHits });
  await type(h.app('local').querySelector('input[aria-label="搜窗口和聊天记录"]'), '远端'); await h.settle();
  const row = desk => [...h.app(desk).querySelectorAll('.sidebar-search-row')].find(node => node.textContent.includes('远端那扇'));
  assert.ok(row('local') && row('B'), 'both devices list the same result');
  await act(async () => row('local').focus()); await act(async () => row('local').click()); await h.settle();
  assert.equal(h.app('local').hidden, true, 'the device that held focus is hidden');
  assert.equal(document.activeElement, row('B'));
});
