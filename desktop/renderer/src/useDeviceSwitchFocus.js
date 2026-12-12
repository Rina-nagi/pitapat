import { useLayoutEffect, useRef } from 'react';

const pathFrom = (root, node) => {
  const steps = [];
  for (let at = node; at !== root; at = at.parentElement) steps.unshift([...at.parentElement.children].indexOf(at));
  return steps;
};
const nameOf = node => node.getAttribute('aria-label') ?? node.textContent;

function twinIn(desk, node, from) {
  const twin = pathFrom(from, node).reduce((at, index) => at?.children[index], desk);
  return twin && twin.tagName === node.tagName && nameOf(twin) === nameOf(node) ? twin : null;
}

function handOver(desks, selected) {
  const to = desks.get(selected), held = to?.ownerDocument.activeElement;
  const from = [...desks.values()].find(desk => desk !== to && desk.contains(held));
  if (!from) return;
  for (const target of [twinIn(to, held, from), ...to.querySelectorAll('button')]) {
    target?.focus({ preventScroll: true });
    if (to.ownerDocument.activeElement === target) return;
  }
}

export default function useDeviceSwitchFocus(selected) {
  const desks = useRef(new Map());
  // 要在旧那台被 hidden 之后、浏览器下一帧把焦点修正到 body 之前读：passive effect 那时已经晚了。
  useLayoutEffect(() => handOver(desks.current, selected), [selected]);
  return id => node => {
    desks.current.set(id, node);
    return () => desks.current.delete(id);
  };
}
