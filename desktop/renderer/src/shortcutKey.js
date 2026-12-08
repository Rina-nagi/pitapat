import { isComposing } from './imeComposition.js';

const onMac = () => globalThis.navigator?.platform?.startsWith('Mac') === true;

export const shortcutLabel = key => onMac() ? `⌘${key.toUpperCase()}` : `Ctrl+${key.toUpperCase()}`;

// 终端里 Ctrl 组合键归终端自己（Windows 上 Ctrl+F、Ctrl+K 都有用），这里不抢。
export function isShortcut(event, key) {
  const primary = onMac() ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  return primary && !event.altKey && !event.shiftKey && !isComposing(event)
    && event.key.toLowerCase() === key && !event.target?.closest?.('.xterm, .terminal-board');
}
