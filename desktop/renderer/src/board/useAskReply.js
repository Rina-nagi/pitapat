import { useEffect } from 'react';
import { pendingRecipients, readBoardRecipients, useBoardRead } from './board-read-store.js';
import { askRecipients, askReplyTarget } from './ask-names.js';

export function createAskReplyDraft() {
  return { to: '', cc: [], text: '', error: '' };
}

export default function useAskReply({ api, ask, sides, draft, setDraft, submit, onSent, onConflict, active }) {
  const read = useBoardRead(pendingRecipients, [api, ask.id, active], readBoardRecipients(api, active));
  const recipients = read.state === 'ok' ? { ...read, list: askRecipients(ask, read.list, sides) } : read;
  useEffect(() => {
    if (active && recipients.state === 'ok' && !draft.to) {
      const to = askReplyTarget(ask, recipients.list);
      if (to) setDraft(current => ({ ...current, to }));
    }
  }, [recipients, ask.asker?.window, ask.asked_by, draft.to, active]);

  const changeTo = to => setDraft(current => ({ ...current, to, cc: current.cc.filter(id => id !== to) }));
  const toggleCc = id => setDraft(current => ({ ...current, cc: current.cc.includes(id) ? current.cc.filter(value => value !== id) : [...current.cc, id] }));
  const setText = text => setDraft(current => ({ ...current, text }));
  const sending = submit.isPending(ask.id);
  const canSend = active && recipients.state === 'ok' && recipients.list.some(r => r.id === draft.to) && !!draft.text.trim() && !sending;
  function send() {
    if (!canSend) return;
    return submit.run(ask.id, () => {
      setDraft(current => ({ ...current, error: '' }));
      return api(`/api/asks/${encodeURIComponent(ask.id)}/reply`, { method: 'POST', body: { to: draft.to, cc: draft.cc, text: draft.text.trim() } });
    }, {
      onSuccess: payload => {
        setDraft(current => ({ ...current, text: '', error: '' }));
        onSent?.(ask, Array.isArray(payload?.undelivered) ? payload.undelivered : []);
      },
      onError: error => {
        setDraft(current => ({ ...current, error: error?.message || '发送失败' }));
        if (error?.status === 409) onConflict?.();
      },
    });
  }
  return { ...draft, sending, recipients, names: recipients.state === 'ok' ? recipients.list : null, changeTo, toggleCc, setText, canSend, send };
}
