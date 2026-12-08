import { useCallback, useEffect, useRef, useState } from 'react';
import { restoreAttachmentDrafts, restoreDrafts, restoredAttachmentFiles } from './draftRestore.js';
import { takeAttachmentFiles } from './attachmentLimits.js';

export function useDraftRestore(crew, restore) {
  const restoredDrafts = crew.restoredDrafts;
  useEffect(() => {
    if (!restoredDrafts?.length) return;
    restore(restoredDrafts);
    crew.clearRestoredDrafts();
  }, [restoredDrafts]);
}

export function appendAttachmentFiles(current, incoming, limits) {
  const result = takeAttachmentFiles(current.length, incoming, limits);
  return { files: [...current, ...result.files.map(file => ({ id: crypto.randomUUID(), file }))], notice: result.notice, refused: result.files.length < incoming.length };
}

export default function usePrivateDrafts() {
  const [drafts, setDrafts] = useState({});
  const [attachmentDrafts, updateAttachmentDrafts] = useState({});
  const attachmentDraftsRef = useRef(attachmentDrafts);
  const setAttachmentDrafts = update => {
    attachmentDraftsRef.current = update(attachmentDraftsRef.current);
    updateAttachmentDrafts(attachmentDraftsRef.current);
  };
  const setDraft = (key, text) => setDrafts(current => ({ ...current, [key]: text }));
  const clearDraft = (key, text) => setDrafts(current => current[key] === text ? { ...current, [key]: '' } : current);
  const addFiles = (key, incoming, limits) => {
    const { files, ...added } = appendAttachmentFiles(attachmentDraftsRef.current[key] || [], incoming, limits);
    setAttachmentDrafts(all => ({ ...all, [key]: files }));
    return added;
  };
  const removeAttachment = (key, id) => setAttachmentDrafts(all => ({ ...all, [key]: (all[key] || []).filter(file => file.id !== id) }));
  const take = (key, text, files) => {
    const sent = new Set(files.map(file => file.id));
    clearDraft(key, text);
    setAttachmentDrafts(all => ({ ...all, [key]: (all[key] || []).filter(file => !sent.has(file.id)) }));
    return () => {
      setDrafts(current => restoreDrafts(current, [{ agent: key, text, retracted: true }], id => id));
      setAttachmentDrafts(current => restoreAttachmentDrafts(current, [{ agent: key, files }], id => id));
    };
  };
  const restore = useCallback((items, keyOf) => {
    const restoredFiles = restoredAttachmentFiles(items);
    setDrafts(current => restoreDrafts(current, items, keyOf));
    if (restoredFiles.length) setAttachmentDrafts(current => restoreAttachmentDrafts(current, restoredFiles, keyOf));
  }, []);
  return { drafts, attachmentDrafts, setDraft, clearDraft, addFiles, removeAttachment, take, restore };
}
