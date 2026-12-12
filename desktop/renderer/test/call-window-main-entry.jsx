import '../src/theme.css';
import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import CallButton from '../src/CallButton.jsx';
import CallLiveCard from '../src/CallLiveCard.jsx';

window.__notices = [];

function Page() {
  const [, refresh] = useState(0);
  const onNotice = text => { window.__notices.push(text); refresh(value => value + 1); };
  const shared = { bridge: window.mousecrew, deviceId: 'local', windowId: 'w1', onNotice };
  return <main>
    <header><CallButton {...shared} agent={{ canCall: true }} name={new URLSearchParams(location.search).get('name') || '小鼠'} /></header>
    <CallLiveCard {...shared} />
  </main>;
}

createRoot(document.getElementById('root')).render(<Page />);
