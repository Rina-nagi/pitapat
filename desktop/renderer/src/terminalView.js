import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebglAddon } from '@xterm/addon-webgl';
import { attachTerminalWebgl } from './terminalWebgl.js';
import { openWithStyleNonce } from './terminalStyleNonce.js';
import { createTerminalLocalLinkProvider } from './terminalLocalLinkProvider.js';
import { readTerminalTheme } from './terminalTheme.js';
import { attachTerminalClipboardKeys } from './terminalClipboardKeys.js';
import '@xterm/xterm/css/xterm.css';

export function createTerminalView(host, nonce, { fileContext, onOpenFile, onError } = {}) {
  const terminal = new Terminal({
    cursorBlink: true, scrollback: 5000, disableStdin: true,
    ...readTerminalTheme(),
    linkHandler: { activate() {} },
  });
  const fit = new FitAddon();
  let localLinks, disposeClipboardKeys;
  try {
    terminal.loadAddon(fit); openWithStyleNonce(terminal, host, nonce);
    disposeClipboardKeys = attachTerminalClipboardKeys(terminal, { platform: navigator.platform, clipboard: navigator.clipboard, onError: error => onError ? onError(error) : console.error(error) });
    if (fileContext && onOpenFile) localLinks = terminal.registerLinkProvider(createTerminalLocalLinkProvider(terminal, { fileContext, onOpenFile }));
  } catch (error) { terminal.dispose(); throw error; }
  const renderer = attachTerminalWebgl(terminal, host, nonce, WebglAddon);
  return { terminal, fit, dispose: () => { disposeClipboardKeys(); localLinks?.dispose(); renderer.dispose(); } };
}
