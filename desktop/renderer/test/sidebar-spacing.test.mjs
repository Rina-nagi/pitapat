import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { cssRules } from './theme-contract.mjs';

test('sidebar-spacing-single-owner: conversation CSS cannot reintroduce sidebar rules', () => {
  const sidebar = new Set(['.identity', '.tabs', '.workspace', '.workspace-heading', '.session']);
  const rules = cssRules(readFileSync(new URL('../src/conversation.css', import.meta.url), 'utf8'));
  assert.deepEqual(rules.flatMap(rule => rule.selectors.filter(selector => sidebar.has(selector))), [], 'sidebar-spacing-single-owner');
});
