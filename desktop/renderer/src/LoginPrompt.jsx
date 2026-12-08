import { loginText } from './login-text.js';
import React, { useState } from 'react';
import Field from './Field.jsx';
import Button from './Button.jsx';
import { useSubmit } from './useSubmit.js';

export default function LoginPrompt({ prompt, onRespond, disabled }) {
  const [value, setValue] = useState('');
  const { pending: sending, run } = useSubmit();
  const submit = event => {
    event.preventDefault();
    if (!value || disabled) return;
    return run(() => onRespond(prompt.id, value), { onSuccess: answered => { if (answered === true) setValue(''); } });
  };
  return <form className="login-prompt" onSubmit={submit} autoComplete="off">
    {prompt.type === 'select' ? <Field as="select" id="login-answer" label={loginText(prompt.message)} value={value} disabled={disabled || sending} onChange={event => setValue(event.target.value)}><option value="">请选择</option>{prompt.options.map(option => <option key={option.id} value={option.id}>{loginText(option.label)}{option.description ? ` — ${loginText(option.description)}` : ''}</option>)}</Field>
      : <Field id="login-answer" label={loginText(prompt.message)} type={prompt.type === 'secret' ? 'password' : 'text'} value={value} placeholder={loginText(prompt.placeholder || '')} autoComplete="off" spellCheck={false} disabled={disabled || sending} onChange={event => setValue(event.target.value)} />}
    <Button variant="primary" type="submit" disabled={!value || sending || disabled}>{sending ? '正在提交…' : '提交'}</Button>
  </form>;
}
