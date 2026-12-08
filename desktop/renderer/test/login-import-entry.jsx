import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import LoginDialog from '@source/LoginDialog.jsx';
import LoginFlow from '@source/LoginFlow.js';
import ImportDialog from '@source/ImportDialog.jsx';
import ImportFlow from '@source/ImportFlow.js';
import { loginImportScene } from './login-import-scenes.mjs';
import './remaining-dialog-entry.jsx';
let root;
function Scene({ kind }) {
  const [visible, setVisible] = useState(true);
  const [scene] = useState(() => loginImportScene(kind, LoginFlow, ImportFlow));
  window.loginImportScene = scene;
  const props = { ...scene.props, flow: scene.flow, onClose: () => { scene.record.closed++; setVisible(false); } };
  return visible && (scene.isImport ? <ImportDialog {...props} /> : <LoginDialog {...props} />);
}
window.mountLoginImport = kind => {
  const host = document.createElement('div'); host.id = 'login-import-probe'; document.querySelector('.desktop:not([hidden])').appendChild(host); root = createRoot(host); root.render(<Scene kind={kind} />);
};
window.clearLoginImport = () => root?.render(null);
