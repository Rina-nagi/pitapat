import React from 'react';
import useAskReply from '../src/board/useAskReply.js';
import { askAuthorName } from '../src/board/ask-names.js';
import Button from '../src/Button.jsx';
import Field from '../src/Field.jsx';
import { EmptyState, ErrorState, LoadingState } from '../src/StatusMessage.jsx';

export default function MobileAskReply({ api, ask, sides, draft, setDraft, submit, onBack, onSent, onConflict, active }) {
  const { recipients, names, to, cc, text, sending, error, changeTo, toggleCc, setText, canSend, send } = useAskReply({ api, ask, sides, draft, setDraft, submit, onSent, onConflict, active });
  return <section className="mobile-ask-reply mobile-page" aria-label="回复待拍板">
    <h2>回复待拍板</h2>
    <p className="mobile-board-note">回复只递话，讨论完由鼠收口。</p>
    <blockquote className="mobile-board-card"><strong>{ask.text}</strong><p>{ask.projectName || ask.project || '—'} / {ask.thread} · {askAuthorName(ask, names)} 问的</p></blockquote>
    <form className="mobile-reply-form" onSubmit={event => { event.preventDefault(); send(); }}>
      {recipients.state === 'loading' && <LoadingState>正在读能回给谁…</LoadingState>}
      {recipients.state === 'failed' && <ErrorState>读不到能回给谁，等下再试。</ErrorState>}
      {recipients.state === 'ok' && <>
        <Field id="mobile-reply-to" as="select" label="回给谁" value={to} onChange={event => changeTo(event.target.value)} disabled={sending}>
          <option value="">选一只</option>{recipients.list.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
        </Field>
        <fieldset className="mobile-reply-cc"><legend>抄送</legend>
          {recipients.list.filter(r => r.id !== to).map(r => <label key={r.id}><input type="checkbox" checked={cc.includes(r.id)} onChange={() => toggleCc(r.id)} disabled={sending} />{r.name}</label>)}
          {!recipients.list.some(r => r.id !== to) && <EmptyState>没有别的窗口可抄送。</EmptyState>}
        </fieldset>
      </>}
      <Field id="mobile-reply-text" as="textarea" label="你的回复" rows={6} value={text} onChange={event => setText(event.target.value)} disabled={sending} placeholder="写你的回复…" />
      {error && <ErrorState>{error}</ErrorState>}
      <div className="mobile-reply-actions"><Button onClick={onBack} disabled={sending}>取消</Button><Button type="submit" variant="primary" disabled={!canSend}>{sending ? '发送中…' : '发送'}</Button></div>
    </form>
  </section>;
}
