import test from 'node:test';
import assert from 'node:assert/strict';
import { sideWindowPresentation } from '../src/sideWindowPresentation.js';

const side = { id: 'side-id', displayName: '旧别称 · 主线 · 子题', mouseName: '鼠名来自工作区', brain: { runner: 'pi', provider: 'openai', model: 'gpt-6.1-sol' }, effort: 'high', side: { parent: 'different-main', parentThread: '主线 · 子题' } };
const legacy = { id: side.id, displayName: side.displayName, side: side.side };
for (const [path, input] of [['id', { id: side.id, name: side.displayName }], ['name', { name: side.displayName }]]) {
  for (const [state, sides, expected] of [
    ['present', [side], { name: side.mouseName, thread: side.side.parentThread, brain: side.brain, effort: side.effort }],
    ['legacy', [legacy], { name: side.displayName, thread: undefined }],
    ['unmatched', [], { name: side.displayName, thread: undefined }],
    ['unavailable', null, { name: side.displayName, thread: undefined }],
  ]) test(`side presentation ${path} / ${state}`, () => assert.deepEqual(sideWindowPresentation(sides, input), expected));
}

test('display is independent of the full-name prefix and the parent window name', () => {
  const agents = { 'different-main': { displayName: '不是鼠名的主窗别名' } };
  assert.notEqual(side.mouseName, agents[side.side.parent].displayName);
  assert.notEqual(side.mouseName, side.displayName.split(' · ')[0]);
  assert.deepEqual(sideWindowPresentation([side], { id: side.id, name: side.displayName }), { name: '鼠名来自工作区', thread: '主线 · 子题', brain: side.brain, effort: side.effort });
  const withoutParent = { ...side, side: { parentThread: side.side.parentThread } };
  assert.deepEqual(sideWindowPresentation([withoutParent], { name: side.displayName }), { name: '鼠名来自工作区', thread: '主线 · 子题', brain: side.brain, effort: side.effort });
});

test('id and full-name lookup cannot accidentally match each other', () => {
  assert.deepEqual(sideWindowPresentation([side], { id: side.displayName, name: side.displayName }), { name: side.displayName, thread: undefined });
  assert.deepEqual(sideWindowPresentation([side], { name: side.id }), { name: side.id, thread: undefined });
  assert.deepEqual(sideWindowPresentation([side], { id: side.id, name: '客户端整名不同也按id认' }), { name: side.mouseName, thread: side.side.parentThread, brain: side.brain, effort: side.effort });
});

test('group speakers require exact full names, never prefixes, aliases or trimmed guesses', () => {
  for (const name of ['旧别称', side.mouseName, ` ${side.displayName}`, `${side.displayName} `, '普通窗 · 也有中点']) {
    assert.deepEqual(sideWindowPresentation([side], { name }), { name, thread: undefined });
  }
});

test('empty mouseName and an omitted list preserve complete names without a new thread line', () => {
  const input = { id: side.id, name: side.displayName };
  assert.deepEqual(sideWindowPresentation([{ ...side, mouseName: '' }], input), { name: side.displayName, thread: undefined });
  assert.deepEqual(sideWindowPresentation(undefined, input), { name: side.displayName, thread: undefined });
});

test('presentation never rewrites the roster, full names or held-thread metadata', () => {
  const sides = structuredClone([side, legacy]), before = structuredClone(sides);
  sideWindowPresentation(sides, { id: side.id, name: side.displayName });
  sideWindowPresentation(sides, { name: side.displayName });
  assert.deepEqual(sides, before);
});
