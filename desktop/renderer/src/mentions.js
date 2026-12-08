export function selectableMembers(agents) {
  const entries = Object.entries(agents).filter(([, agent]) => agent.side?.collected !== true);
  const ordered = [], placed = new Set();
  for (const [id, agent] of entries) {
    if (agent.side) continue;
    ordered.push([id, agent]); placed.add(id);
    if (!agent.workspace) continue;
    for (const [sideId, side] of entries) {
      if (side.side && side.workspace === agent.workspace && !placed.has(sideId)) {
        ordered.push([sideId, side]); placed.add(sideId);
      }
    }
  }
  return [...ordered, ...entries.filter(([id]) => !placed.has(id))];
}

export function mentionMembers(agents) {
  const entries = Object.entries(agents);
  return selectableMembers(agents).map(([id, agent]) => {
    const name = agent.displayName || id;
    const duplicate = entries.some(([other, item]) => other !== id && (item.displayName || other).toLowerCase() === name.toLowerCase());
    return { id, name, token: duplicate ? id : name, duplicate };
  });
}

export function insertMention(value, start, end, token) {
  const before = value.slice(0, start), after = value.slice(end);
  const insertion = `${before && !/\s$/.test(before) ? ' ' : ''}@${token} `;
  return { text: before + insertion + after, cursor: before.length + insertion.length };
}
