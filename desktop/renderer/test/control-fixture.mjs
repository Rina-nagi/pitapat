import React from 'react';
import { controlComponents } from './control-scope.mjs';
import libraryComponents from './component-library-components.mjs';

const controls = new Set([...controlComponents, ...libraryComponents.filter(entry => ['src/StatusMessage.jsx', 'src/CloseButton.jsx', 'src/TabList.jsx'].includes(entry.file))].map(entry => entry.name));
let expanding = null;
export const controlLoader = { '.css': 'empty' };

function refMemo(useRef, make, deps) {
  const ref = useRef();
  if (!ref.current || !deps || deps.length !== ref.current.deps?.length || deps.some((item, index) => !Object.is(item, ref.current.deps[index]))) ref.current = { value: make(), deps };
  return ref.current.value;
}

export function controlReact(hooks) {
  return new Proxy(hooks, { get(target, key, receiver) {
    let value = Reflect.get(target, key, receiver);
    if (target.useRef !== React.useRef) {
      if (key === 'useCallback' && value === React.useCallback) value = (fn, deps) => refMemo(target.useRef, () => fn, deps);
      if (key === 'useMemo' && value === React.useMemo) value = (make, deps) => refMemo(target.useRef, make, deps);
    }
    if (typeof value !== 'function' || !/^use(?:[A-Z]|$)/.test(String(key))) return value;
    return (...args) => {
      if (expanding) throw Error(`共享控件 ${expanding} 使用了 hook ${String(key)}，不能按纯展示组件展开`);
      return value(...args);
    };
  } });
}

const layouts = new Set(['DesktopSidebar', 'ConversationPage', 'ConversationTimeline', 'OnboardingBanners', 'OnboardingGuides', 'OnboardingPage', 'OnboardingChatGuide', 'OnboardingOverlays']);

export function controlChildren(tree) {
  if (layouts.has(tree.type?.name)) return tree.type(tree.props);
  const children = tree.props?.children ?? tree.children;
  return tree.type?.name === 'DesktopConversationScroll' && typeof children === 'function' ? [children(tree.props.messages), tree.props.renderComposer?.()] : children;
}

export function controlNodes(tree) {
  if (!tree || typeof tree !== 'object') return [];
  if (typeof tree.type === 'function' && controls.has(tree.type.name)) {
    const previous = expanding;
    expanding = tree.type.name;
    let rendered;
    try { rendered = tree.type(tree.props); }
    finally { expanding = previous; }
    return controlNodes(rendered);
  }
  return [tree, ...React.Children.toArray(controlChildren(tree)).flatMap(controlNodes)];
}
