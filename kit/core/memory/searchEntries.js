'use strict';

function searchEntries(entries, query) {
  const needle = query.trim().toLowerCase();
  if (!needle) return [];
  const matches = [];
  for (const entry of entries) {
    if (entry.status !== 'current') continue;
    const fields = [entry.title, entry.content, entry.focus, ...entry.triggers, ...entry.aliases];
    if (fields.some((field) => field?.toLowerCase().includes(needle))) matches.push(entry);
    if (matches.length === 5) break;
  }
  return matches;
}

module.exports = searchEntries;
