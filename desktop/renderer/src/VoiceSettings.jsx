import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import Button from './Button.jsx';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import followLanding from './landingFollow.js';
import { createVoiceSettingsReader } from './voiceSettingsReader.js';
import VoiceSection from './VoiceSection.jsx';
import './voice-settings.css';

const SECTIONS = [['stt', '语音转文字（STT）'], ['tts', '文字转语音（TTS）']];
const landed = new WeakSet();

function useLanding(navigation, refs) {
  useLayoutEffect(() => {
    const target = refs[navigation?.section?.voice]?.current;
    if (!target || landed.has(navigation)) return;
    landed.add(navigation);
    return followLanding(target.parentElement, target);
  }, [navigation]);
}

function Reading({ voice, disabled }) {
  if (!voice.failed) return <LoadingState>正在读取语音设置…</LoadingState>;
  return <div className="voice-block"><ErrorState>语音设置没读到。</ErrorState><Button size="compact" disabled={disabled} onClick={voice.read}>重新读取</Button></div>;
}

function useVoiceSettings(api, disabled) {
  const [view, setView] = useState({ settings: null, failed: false, models: null }), owner = useRef(null);
  useEffect(() => {
    const reader = createVoiceSettingsReader(api, !disabled);
    owner.current = reader; setView(reader.snapshot());
    const unsubscribe = reader.subscribe(setView);
    reader.read();
    return () => { unsubscribe(); reader.dispose(); owner.current = null; };
  }, [api, disabled]);
  return { ...view, api, apply: value => owner.current?.accept(value), read: () => owner.current?.read() };
}

export default function VoiceSettings({ api, disabled, navigation }) {
  const voice = useVoiceSettings(api, disabled);
  const refs = { stt: useRef(null), tts: useRef(null) };
  useLanding(navigation, refs);
  return SECTIONS.map(([kind, title], index) => <section key={kind} ref={refs[kind]} className="settings-section" aria-labelledby={`settings-voice-${kind}-title`}>
    <h2 id={`settings-voice-${kind}-title`}>{title}</h2>
    {voice.settings ? <VoiceSection id={`settings-voice-${kind}`} kind={kind} voice={voice} disabled={disabled} notice={index === 0 ? voice.settings.error : null} />
      : index === 0 && <Reading voice={voice} disabled={disabled} />}
  </section>);
}
