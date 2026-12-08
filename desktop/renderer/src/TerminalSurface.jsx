import React, { useLayoutEffect, useRef } from 'react';
const createTerminalView = (host, nonce, options) => import('./terminalView.js').then(module => module.createTerminalView(host, nonce, options));

export default function TerminalSurface({ tab, store, active, fileContext, onOpenFile, createTerminal = createTerminalView }) {
  const host = useRef(null), view = useRef(null), visible = useRef(active);
  visible.current = active;
  useLayoutEffect(() => {
    let surface, observer, input, resize, cancelled = false;
    const element = host.current;
    const open = async () => {
      try {
        const { terminal, fit, dispose = () => terminal.dispose() } = await createTerminal(element, store.bridge.styleNonce, { fileContext, onOpenFile, onError: error => store.fail(tab.key, error) });
        if (cancelled) { dispose(); return; }
        const fitVisible = () => { if (element.clientWidth > 0 && element.clientHeight > 0) fit.fit(); };
        surface = { terminal, fitVisible, dispose }; view.current = surface;
        input = terminal.onData(data => store.write(tab.key, data));
        resize = terminal.onResize(({ cols, rows }) => store.resize(tab.key, cols, rows));
        fitVisible();
        store.attach(tab.key, { write: data => terminal.write(data), disable: () => { terminal.options.disableStdin = true; }, enable: () => { terminal.options.disableStdin = false; } }, terminal.cols, terminal.rows);
        observer = new ResizeObserver(fitVisible); observer.observe(element);
        if (visible.current) terminal.focus();
      } catch (error) { if (!cancelled) store.fail(tab.key, error); }
    };
    open();
    return () => { cancelled = true; observer?.disconnect(); input?.dispose(); resize?.dispose(); surface?.dispose(); view.current = null; };
  }, [tab.key, store, createTerminal]);
  useLayoutEffect(() => {
    if (active && view.current) { view.current.fitVisible(); view.current.terminal.focus(); }
  }, [active]);
  return <div className="terminal-screen" ref={host} />;
}
