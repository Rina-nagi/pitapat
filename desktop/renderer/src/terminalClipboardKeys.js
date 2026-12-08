import { copyText } from './copyText.js';

export function attachTerminalClipboardKeys(terminal, { platform, clipboard, onError }) {
  let disposed = false, attempt = 0;
  const copy = async selection => {
    const id = ++attempt;
    const result = await copyText(selection, clipboard);
    if (disposed || id !== attempt) return;
    if (!result.ok) { onError(new Error(result.message)); return; }
    if (terminal.getSelection() === selection) terminal.clearSelection();
  };
  const transfer = async (key, selection) => {
    if (key === 'c') return copy(selection);
    try {
      const text = await clipboard.readText();
      if (!disposed && !terminal.options.disableStdin) terminal.paste(text);
    } catch (error) {
      if (!disposed) onError(new Error(`粘贴失败：${error.message}`));
    }
  };
  terminal.attachCustomKeyEventHandler(event => {
    if (platform.startsWith('Mac') || event.type !== 'keydown' || !event.ctrlKey || event.altKey || event.metaKey) return true;
    const key = event.key.toLowerCase();
    if (key !== 'c' && key !== 'v') return true;
    const selection = key === 'c' ? terminal.getSelection() : '';
    if (key === 'c' && !selection && !event.shiftKey) return true;
    event.preventDefault();
    if (!disposed && (key === 'c' ? selection : !terminal.options.disableStdin)) void transfer(key, selection);
    return false;
  });
  return () => { disposed = true; };
}
