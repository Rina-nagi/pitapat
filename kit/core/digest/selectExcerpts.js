const { TextDecoder } = require('node:util');

function preserveCompleteness(entry) {
  if (entry.truncated) {
    return {
      ...entry,
      status: 'needs-reread',
      reason: 'Source entry was truncated before excerpt selection',
    };
  }
  if (entry.status === 'excerpt' || entry.status === 'needs-reread') return { ...entry };
  return { ...entry, status: 'complete' };
}

// recentBudgetBytes counts UTF-8 bytes of recent text only; pinned excerpts never consume it.
module.exports = function selectExcerpts(entries, cutoffId, previousExcerpts, pinnedIds, recentBudgetBytes) {
  if (!Array.isArray(entries)) throw new Error('Digest entries must be an array');
  if (!Array.isArray(previousExcerpts)) throw new Error('Previous excerpts must be an array');
  if (!Array.isArray(pinnedIds)) throw new Error('Pinned ids must be an array');
  if (!Number.isInteger(recentBudgetBytes) || recentBudgetBytes < 0) {
    throw new Error('Recent excerpt budget must be a non-negative UTF-8 byte count');
  }

  const cutoffIndex = entries.findIndex((entry) => entry && entry.id === cutoffId);
  if (cutoffIndex === -1) throw new Error(`Compaction cutoff entry "${cutoffId}" was not found`);

  const mergedById = new Map();
  for (const candidate of previousExcerpts) {
    const hasEntryFields = candidate
      && typeof candidate.id === 'string'
      && typeof candidate.time === 'string'
      && typeof candidate.source === 'string'
      && typeof candidate.text === 'string';
    const isMissingMarker = candidate
      && typeof candidate.id === 'string'
      && candidate.status === 'needs-reread'
      && typeof candidate.reason === 'string'
      && !Object.hasOwn(candidate, 'time')
      && !Object.hasOwn(candidate, 'source')
      && !Object.hasOwn(candidate, 'text');
    if (!hasEntryFields && !isMissingMarker) {
      throw new Error('Inherited excerpts require entry fields or a needs-reread marker');
    }
    if (mergedById.has(candidate.id)) mergedById.delete(candidate.id);
    mergedById.set(candidate.id, candidate);
  }

  for (const candidate of entries.slice(0, cutoffIndex)) {
    if (
      !candidate
      || typeof candidate.id !== 'string'
      || typeof candidate.time !== 'string'
      || typeof candidate.source !== 'string'
      || typeof candidate.text !== 'string'
    ) {
      throw new Error('Every digest entry requires string id, time, source, and text fields');
    }
    if (mergedById.has(candidate.id)) mergedById.delete(candidate.id);
    mergedById.set(candidate.id, candidate);
  }

  const merged = [...mergedById.values()].filter((candidate) => (
    Object.hasOwn(candidate, 'time')
  )).sort((left, right) => {
    if (left.time < right.time) return -1;
    if (left.time > right.time) return 1;
    return 0;
  });

  const uniquePinnedIds = [...new Set(pinnedIds)];
  const pinnedSet = new Set(uniquePinnedIds);
  const pinned = uniquePinnedIds.map((id) => {
    const excerpt = mergedById.get(id);
    if (!excerpt) {
      return {
        id,
        status: 'needs-reread',
        reason: 'Pinned entry is unavailable before the compaction cutoff',
      };
    }
    return preserveCompleteness(excerpt);
  });

  const eligible = merged.filter((entry) => (
    !pinnedSet.has(entry.id)
    && (entry.source === 'human' || entry.source === 'unknown' || entry.source.startsWith('peer:'))
  ));
  const selectedNewestFirst = [];
  let remainingBytes = recentBudgetBytes;

  for (let index = eligible.length - 1; index >= 0; index -= 1) {
    const entry = eligible[index];
    const textBytes = Buffer.byteLength(entry.text, 'utf8');
    if (textBytes <= remainingBytes) {
      selectedNewestFirst.push(preserveCompleteness(entry));
      remainingBytes -= textBytes;
      continue;
    }
    if (selectedNewestFirst.length > 0 || textBytes <= recentBudgetBytes || recentBudgetBytes === 0) break;

    const bytes = Buffer.from(entry.text, 'utf8');
    const decoder = new TextDecoder('utf-8', { fatal: true });
    let includedBytes = recentBudgetBytes;
    let text = '';
    while (includedBytes > 0) {
      try {
        text = decoder.decode(bytes.subarray(0, includedBytes));
        break;
      } catch {
        includedBytes -= 1;
      }
    }
    const excerpt = preserveCompleteness(entry);
    excerpt.text = text;
    excerpt.includedBytes = includedBytes;
    excerpt.omitted = 'tail';
    if (excerpt.status !== 'needs-reread') {
      excerpt.status = 'excerpt';
      excerpt.originalBytes = entry.status === 'excerpt' ? entry.originalBytes : textBytes;
    }
    selectedNewestFirst.push(excerpt);
    remainingBytes = 0;
    break;
  }

  return { pinned, recent: selectedNewestFirst.reverse() };
};
