const initialAvatars = new Map();

const nameInitial = name => Array.from(String(name || ''))[0] || '?';

const escapeXml = text => text.replace(/[&<>"']/g, character => `&#${character.codePointAt(0)};`);

// An <img> loads SVG as its own document, so theme variables are resolved here and baked in.
function initialAvatar(name) {
  const initial = nameInitial(name);
  if (!initialAvatars.has(initial)) {
    const theme = getComputedStyle(document.documentElement);
    const value = variable => escapeXml(theme.getPropertyValue(variable).trim());
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><circle cx="16" cy="16" r="15.5" fill="${value('--surface-divider')}" stroke="${value('--border-avatar-overlay')}"/><text x="16" y="16" text-anchor="middle" dominant-baseline="central" fill="${value('--ink-avatar-action')}" font-family="${value('--ui')}" font-size="${value('--font-control')}">${escapeXml(initial)}</text></svg>`;
    initialAvatars.set(initial, `data:image/svg+xml,${encodeURIComponent(svg)}`);
  }
  return initialAvatars.get(initial);
}

export function workspaceAvatarFor(workspace, agents, sides) {
  const sideIds = new Set((sides || []).map(side => side.id));
  const mains = Array.isArray(sides) ? workspace.windows.filter(id => agents[id] && !sideIds.has(id)) : [];
  const names = [...mains.map(id => agents[id].displayName || id), workspace.mouseName, workspace.displayName, workspace.id];
  return initialAvatar(names.find(Boolean));
}

export function avatarFor(name, role, displayName) {
  if (role === 'user') return './assets/pitapat-chef.png';
  return initialAvatar(displayName || name);
}
