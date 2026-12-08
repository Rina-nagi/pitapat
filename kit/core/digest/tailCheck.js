module.exports = function tailCheck(lastCoveredId, entries) {
  if (typeof lastCoveredId !== 'string' || lastCoveredId.length === 0) {
    throw new Error('Tail checking requires the last covered entry id');
  }
  if (!Array.isArray(entries)) throw new Error('Tail checking requires an entry array');
  const coveredIndex = entries.findIndex((entry) => entry && entry.id === lastCoveredId);
  if (coveredIndex === -1) throw new Error(`Last covered entry "${lastCoveredId}" was not found`);

  const newEntries = entries.slice(coveredIndex + 1).filter((entry) => {
    if (!entry || typeof entry.id !== 'string' || typeof entry.source !== 'string') {
      throw new Error('Every tail entry requires string id and source fields');
    }
    return entry.source === 'human' || entry.source.startsWith('peer:');
  });
  return { hasNew: newEntries.length > 0, entries: newEntries };
};
