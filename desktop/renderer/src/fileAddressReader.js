import { projectDocument } from './fileAddress.js';
import { isImage } from './fileFormat.js';

export async function readAddress(address, files, projects, { images = false, signal } = {}) {
  if (!address.location) return { locations: await files.locations() };
  if (address.kind === 'directory') {
    const directory = await files.directory(address.location.id, address.path);
    const summaries = address.location.id === 'projects' && !address.path ? await projects.list() : [];
    return { directory, summaries };
  }
  const document = projectDocument(address);
  if (document) return { document: await projects.read(document.project, document.file) };
  if (images && isImage(address.path)) {
    const blob = await files.image(address.location.id, address.path, { signal });
    return { file: { type: 'image', name: address.path.split('/').at(-1), blob, size: blob.size, mimeType: blob.type } };
  }
  return { file: await files.file(address.location.id, address.path) };
}
