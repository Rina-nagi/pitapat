// 回复待拍板的弹窗：总览每行、主线详情每件、侧栏每件点开的都是这份组件。
// 名单打开时读一次（⛔ 轮询）；默认回给问的那只（在名单里才预选，不在就她选了才能发）；
// 空的不能发、发送中不能再点；失败不关弹窗不丢她写的字，后台那句原样显示；
// 409 是「这件已经收了」，照失败显示同时让列表刷新（onConflict）。
import React, { useState } from 'react';
import useAskReply, { createAskReplyDraft } from './useAskReply.js';
import { askAuthorName } from './ask-names.js';
import Dialog from '../Dialog.jsx';
import Button from '../Button.jsx';
import Field from '../Field.jsx';
import { EmptyState, ErrorState, LoadingState } from '../StatusMessage.jsx';

export default function AskReplyDialog({ api, ask, sideWindows, submit, projectName, initialText, onClose, onSent, onConflict }) {
  const [draft, setDraft] = useState(() => ({ ...createAskReplyDraft(), text: initialText ?? '' }));
  const { recipients, names, to, cc, text, sending, error, changeTo, toggleCc, setText, canSend, send } = useAskReply({ api, ask, sides: sideWindows, draft, setDraft, submit, onSent, onConflict, active: true });
  const close = () => { if (!submit.isPending(ask.id)) onClose(); };
  return <Dialog className="ask-reply" aria-label="回复待拍板" title="回复待拍板" onCloseRequest={close} closeOnBackdrop actions={<><Button onClick={close} disabled={sending}>取消</Button><Button variant="primary" className="ask-reply-send" onClick={send} disabled={!canSend}>{sending ? '发送中…' : '发送'}</Button></>}>
      <p className="muted">问题会连同来源和抄送名单一起送给鼠。</p>
      <blockquote className="ask-reply-question">{ask.text}</blockquote>
      <p className="ask-reply-from muted">来自：{projectName || ask.project || '—'} / {ask.thread} · {askAuthorName(ask, names)} 问的</p>
      {recipients.state === 'loading' && <LoadingState>正在读能回给谁…</LoadingState>}
      {recipients.state === 'failed' && <ErrorState>读不到能回给谁，等下再试。</ErrorState>}
      {recipients.state === 'ok' && <>
        <label className="ask-reply-field">回给谁
          <Field as="select" autoFocus value={to} onChange={(e) => changeTo(e.target.value)} disabled={sending}>
            <option value="">选一只</option>
            {recipients.list.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
          </Field>
        </label>
        <fieldset className="ask-reply-field">
          <legend>抄送</legend>
          {recipients.list.filter((r) => r.id !== to).map((r) => (
            <label key={r.id} className="ask-reply-cc">
              <input type="checkbox" checked={cc.includes(r.id)} onChange={() => toggleCc(r.id)} disabled={sending} />
              {r.name}
            </label>
          ))}
          {recipients.list.filter((r) => r.id !== to).length === 0 && <EmptyState>没有别的窗口可抄送。</EmptyState>}
        </fieldset>
        <label className="ask-reply-field">你的回复
          <Field as="textarea" rows="4" value={text} onChange={(e) => setText(e.target.value)} disabled={sending} placeholder="写你的回复…" />
        </label>
      </>}
      {error && <ErrorState>{error}</ErrorState>}
  </Dialog>;
}
