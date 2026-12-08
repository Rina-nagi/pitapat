export function byteSize(bytes) {
  if (!Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  const kb = +(bytes / 1024).toFixed(1);
  if (kb < 1024) return `${kb} KB`;
  return `${+(bytes / 1024 ** 2).toFixed(1)} MB`;
}
