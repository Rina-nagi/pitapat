import test from 'node:test';
import assert from 'node:assert/strict';
import { attachTerminalWebgl } from '../src/terminalWebgl.js';

function fixture(fail) {
  const instances = [], contexts = [], calls = [];
  const document = { createElement(name) { return { localName: name }; } };
  const host = { ownerDocument: document, querySelectorAll() { return contexts.filter(c => !c.removed).map(c => ({ getContext: () => c })); } };
  class Addon {
    constructor() { if (fail === 'constructor') throw Error('no GPU'); this.context = { removed: false, lost: false, getExtension() { return { loseContext: () => { this.lost = true; } }; } }; instances.push(this); }
    activate() { if (fail === 'activate') throw Error('WebGL2 unavailable'); contexts.push(this.context); calls.push('activate'); }
    onContextLoss(fn) { this.listener = fn; return { dispose: () => { this.listener = null; } }; }
    dispose() { this.context.removed = true; calls.push('addon-dispose'); }
  }
  const terminal = { output: 'keep history', loadAddon(addon) { addon.activate(); }, dispose() { calls.push('terminal-dispose'); } };
  return { terminal, host, Addon, instances, contexts, calls };
}

test('lost WebGL is replaced, old resources released and output never cleared; final disposal stops recovery', () => {
  const f = fixture(), factory = f.host.ownerDocument.createElement;
  const lifecycle = attachTerminalWebgl(f.terminal, f.host, 'test-only', f.Addon);
  assert.equal(f.instances.length, 1);
  const stale = f.instances[0].listener;
  stale();
  assert.equal(f.instances.length, 2);
  assert.equal(f.contexts[0].lost, true);
  assert.equal(f.contexts[0].removed, true);
  assert.equal(f.instances[0].listener, null);
  assert.equal(f.terminal.output, 'keep history');
  assert.equal(f.host.ownerDocument.createElement, factory);
  lifecycle.dispose(); stale();
  assert.equal(f.instances.length, 2);
  assert.equal(f.contexts[1].lost, true);
  assert.equal(f.instances[1].listener, null);
  assert.ok(f.calls.indexOf('terminal-dispose') < f.calls.lastIndexOf('addon-dispose'));
});

for (const failure of ['constructor', 'activate']) {
  test(`WebGL ${failure} failure leaves the terminal usable and disposable`, () => {
    const f = fixture(failure), factory = f.host.ownerDocument.createElement;
    const lifecycle = attachTerminalWebgl(f.terminal, f.host, 'test-only', f.Addon);
    assert.equal(f.terminal.output, 'keep history');
    assert.equal(f.host.ownerDocument.createElement, factory);
    assert.ok(!f.calls.includes('terminal-dispose'));
    lifecycle.dispose();
    assert.ok(f.calls.includes('terminal-dispose'));
    if (failure === 'activate') assert.equal(f.instances[0].context.removed, true);
  });
}
