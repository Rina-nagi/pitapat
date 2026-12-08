// 没递到的只回空框；撤回的原话在前，已有草稿接在后面。
export function restoreDrafts(drafts, items, keyOf) {
  let next = drafts;
  for (const item of items || []) {
    if (!item?.agent || typeof item.text !== 'string' || !item.text) continue;
    const key = keyOf(item.agent);
    const draft = next[key] || '';
    if (item.retracted || !draft) next = { ...next, [key]: item.retracted && draft ? `${item.text}\n\n${draft}` : item.text };
  }
  return next;
}
export function restoreAttachmentDrafts(drafts, items, keyOf) {
  let next = drafts;
  for (const { agent, files } of items || []) {
    if (!files?.length) continue;
    const key = keyOf(agent);
    next = { ...next, [key]: [...files, ...(next[key] || [])] };
  }
  return next;
}
export function restoredAttachmentFiles(items) {
  return items.filter(item => item.retracted).map(item => ({ ...item, files: (item.attachments || []).map(attachment => {
    const bytes = Uint8Array.from(atob(attachment.data), value => value.charCodeAt(0));
    return { id: crypto.randomUUID(), file: new File([bytes], attachment.name, { type: attachment.type }) };
  }) }));
}
