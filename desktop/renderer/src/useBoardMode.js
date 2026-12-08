import { useState } from 'react';

export default function useBoardMode(key) {
  const storageKey = `mousecrew:conversation-mode:${key}`;
  const read = () => {
    try { return localStorage.getItem(storageKey) === 'terminal' ? 'terminal' : 'conversation'; }
    catch { return 'conversation'; }
  };
  const [selection, setSelection] = useState(() => ({ key, mode: read() }));
  const mode = selection.key === key ? selection.mode : read();
  const select = value => {
    let next = value === 'terminal' ? 'terminal' : 'conversation';
    try { localStorage.setItem(storageKey, next); }
    catch { next = 'conversation'; }
    setSelection({ key, mode: next });
  };
  return [mode, select];
}
