import React from 'react';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { overlayFixture } from './overlay-fixture.mjs';
import { controlNodes } from './control-fixture.mjs';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild'), sources = new Map();
export const text = node => typeof node === 'string' || typeof node === 'number' ? String(node) : React.Children.toArray(node?.props?.children).map(text).join('');
export function mountLoginImport(file, initial) {
  const slots = [], cleanups = [], listeners = new Map(); let cursor = 0, effects = [], props = initial;
  const hooks = { ...React,
    useState(value) { const i = cursor++; if (!(i in slots)) slots[i] = typeof value === 'function' ? value() : value; return [slots[i], value => { slots[i] = typeof value === 'function' ? value(slots[i]) : value; }]; },
    useRef(value) { return slots[cursor++] ||= { current: value }; },
    useSyncExternalStore(subscribe, snapshot) { cursor++; return snapshot(); },
    useEffect(fn, deps) { const i = cursor++; if (!slots[i] || deps.some((value, n) => !Object.is(value, slots[i][n]))) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } },
    useLayoutEffect(fn, deps) { hooks.useEffect(fn, deps); },
  };
  const overlays = overlayFixture(hooks, effect => effects.push(effect), { window: { addEventListener(name, fn) { listeners.set(name, fn); }, removeEventListener(name, fn) { if (listeners.get(name) === fn) listeners.delete(name); } } });
  if (!sources.has(file)) sources.set(file, buildSync({ entryPoints: [fileURLToPath(new URL(`../src/${file}`, import.meta.url))], bundle: true, platform: 'node', format: 'cjs', write: false, external: ['react', 'react-dom'], loader: { '.css': 'empty' } }).outputFiles[0].text);
  const module = { exports: {} };
  vm.runInNewContext(sources.get(file), { module, exports: module.exports, require: name => name === 'react' ? overlays.react : require(name), AbortController, setTimeout, clearTimeout, ...overlays.environment });
  return {
    render(next) { props = { ...props, ...next }; cursor = 0; effects = []; const tree = overlays.render(module.exports.default(props)); effects.forEach(fn => fn()); return tree; },
    event(name) { const event = { prevented: false, preventDefault() { this.prevented = true; } }; listeners.get(name)?.(event); return event; },
    close() { cleanups.forEach(fn => fn?.()); overlays.close(); },
    nodes: controlNodes,
  };
}
