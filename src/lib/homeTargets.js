const { mentionsIn } = require('./mentions');

function resolve(windows, message, kind) {
  // A message marked noDispatch is a reply that must not wake anyone — the
  // one-hop rule, honored on this device: it is still shown and recorded seen.
  if (message.noDispatch === true) return { windowTargets: [], mouseTargets: [] };
  // A mousecrew home stamps its own mention resolution on the row. When the
  // row carries it, resolve from that field instead of re-parsing the text —
  // the member may not know the names the home resolved by.
  if (kind === 'group' && Array.isArray(message.mentions)) {
    const windowTargets = [];
    const mouseTargets = [];
    // The field's ids are what the home knows each window by — the home address
    // this device pushed (homeIdentity.id). That address can collide with some
    // other window's local id here, so the address map wins over the id map.
    const byId = new Map(windows.map(window => [window.id, window]));
    const byHomeId = new Map();
    for (const window of windows) {
      if (window.homeIdentity?.id) byHomeId.set(window.homeIdentity.id, window);
    }
    for (const mention of message.mentions) {
      const window = byHomeId.get(mention.id) || byId.get(mention.id);
      if (!window) continue;
      // Echo guard, same rule as the text path: the sending window never hears
      // itself; a mouse-level call from the same mouse also skips its own
      // windows — but an explicit window-level call still reaches siblings.
      const windowNames = window.homeIdentity
        ? [window.homeIdentity.id, ...window.homeIdentity.aliases] : [];
      const identityNames = window.workspaceIdentity
        ? [window.workspaceIdentity.id, window.workspaceIdentity.name,
          ...(window.workspaceIdentity.aliases || [])].filter(Boolean) : [];
      if (windowNames.includes(message.sender)) continue;
      if (mention.mouseTarget && identityNames.includes(message.sender)) continue;
      if (mention.mouseTarget) mouseTargets.push(window.id);
      else windowTargets.push(window.id);
    }
    return { windowTargets, mouseTargets };
  }
  const universe = [];
  const mouseNames = new Set();
  const directAddressIds = new Set();
  for (const window of windows) {
    const mouse = window.workspaceIdentity;
    const address = window.homeIdentity;
    if (mouse) {
      const names = [mouse.id, mouse.name, ...mouse.aliases].filter(Boolean);
      universe.push(...names);
      names.forEach(name => mouseNames.add(name));
    }
    if (address) {
      universe.push(address.id, ...address.aliases);
      // A main address may equal the mouse id; that spelling keeps its mouse-level routing.
      if (address.id !== mouse?.id) directAddressIds.add(address.id);
    }
  }
  const to = Array.isArray(message.to) && message.to.length
    && message.to.every(item => typeof item === 'string' && item)
    ? new Set(message.to) : null;
  const mouseTo = to ? new Set([...to].filter(name => !directAddressIds.has(name))) : null;
  const mentioned = new Set(mentionsIn(message.content, universe, { caseSensitive: true }));
  const windowTargets = [];
  const mouseTargets = [];
  for (const window of windows) {
    const identity = window.workspaceIdentity;
    if (!identity) continue;
    const identityNames = [identity.id, identity.name, ...identity.aliases].filter(Boolean);
    const windowNames = window.homeIdentity
      ? [window.homeIdentity.id, ...window.homeIdentity.aliases] : [];
    const direct = kind === 'dm'
      ? directAddressIds.has(message.target) && window.homeIdentity?.id === message.target
      : to
        ? !!window.homeIdentity && directAddressIds.has(window.homeIdentity.id) && to.has(window.homeIdentity.id)
        : windowNames.some(name => !mouseNames.has(name) && mentioned.has(name));
    // Echo guard: the sending window never hears itself; its sibling windows do when addressed by window.
    if (kind === 'group' && (windowNames.includes(message.sender)
      || (!direct && identityNames.includes(message.sender)))) continue;
    const mouse = kind === 'dm' ? message.target === identity.id
      : to ? mouseTo.has(identity.id) : identityNames.some(name => mentioned.has(name));
    if (direct) windowTargets.push(window.id);
    if (mouse) mouseTargets.push(window.id);
  }
  return { windowTargets, mouseTargets };
}

function homeTargets(windows, message, kind) {
  const { windowTargets, mouseTargets } = resolve(windows, message, kind);
  const selected = new Set([...windowTargets, ...mouseTargets]);
  return windows.filter(window => selected.has(window.id)).map(window => window.id);
}

homeTargets.resolve = resolve;
module.exports = homeTargets;
