import React from 'react';
import { controlReact } from './control-fixture.mjs';
import { bindOverlayRefs, overlayDocument } from './overlay-dom-fixture.mjs';

const overlays = new Set(['Dialog', 'ConfirmDialog', 'ContextMenu', 'ModelSelector']);
const fixtureTokens = { '--menu-viewport-gap': '8px', '--surface-divider': '#eee5eb', '--border-avatar-overlay': '#ffffffaa', '--ink-avatar-action': '#8a6d83', '--ui': 'sans-serif', '--font-control': '.8125rem' };

export function overlayFixture(hooks, enqueue, environment = {}) {
  const frames = new Map();
  let active = null;
  const document = overlayDocument(environment.document);
  const react = controlReact(new Proxy(hooks, { get(target, key) {
    if (!active || !/^use[A-Z]/.test(String(key))) return target[key];
    if (key === 'useState') return value => {
      const index = active.cursor++, slots = active.slots;
      if (!(index in slots)) slots[index] = typeof value === 'function' ? value() : value;
      return [slots[index], update => { slots[index] = typeof update === 'function' ? update(slots[index]) : update; }];
    };
    if (key === 'useRef') return value => {
      const index = active.cursor++;
      return active.slots[index] ||= { current: value };
    };
    if (key === 'useEffect' || key === 'useLayoutEffect') return (effect, deps) => {
      const index = active.cursor++, slots = active.slots, previous = slots[index];
      if (previous && deps && deps.length === previous.deps?.length && deps.every((value, at) => Object.is(value, previous.deps[at]))) return;
      const slot = { deps, cleanup: previous?.cleanup };
      slots[index] = slot;
      enqueue(() => { previous?.cleanup?.(); slot.cleanup = effect(); return slot.cleanup; });
    };
    throw Error(`Cannot expand overlay ${active.name}: unsupported hook ${String(key)}`);
  } }));
  function expand(tree, path) {
    if (Array.isArray(tree)) {
      const children = tree.map((child, index) => expand(child, `${path}.${index}`));
      return children.every((child, index) => child === tree[index]) ? tree : children;
    }
    if (!React.isValidElement(tree)) return tree;
    if (typeof tree.type === 'function' && overlays.has(tree.type.name)) {
      let frame = frames.get(path);
      if (frame && frame.type !== tree.type) { frame.slots.forEach(slot => slot?.cleanup?.()); frames.delete(path); frame = null; }
      if (!frame) { frame = { name: tree.type.name, type: tree.type, slots: [] }; frames.set(path, frame); }
      frame.seen = true; frame.cursor = 0;
      const previous = active;
      active = frame;
      let rendered;
      try { rendered = tree.type(tree.props); }
      finally { active = previous; }
      if (!React.isValidElement(rendered)) throw Error(`Cannot expand overlay ${frame.name}: expected a real element`);
      const result = expand(rendered, `${path}.rendered`);
      bindOverlayRefs(result, document);
      return tree.key === null ? result : React.cloneElement(result, { key: tree.key });
    }
    if (overlays.has(tree.type?.type?.name)) throw Error('Cannot expand a wrapped overlay component');
    if (!('children' in tree.props)) return tree;
    const children = expand(tree.props.children, `${path}.children`);
    if (children === tree.props.children) return tree;
    return Array.isArray(children) ? React.cloneElement(tree, undefined, ...children) : React.cloneElement(tree, undefined, children);
  }
  return {
    react,
    environment: { window: { addEventListener() {}, removeEventListener() {} }, getComputedStyle: () => ({ getPropertyValue(name) { if (!Object.hasOwn(fixtureTokens, name)) throw Error(`Unknown fixture token: ${name}`); return fixtureTokens[name]; } }), ...environment, document },
    render(tree) {
      for (const frame of frames.values()) frame.seen = false;
      const result = expand(tree, 'root');
      for (const [path, frame] of frames) if (!frame.seen) { frame.slots.forEach(slot => slot?.cleanup?.()); frames.delete(path); }
      return result;
    },
    close() { for (const frame of frames.values()) frame.slots.forEach(slot => slot?.cleanup?.()); frames.clear(); },
  };
}
