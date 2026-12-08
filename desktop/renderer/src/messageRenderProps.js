import { useLayoutEffect, useMemo, useRef } from 'react';

export function sameMessageProps(left, right) {
  if (Object.is(left, right)) return true;
  if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false;
  const prototype = Object.getPrototypeOf(left);
  if (prototype !== Object.getPrototypeOf(right) || ![Object.prototype, Array.prototype].includes(prototype)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && sameMessageProps(left[key], right[key]));
}

function functionPaths(props) {
  return JSON.stringify([
    ...Object.keys(props).filter(key => typeof props[key] === 'function').map(key => [key]),
    ...Object.keys(props.message || {}).filter(key => typeof props.message[key] === 'function').map(key => ['message', key]),
  ]);
}

function currentCallback(committed, path) {
  return (...args) => path.reduce((value, key) => value?.[key], committed.current)?.(...args);
}

function stableValues(values, prefix, callbacks) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, typeof value === 'function' ? callbacks.get([...prefix, key].join('.')) : value]));
}

export function useMessageProps(props) {
  const committed = useRef(props);
  useLayoutEffect(() => { committed.current = props; });
  const paths = functionPaths(props);
  const callbacks = useMemo(() => new Map(JSON.parse(paths).map(path => [path.join('.'), currentCallback(committed, path)])), [paths]);
  const result = stableValues(props, [], callbacks);
  if (props.message) result.message = stableValues(props.message, ['message'], callbacks);
  return result;
}
