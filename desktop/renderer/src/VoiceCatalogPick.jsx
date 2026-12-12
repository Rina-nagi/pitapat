import React, { useState } from 'react';
import Field from './Field.jsx';
import { ErrorState } from './StatusMessage.jsx';
import { voiceProviderRoute } from './voiceSettingsReader.js';

const FIELD = { stt: 'sttModel', tts: 'ttsModel' };

export default function VoiceCatalogPick({ id, kind, provider, section }) {
  const { write, locked } = section;
  const [picked, setPicked] = useState(null), [error, setError] = useState('');
  const { options, current } = provider.catalog[kind];
  const fieldId = `${id}-${provider.id}-model`;
  const choose = value => {
    if (value === current) return;
    setPicked(value); setError('');
    write('model', ({ request }) => request(voiceProviderRoute(provider.id), { method: 'PUT', body: { [FIELD[kind]]: value } }),
      () => setPicked(null), message => { setPicked(null); setError(message); });
  };
  return <div className="voice-block">
    <h3 id={`${fieldId}-title`}>模型</h3>
    <Field as="select" id={fieldId} className="voice-model" aria-labelledby={`${fieldId}-title`} value={picked ?? current} disabled={locked}
      onChange={event => choose(event.target.value)}>
      {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
    </Field>
    {error && <ErrorState>{error}</ErrorState>}
  </div>;
}
