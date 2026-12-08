import React, { useState } from 'react';
import Button from '../src/Button.jsx';
import { ErrorState } from '../src/StatusMessage.jsx';

export default function MobileWelcome({ session, onPair }) {
  const [value, setValue] = useState('');
  return <main className="mobile-welcome"><h1>Pitapat</h1><p>{session.phase === 'pairing' ? '正在配对…' : '在电脑上打开 Pitapat 扫码'}</p>
    {session.message && <ErrorState>{session.message}</ErrorState>}
    {session.standalone && session.phase === 'welcome' && <form className="mobile-pair-form" onSubmit={event => { event.preventDefault(); if (value.trim()) { void onPair(value); setValue(''); } }}>
      <label htmlFor="phone-pair-link">粘贴配对链接</label>
      <input id="phone-pair-link" type="text" autoComplete="off" autoCapitalize="none" spellCheck={false} placeholder="配对链接或配对码" value={value} onChange={event => setValue(event.target.value)} />
      <Button variant="primary" className="mobile-pair-submit" type="submit" disabled={!value.trim()}>配对</Button>
    </form>}
  </main>;
}
