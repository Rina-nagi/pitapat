const reads = new WeakMap();

export function readAttachmentLimits(client, options) {
  if (options?.reload) reads.delete(client);
  if (!reads.has(client)) reads.set(client, Promise.resolve().then(() => client.api('/api/attachments/limits')).then(limits =>
    Number.isSafeInteger(limits?.count) && limits.count > 0 ? limits : null,
  ).catch(() => null).then(limits => {
    if (!limits) reads.delete(client);
    return limits;
  }));
  return reads.get(client);
}

export function takeAttachmentFiles(currentCount, incoming, limits) {
  const files = limits ? incoming.slice(0, Math.max(0, limits.count - currentCount)) : incoming;
  const added = files.length, skipped = incoming.length - added;
  const notice = skipped ? (added
    ? `一条最多 ${limits.count} 个，这次加了 ${added} 个，${skipped} 个没加`
    : `一条最多 ${limits.count} 个，先发掉或删掉几个`)
    : `已添加 ${currentCount + added} 个附件`;
  return { files, notice };
}
