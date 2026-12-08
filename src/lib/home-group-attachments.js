'use strict';

const PREFIX = 'home-group-attachment:';

function attachmentEndpoint(file) {
  return `/api/group/attachment?${new URLSearchParams({ path: file })}`;
}

function project(attachments) {
  return (Array.isArray(attachments) ? attachments : []).map(item => {
    if (!item || typeof item.name !== 'string' || !item.name || typeof item.path !== 'string' || !item.path) {
      return { name: `${typeof item?.name === 'string' && item.name ? item.name : '附件'}（附件记录坏了）` };
    }
    return { name: item.name, url: PREFIX + Buffer.from(JSON.stringify(item.path)).toString('base64url') };
  });
}

function readHandle(handle) {
  if (typeof handle !== 'string' || !handle.startsWith(PREFIX)) throw new Error('invalid_attachment');
  const encoded = handle.slice(PREFIX.length);
  const bytes = Buffer.from(encoded, 'base64url');
  if (!encoded || bytes.toString('base64url') !== encoded) throw new Error('invalid_attachment');
  const file = JSON.parse(bytes.toString('utf8'));
  if (typeof file !== 'string' || !file) throw new Error('invalid_attachment');
  return attachmentEndpoint(file);
}

module.exports = { attachmentEndpoint, project, readHandle };
