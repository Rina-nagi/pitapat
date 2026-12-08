import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import React from 'react';
import { controlNodes } from './control-fixture.mjs';
import { overlayFixture } from './overlay-fixture.mjs';
import { themeEnvironment } from './theme-environment.mjs';

const require = createRequire(import.meta.url);
const { buildSync } = require('esbuild');
const codes = new Map();

export function load(file, name = 'default', hooks = React, env = {}) {
  if (!codes.has(file)) {
    codes.set(file, buildSync({
      entryPoints: [fileURLToPath(new URL(`../src/${file}`, import.meta.url))],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
      external: ['react', 'react-dom'],
      loader: { '.css': 'empty', '.md': 'text' },
    }).outputFiles[0].text);
  }
  const module = { exports: {} };
  vm.runInNewContext(codes.get(file), {
    ...themeEnvironment,
    module,
    exports: module.exports,
    require: dependency => dependency === 'react' ? hooks : require(dependency),
    AbortController,
    setInterval: () => 0,
    clearInterval: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    cancelAnimationFrame: () => {},
    ...env,
  });
  return name === '*' ? module.exports : module.exports[name];
}

export const nodes = controlNodes;
export const text = tree => typeof tree === 'string' || typeof tree === 'number'
  ? String(tree)
  : React.Children.toArray(tree?.props?.children).map(text).join('');
export const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
export const plain = value => JSON.parse(JSON.stringify(value));

export function mounted(file, initial, name = 'default', env = {}) {
  const slots = [];
  let cursor = 0, effects = [], props = initial;
  function effect(fn, deps) {
    const index = cursor++;
    if (!deps || !slots[index]?.deps || deps.some((dependency, at) => !Object.is(dependency, slots[index].deps[at]))) {
      const prior = slots[index];
      slots[index] = { deps, cleanup: prior?.cleanup };
      effects.push(() => {
        prior?.cleanup?.();
        slots[index].cleanup = fn();
      });
    }
  }
  function memo(create, deps) {
    const index = cursor++, prior = slots[index];
    if (!prior || !deps || deps.length !== prior.deps?.length || deps.some((value, at) => !Object.is(value, prior.deps[at]))) {
      slots[index] = { deps, value: create() };
    }
    return slots[index].value;
  }
  const hooks = {
    ...React,
    useMemo: memo,
    useCallback: (fn, deps) => memo(() => fn, deps),
    useRef(value) {
      const index = cursor++;
      return slots[index] ||= { current: value };
    },
    useId() {
      const index = cursor++;
      return slots[index] ||= `test-id-${index}`;
    },
    useState(value) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof value === 'function' ? value() : value;
      return [slots[index], update => { slots[index] = typeof update === 'function' ? update(slots[index]) : update; }];
    },
    useEffect: effect,
    useLayoutEffect: effect,
    useImperativeHandle(ref, create, deps) {
      effect(() => {
        if (ref == null) return;
        const value = create();
        if (typeof ref === 'function') ref(value); else ref.current = value;
        return () => { if (typeof ref === 'function') ref(null); else ref.current = null; };
      }, deps === undefined ? [Symbol()] : [...deps, ref]);
    },
  };
  const overlays = overlayFixture(hooks, effect => effects.push(effect), env);
  const Component = load(file, name, overlays.react, overlays.environment);
  function render(next) {
    props = { ...props, ...next };
    cursor = 0;
    effects = [];
    const tree = overlays.render(Component(props));
    effects.forEach(run => run());
    return tree;
  }
  return {
    render,
    all: type => nodes(render()).filter(node => node.type === type),
    node: predicate => nodes(render()).find(predicate),
    close: () => { slots.forEach(slot => slot?.cleanup?.()); overlays.close(); },
  };
}
