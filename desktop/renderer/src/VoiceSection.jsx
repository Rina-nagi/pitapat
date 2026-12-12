import React, { useState } from 'react';
import Button from './Button.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { useSubmitEach } from './useSubmit.js';
import { voiceSettingsRoute } from './voiceSettingsReader.js';
import VoiceCatalogPick from './VoiceCatalogPick.jsx';
import VoiceKeyBlock from './VoiceKeyBlock.jsx';
import VoiceModelBlock from './VoiceModelBlock.jsx';

const LOCAL = { id: 'local', name: '本机' };
const WRITES = ['choose', 'region', 'save', 'delete', 'download', 'model'];

function useSectionWrites(voice, onSuccess, setError) {
  const { isPending, run } = useSubmitEach({ scope: [voice.api] });
  const write = (key, action, onDone, onFail = setError) => {
    setError('');
    return run(key, async ({ signal, current }) => {
      const next = await action({ request: (route, options) => voice.api(route, { ...options, signal }), current });
      if (current()) voice.apply(next);
    }, { onSuccess: () => { onSuccess(key); onDone?.(); }, onError: failure => onFail(failure.message) });
  };
  return { isPending, write, locked: WRITES.some(isPending) };
}

export default function VoiceSection({ id, kind, voice, disabled, notice }) {
  const { settings } = voice;
  const [pick, setPick] = useState(null), [error, setError] = useState('');
  const { isPending, write, locked } = useSectionWrites(voice, key => { if (key !== 'model') setPick(null); }, setError);
  const providers = settings.providers.filter(provider => (kind === 'stt' ? provider.canTranscribe : provider.canSpeak));
  const options = kind === 'stt' ? [LOCAL, ...providers] : providers;
  const inUse = settings[kind], shown = pick ?? inUse, provider = providers.find(item => item.id === shown);
  const adopt = async (first, { request, current }) => {
    if (shown === inUse) return first;
    if (current()) voice.apply(first);
    return request(voiceSettingsRoute, { method: 'PUT', body: { [kind]: shown } });
  };
  const choose = option => {
    setError('');
    if (option.id === inUse || (option.id !== LOCAL.id && !option.hasKey)) { setPick(option.id === inUse ? null : option.id); return; }
    write('choose', ({ request }) => request(voiceSettingsRoute, { method: 'PUT', body: { [kind]: option.id } }));
  };
  const download = () => write('download', async ({ request }) => ({ ...settings, models: await request('/api/voice/models/download', { method: 'POST' }) }));
  const block = { settings, write, adopt, isPending, locked: locked || disabled, error, setError };
  return <div className="voice-settings">
    {notice && <ErrorState>{notice}</ErrorState>}
    <div className="voice-block">
      <h3 id={`${id}-service`}>服务</h3>
      <SegmentedControl aria-labelledby={`${id}-service`}>
        {options.map(option => <Button key={option.id} size="compact" aria-pressed={option.id === shown} disabled={locked || disabled} onClick={() => choose(option)}>{option.name}</Button>)}
      </SegmentedControl>
    </div>
    {provider ? <>
      <VoiceKeyBlock key={provider.id} id={id} provider={provider} section={block} />
      <VoiceCatalogPick key={`${provider.id}-model`} id={id} kind={kind} provider={provider} section={block} />
    </>
      : voice.models && <VoiceModelBlock models={voice.models} busy={isPending('download')} disabled={locked || disabled} onDownload={download} />}
    {!provider && error && <ErrorState>{error}</ErrorState>}
  </div>;
}
