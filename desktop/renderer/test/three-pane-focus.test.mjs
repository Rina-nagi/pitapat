import test from 'node:test';
import assert from 'node:assert/strict';
import { act, failOnConsoleErrors } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';

failOnConsoleErrors();

test('picking a window row or Dashboard in the floating column hands focus to the sidebar toggle before the column hides', async t => {
  const width = window.innerWidth;
  window.happyDOM.setInnerWidth(1024);
  t.after(() => act(async () => window.happyDOM.setInnerWidth(width)));
  const h = await appHarness(t);
  await act(async () => document.querySelector('.inspector-toggle').click()); await h.settle();
  const toggle = document.querySelector('.window-sidebar-toggle'), desktop = document.querySelector('.desktop:not([hidden])');
  assert.equal(toggle.getAttribute('aria-label'), '展开侧栏', 'the order panel folds the column');
  const pickInFloating = async target => {
    await act(async () => toggle.click()); await h.settle();
    assert.ok(desktop.classList.contains('sidebar-floating'), 'the column floats');
    await act(async () => target().focus()); await act(async () => target().click()); await h.settle();
    assert.equal(desktop.classList.contains('sidebar-floating'), false, 'the pick puts the column back');
  };
  await pickInFloating(() => h.windowButton('local'));
  assert.equal(document.activeElement, toggle, 'a window row');
  await pickInFloating(() => document.querySelector('.sidebar-home'));
  assert.equal(document.activeElement, toggle, 'Dashboard');
});
