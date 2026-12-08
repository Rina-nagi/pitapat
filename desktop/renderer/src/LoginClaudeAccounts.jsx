import React from 'react';
import Button from './Button.jsx';
import { loginCopy } from './login-text.js';

export default function LoginClaudeAccounts({ provider, selected, disabled, onChoose, inherit, onInherit }) {
  if (provider?.id !== 'claude' || !Array.isArray(provider.accounts)) return null;
  const accounts = [
    { id: '', name: loginCopy.claudeDefaultAccount, loggedIn: provider.loggedIn },
    ...provider.accounts,
    { id: 'new', name: loginCopy.claudeNewAccount, hint: loginCopy.claudeNewAccountHint },
  ];
  const inheritLabel = selected === 'new' ? loginCopy.inheritNew : selected ? loginCopy.inheritAgain : '';
  return <section className="login-claude-accounts" aria-label={loginCopy.claudeAccounts}>
    <h3>{loginCopy.claudeAccounts}</h3>
    <div className="login-options">{accounts.map(account => <Button variant="card" type="button" className="login-option" key={account.id} aria-pressed={selected === account.id} disabled={disabled} onClick={() => onChoose(account.id)}>
      <span>{account.name}<small>{account.hint || (account.loggedIn ? loginCopy.installed : loginCopy.claudeNotLoggedIn)}</small></span>
    </Button>)}</div>
    {inheritLabel && <label className="login-points-confirm"><input type="checkbox" checked={inherit === true} disabled={disabled} onChange={event => onInherit(event.target.checked)} />{inheritLabel}</label>}
  </section>;
}
