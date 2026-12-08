const { fingerprint } = require('./sidecar-core');
const homeOrderReference = require('./homeOrderReference');

module.exports = function normalizeHomeGroup(row, source, orderPrefixes) {
  if (!row || typeof row !== 'object' || typeof row.content !== 'string') return null;
  let metadata = row.metadata;
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = {}; }
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) metadata = {};
  const type = source === 'history' ? (metadata.type || 'message') : row.type;
  if (type !== 'message') return null;
  const sender = String((source === 'history' ? metadata.sender : row.sender) || row.sender || '');
  const room = String(row.room || 'group-dev');
  const fields = names => [...new Set([row, metadata].flatMap(object => names
    .filter(name => object[name] !== undefined && object[name] !== null)
    .map(name => String(object[name]))))].sort();
  const attachments = source === 'history' ? metadata.attachments : row.attachments;
  const attachmentIds = (Array.isArray(attachments) ? attachments : []).map(item => (
    typeof item?.url === 'string' && /^\/uploads\/[\w.-]+$/.test(item.url) && !item.url.includes('..')
      ? ['url', item.url] : ['rejected', fingerprint(JSON.stringify(item))]
  ));
  const identity = JSON.stringify([
    sender, row.content, room,
    fields(['order_id', 'orderId']), fields(['revision', 'audit_revision']),
    fields(['kind', 'order_kind', 'orderKind']), attachmentIds,
  ]);
  const displayName = source === 'history' ? metadata.displayName : row.displayName;
  const toRaw = source === 'history' ? metadata.to : row.to;
  const to = Array.isArray(toRaw) && toRaw.length
    && toRaw.every(item => typeof item === 'string' && item) ? toRaw : null;
  // The server's own row number: history rows carry `id`, pushed events carry
  // `messageId`. Anything that is not a positive integer means the server
  // does not number that row (old server, system notice) — keep it null.
  const homeIdRaw = source === 'history' ? row.id : row.messageId;
  const homeMessageId = Number.isInteger(homeIdRaw) && homeIdRaw > 0 ? homeIdRaw : null;
  // The row's own paging cursor, straight from the home (a mousecrew home mints
  // one per row). Carried through untouched: it is not identity, it is not
  // guessed here, and a home that does not mint them leaves it null.
  const before = typeof row.before === 'string' && row.before ? row.before : null;
  // The home's own mention resolution for this row: which windows it @-mentions
  // and whether each was addressed as a window or as a mouse. A mousecrew home
  // stamps this on the row (an empty array when it resolved no one); only a row
  // WITHOUT the key at all comes from an older home, and only that one makes
  // the member fall back to parsing the text. A key that is present but holds
  // anything else — null included — means the home said "no one",
  // and the inbox logs the malformed field.
  const mentionsRaw = source === 'history' ? metadata.mentions : row.mentions;
  const mentionsValid = Array.isArray(mentionsRaw)
    && mentionsRaw.every(item => typeof item?.id === 'string' && item.id
      && typeof item?.mouseTarget === 'boolean');
  const mentionsMalformed = mentionsRaw !== undefined && !mentionsValid;
  const mentions = mentionsRaw === undefined ? null
    : mentionsValid
    ? mentionsRaw.map(item => ({ id: item.id, mouseTarget: item.mouseTarget }))
    : [];
  return { sender, room, content: row.content, attachments,
    displayName: typeof displayName === 'string' ? displayName : null, to, homeMessageId, before, mentions,
    mentionsMalformed,
    noDispatch: (source === 'history' ? metadata.noDispatch : row.noDispatch) === true,
    role: typeof row.role === 'string' ? row.role : null,
    ts: typeof row.ts === 'string' ? row.ts : null,
    orderRef: homeOrderReference({ ...row, metadata }, orderPrefixes),
    key: source === 'history' ? fingerprint(String(row.ts || ''), homeMessageId === null ? identity : `${homeMessageId}:${identity}`) : null,
    matchKey: fingerprint(identity) };
};
