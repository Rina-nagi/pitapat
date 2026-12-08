import { useCallback } from 'react';
import { usePagedSelection } from './pagedSelection.js';
import { normalizeMemoryPage, readMemoryPage } from './memoryAddress.js';

const memoryRows = page => [
  ...page.entries.map(entry => ({ entry, matched: true })),
  ...page.related.map(entry => ({ entry, matched: false })),
];
const memoryRowKey = ({ entry, matched }) => `${matched}:${entry.id}`;

export default function useMemoryEntries(client, workspaceId, search, connected) {
  const revision = client.revision?.();
  const read = useCallback(async (cursor, signal) => {
    const response = await readMemoryPage(client, workspaceId, { ...search, cursor }, signal);
    return normalizeMemoryPage(response);
  }, [client, workspaceId, search, revision]);
  return usePagedSelection(read, memoryRows, memoryRowKey, connected);
}
