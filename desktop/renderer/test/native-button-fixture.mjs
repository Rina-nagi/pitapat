import { copyFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { nativeButtonLedgers } from './native-button-contract.mjs';
import { parseAst } from 'vite';

function* jsxElements(node) {
  if (!node?.type) return;
  if (['JSXElement', 'JSXFragment'].includes(node.type)) yield node;
  for (const value of Object.values(node)) {
    if (Array.isArray(value)) for (const child of value) yield* jsxElements(child);
    else if (value?.type) yield* jsxElements(value);
  }
}

export function insertNativeButton(source, anchor) {
  const start = source.indexOf(anchor);
  if (start < 0 || source.indexOf(anchor, start + 1) >= 0) throw Error(`原生按钮变异锚点缺失或重复：${anchor}`);
  const target = [...jsxElements(parseAst(source, { jsx: true }))].filter(node => node.start >= start).sort((a, b) => a.start - b.start)[0];
  if (!target) throw Error(`原生按钮变异锚点后没有JSX：${anchor}`);
  return source.slice(0, target.start) + '<><button>mutation</button>' + source.slice(target.start, target.end) + '</>' + source.slice(target.end);
}

export function copyNativeButtonLedgers(root) {
  mkdirSync(path.join(root, 'test/fixtures'), { recursive: true });
  for (const file of nativeButtonLedgers) copyFileSync(new URL(`../../../${file}`, import.meta.url), path.join(root, file));
}
