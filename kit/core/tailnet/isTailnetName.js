const SUFFIX = '.ts.net';

// MagicDNS names end in the tailnet's `.ts.net` domain. A trailing dot is the
// DNS root and says nothing about the name, so it is dropped before judging.
function isTailnetName(hostname) {
  if (typeof hostname !== 'string') return false;
  const name = hostname.replace(/\.+$/, '').toLowerCase();
  return name.length > SUFFIX.length && name.endsWith(SUFFIX);
}

module.exports = isTailnetName;