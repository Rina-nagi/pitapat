import React from 'react';
import './handoff-mode-selector.css';

export default function HandoffModeSelector({ id, label, options, value, disabled, onChange }) {
  return <div className="handoff-mode-selector" role="radiogroup" aria-labelledby={`${id}-label`}>
    <span id={`${id}-label`} className="handoff-mode-label">{label}</span>
    {options.map(mode => <label className="handoff-mode-option" key={mode.value}>
      <input type="radio" name={id} value={mode.value} checked={value === mode.value} disabled={disabled} aria-label={mode.label} aria-describedby={`${id}-${mode.value}-hint`} onChange={() => onChange(mode.value)} />
      <span className="handoff-mode-copy"><span>{mode.label}</span><span id={`${id}-${mode.value}-hint`} className="handoff-mode-hint">{mode.description}</span></span>
    </label>)}
  </div>;
}
