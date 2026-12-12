import React, { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { createCallStore, phaseOf } from './callStore.js';
import useCallAvatar from './useCallAvatar.js';
import useCallBackground from './useCallBackground.js';
import useCallRetract from './useCallRetract.js';
import useCallMini from './useCallMini.js';
import CallScreen from './CallScreen.jsx';

const HOST_INTENTS = {
  hangup: host => host.end(),
  'open-microphone-settings': host => host.openMicrophoneSettings(),
  'open-voice-settings': (host, intent) => host.openVoiceSettings(intent.section),
};

function useHostIntents(store, source, host, onNotice) {
  useEffect(() => source?.subscribe(event => {
    if (event.type === 'notice') onNotice(event.message);
    else store.feed(event);
  }), [store, source, onNotice]);
  useEffect(() => store.onIntent(intent => {
    Promise.resolve(source?.send(intent)).catch(error => onNotice(error.message));
    const local = Object.hasOwn(HOST_INTENTS, intent.type) ? HOST_INTENTS[intent.type] : null;
    local?.(host, intent).catch(error => onNotice(error.message));
  }), [store, source, host, onNotice]);
  useEffect(() => host.onHangUp(() => store.send({ type: 'hangup' })), [store, host]);
}

export default function CallSession({ host, source, info, client, initialNotice = null, layout = 'window' }) {
  const [store] = useState(createCallStore);
  const state = useSyncExternalStore(store.subscribe, store.get);
  const [notice, setNotice] = useState(initialNotice);
  const onNotice = useCallback(text => setNotice(text), []);
  const phase = phaseOf(state);
  useHostIntents(store, source, host, onNotice);
  const avatar = useCallAvatar(client, info);
  const background = useCallBackground({ client, agentId: info.agentId, host, onNotice });
  const retract = useCallRetract({ client, agentId: info.agentId, state, phase, store, onNotice });
  useCallMini({ host, store, state, phase, name: info.name, avatar, retract, onNotice });
  return <CallScreen name={info.name} avatar={avatar} state={state} phase={phase} send={store.send} can={host.can} hint={host.pauseHint} layout={layout}
    notice={notice} onDismissNotice={() => setNotice(null)} onMinimize={() => host.minimize().catch(error => onNotice(error.message))}
    background={background} retract={retract} />;
}
