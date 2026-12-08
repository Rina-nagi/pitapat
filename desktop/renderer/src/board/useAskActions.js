import { useState } from 'react';
import { askReplyTarget } from './ask-names.js';

export function useAskSent(setReplyTo, onRefresh) {
  const [undelivered, setUndelivered] = useState({});
  const onReply = (ask, initialText) => setReplyTo({ ask, initialText });
  const onSent = (ask, missed) => {
    setReplyTo(current => current?.ask.id === ask.id ? null : current);
    setUndelivered(current => {
      const next = { ...current };
      if (missed.length) next[ask.id] = missed; else delete next[ask.id];
      return next;
    });
    onRefresh();
  };
  return { undelivered, onReply, onSent };
}

export default function useAskActions({ api, recipients, submit, onReply, onSent, onConflict }) {
  const [errors, setErrors] = useState({});
  function send(ask, action, body) {
    return submit.run(ask.id, () => {
      setErrors(current => ({ ...current, [ask.id]: '' }));
      return api(`/api/asks/${encodeURIComponent(ask.id)}/${action}`, { method: 'POST', ...(body ? { body } : {}) });
    }, {
      onSuccess: payload => onSent?.(ask, Array.isArray(payload?.undelivered) ? payload.undelivered : []),
      onError: error => {
        setErrors(current => ({ ...current, [ask.id]: error?.message || '没发成功，请再试一次。' }));
        if (error?.status === 409) onConflict?.();
      },
    });
  }
  function agree(ask) {
    if (submit.isPending(ask.id)) return;
    const to = askReplyTarget(ask, recipients);
    if (!to) return onReply(ask, '同意');
    return send(ask, 'reply', { to, cc: [], text: '同意' });
  }
  return { agree, dismiss: ask => send(ask, 'dismiss'), errors, isPending: id => submit.isPending(id) };
}
