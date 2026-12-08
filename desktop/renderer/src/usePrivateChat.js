import { useSubmitEach } from './useSubmit.js';
import usePrivateDrafts, { useDraftRestore } from './usePrivateDrafts.js';

export default function usePrivateChat(client, crew) {
  const drafts = usePrivateDrafts();
  const submit = useSubmitEach();
  useDraftRestore(crew, items => drafts.restore(items, agent => client.key('window', agent)));
  const send = async (key, to) => {
    const group = to === 'group', chatKey = client.key('chat', group ? null : to);
    const draft = drafts.drafts[key] || '', attachments = drafts.attachmentDrafts[key] || [];
    if ((!draft.trim() && !attachments.length) || submit.isPending(chatKey)) return false;
    const putBack = drafts.take(key, draft, attachments);
    return (await submit.run(chatKey, () => crew.send(to, draft, attachments, group), {
      onSuccess: success => { if (!success) putBack(); }, onError: putBack,
    })).value === true;
  };
  const sendCommand = async (key, windowId, text) => {
    const { value, error } = await submit.run(key, () => crew.sendCommand(windowId, text), {
      onSuccess: result => { if (result.ok) drafts.clearDraft(key, text); },
    });
    return value ?? { ok: false, error: error?.message };
  };
  return { ...drafts, send, sendCommand, pending: key => submit.isPending(key) };
}
