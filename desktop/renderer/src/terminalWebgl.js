import { withTerminalStyleNonce } from './terminalStyleNonce.js';

export function attachTerminalWebgl(terminal, host, nonce, WebglAddon) {
  let addon, listener, context, stopped = false;
  const release = () => {
    listener?.dispose(); listener = undefined;
    addon?.dispose(); addon = undefined;
    context?.getExtension('WEBGL_lose_context')?.loseContext(); context = undefined;
  };
  const install = () => {
    if (stopped) return;
    withTerminalStyleNonce(host, nonce, () => {
      release();
      try {
        addon = new WebglAddon();
        terminal.loadAddon(addon);
        context = [...host.querySelectorAll('canvas')].map(canvas => canvas.getContext('webgl2')).find(Boolean);
        listener = addon.onContextLoss(install);
      } catch { release(); }
    });
  };
  install();
  return { dispose() { stopped = true; listener?.dispose(); terminal.dispose(); release(); } };
}
