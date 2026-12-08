const { lastSpokenAt } = require('./mouse-window-target');

function createRecentActivity({ manager, identity, hub }) {
  const listedAgents = () => (typeof manager.list === 'function'
    ? manager.list()
    : (manager.registry ? [...manager.registry.values()] : []));
  const activityStatements = hub.store && hub.store.db && typeof hub.store.db.prepare === 'function'
    ? {
      group: hub.store.db.prepare(`
        SELECT ts FROM messages
        WHERE channel = ? AND json_valid(metadata)
          AND json_extract(metadata, '$.sender') = ?
        ORDER BY ts DESC, id DESC LIMIT 1
      `),
      direct: hub.store.db.prepare(`
        SELECT ts FROM messages
        WHERE channel = ? AND (role = 'user' OR (role = 'assistant' AND json_valid(metadata)
          AND json_type(metadata, '$.replyPairId') = 'text'
          AND length(json_extract(metadata, '$.replyPairId')) > 0))
        ORDER BY ts DESC, id DESC LIMIT 1
      `),
    }
    : null;

  return function recentActivity() {
    const activity = {
      spoken: Object.create(null), group: Object.create(null), direct: Object.create(null),
    };
    for (const agent of listedAgents()) {
      const time = lastSpokenAt(manager, agent.id);
      if (Number.isFinite(time)) activity.spoken[agent.id] = new Date(time).toISOString();
    }
    if (!hub.store || !hub.store.msg || !hub.store.msg.recent) return activity;

    if (activityStatements) {
      for (const agent of listedAgents()) {
        const group = activityStatements.group.get(hub.channel || 'group', agent.id);
        const direct = activityStatements.direct.get(`dm-${agent.id}`);
        if (group) activity.group[agent.id] = group.ts;
        if (direct) activity.direct[agent.id] = direct.ts;
      }
      return activity;
    }

    for (const row of hub.store.msg.recent.all(hub.channel || 'group', 200)) {
      let metadata;
      try { metadata = JSON.parse(row.metadata || '{}'); } catch { continue; }
      const sender = identity.normalizeAgentId(metadata.sender);
      if (manager.get(sender) && activity.group[sender] === undefined) {
        activity.group[sender] = row.ts;
      }
    }
    for (const agent of listedAgents()) {
      const row = hub.store.msg.recent.all(`dm-${agent.id}`, 200).find(message => {
        if (message.role === 'user') return true;
        if (message.role !== 'assistant') return false;
        let metadata;
        try { metadata = JSON.parse(message.metadata); } catch { return false; }
        return typeof metadata?.replyPairId === 'string' && !!metadata.replyPairId;
      });
      if (row) activity.direct[agent.id] = row.ts;
    }
    return activity;
  };
}

module.exports = { createRecentActivity };
