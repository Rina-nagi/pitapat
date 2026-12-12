import '../src/theme.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import CallApp from '../src/call/CallApp.jsx';
import { callHost } from '../src/call/callHost.js';

const listeners = new Set();
const source = {
  start() {},
  close() {},
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  send(intent) {
    console.info('call-intent ' + JSON.stringify(intent));
    if (intent.type === 'mute') queueMicrotask(() => push({ type: 'muted', muted: intent.muted }));
  },
};
const push = event => { for (const listener of listeners) listener(event); };
window.__fakeCall = { push, listening: () => listeners.size };

createRoot(document.getElementById('root')).render(<CallApp host={callHost(window.mousecrew)} dial={() => source} />);
