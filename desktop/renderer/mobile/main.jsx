import React, { useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import MobileApp from './MobileApp.jsx';
import { createWebDeviceSource } from './webDeviceSource.js';
import '../src/theme.css';
import '../src/typography.css';
import '../src/conversation.css';
import '../src/message-selection.css';
import '../src/image-viewer.css';
import '../src/files.css';
import '../src/side-panel.css';
import '../src/approval.css';
import '../src/meeting-approval.css';
import './page-transition.css';
import '../src/home-group.css';
import '../src/meeting-room.css';
import '../src/inspector.css';
import '../src/delivery-flow.css';
import '../src/profile.css';
import './mobile.css';
import './mobile-conversation.css';
import './mobile-window.css';
import './mobile-groups.css';
import './mobile-dashboard.css';
import './mobile-board.css';
import './mobile-controls.css';
import './mobile-files.css';

function MobileEntry({ source }) {
  useLayoutEffect(() => {
    window.dispatchEvent(new Event('pitapat:mobile-ready'));
  }, []);
  return <MobileApp source={source} />;
}

const source = createWebDeviceSource();
createRoot(document.getElementById('root')).render(<MobileEntry source={source} />);
void source.start();
