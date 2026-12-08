export const isImage = name => /\.(png|jpe?g|gif|webp)$/i.test(name);
export const projectDate = value => {
  const date = new Date(value);
  return value && Number.isFinite(date.getTime()) ? date.toLocaleString() : '—';
};
export function sortEntries(entries) {
  return [...entries].sort((a, b) => (a.kind === 'directory' ? 0 : 1) - (b.kind === 'directory' ? 0 : 1)
    || (a.name === 'feature-map.md' ? -1 : b.name === 'feature-map.md' ? 1 : a.name.localeCompare(b.name)));
}
