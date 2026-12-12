import '../src/theme.css';
import React from 'react';
import { createRoot } from 'react-dom/client';
import DeviceHost from '../src/DeviceHost.jsx';
import CallButton from '../src/CallButton.jsx';
import CallLiveCard from '../src/CallLiveCard.jsx';
import VoiceSettings from '../src/VoiceSettings.jsx';

const provider = { id: 'acme', name: 'Acme Voice', canTranscribe: true, canSpeak: true, hasKey: true,
  catalog: { stt: { options: [{ id: 'acme-ear', name: 'Acme Ear' }], current: 'acme-ear' }, tts: { options: [{ id: 'acme-mouth', name: 'Acme Mouth' }], current: 'acme-mouth' } } };
const models = { state: 'missing', downloaded: 0, total: 1000, bytesPerSecond: 0, error: null };
const settings = { stt: 'acme', tts: 'acme', error: null, models, providers: [provider] };
const api = async route => route === '/api/voice/models' ? models : settings;
const scroller = { height: '100vh', overflow: 'auto' };
const spacer = { height: '1600px' };

window.__voiceLanding = () => {
  const view = document.querySelector('[data-voice-scroller]');
  const gap = kind => {
    const section = document.getElementById(`settings-voice-${kind}-title`)?.parentElement;
    return section ? section.getBoundingClientRect().top - view.getBoundingClientRect().top : null;
  };
  return view && { scrollTop: view.scrollTop, atEnd: view.scrollTop >= view.scrollHeight - view.clientHeight - 1, reading: !!view.querySelector('.ui-state-loading'), stt: gap('stt'), tts: gap('tts') };
};

function Page({ deviceNavigation }) {
  const shared = { bridge: window.mousecrew, deviceId: 'local', windowId: 'w1', onNotice: () => {} };
  const settingsOpen = deviceNavigation?.section?.name === 'settings';
  return <main data-voice-scroller style={scroller}>
    <header><CallButton {...shared} agent={{ canCall: true }} name="小鼠" /></header>
    <CallLiveCard {...shared} />
    {settingsOpen && <>
      <div style={spacer} />
      <VoiceSettings api={api} disabled={false} navigation={deviceNavigation} />
      <div style={spacer} />
    </>}
  </main>;
}

createRoot(document.getElementById('root')).render(<DeviceHost Component={Page} />);
