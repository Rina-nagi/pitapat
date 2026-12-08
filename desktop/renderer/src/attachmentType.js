export function attachmentType(file) {
  const imageTypes = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
  return file.type || imageTypes[file.name.split('.').pop().toLowerCase()] || 'application/octet-stream';
}
