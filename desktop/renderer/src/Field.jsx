import React from 'react';
import './field.css';

export default function Field({ as: Control = 'input', label, hint, error, id, className = '', ...props }) {
  const describedBy = [props['aria-describedby'], hint && `${id}-hint`, error && `${id}-error`].filter(Boolean).join(' ');
  const control = <Control {...props} id={id} className={`ui-field-control ${className}`} data-ui-control="field" aria-describedby={describedBy || undefined} aria-invalid={props['aria-invalid'] || !!error || undefined} />;
  return label || hint || error ? <div className="ui-field">{label && <label htmlFor={id}>{label}</label>}{control}{hint && <p id={`${id}-hint`} className="ui-field-hint">{hint}</p>}{error && <p id={`${id}-error`} className="ui-field-error" role="alert">{error}</p>}</div> : control;
}
