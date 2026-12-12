import '../theme.css';
import './call-window.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import CallApp from './CallApp.jsx';
import CallCapsule from './CallCapsule.jsx';
import { callHost } from './callHost.js';
import { createCallSource } from './callSource.js';
import { startCapture } from './callCapture.js';
import { createPlayback } from './callPlayback.js';

const bridge = window.mousecrew;
const dial = ({ client, info, host }) => createCallSource({ client, agentId: info.agentId, host, capture: startCapture, playback: createPlayback() });
createRoot(document.getElementById('root')).render(bridge.capsule ? <CallCapsule bridge={bridge.capsule} /> : <CallApp host={callHost(bridge)} dial={dial} />);
