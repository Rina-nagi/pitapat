// identity.js — pure name resolution over the current window roster.

const { mentionsIn } = require('./mentions');
const { MouseWindowTarget, selectMouseWindow } = require('./mouse-window-target');

function isCompanionWorkspace(workspace) {
  return workspace?.companion === true;
}

function homeIdentityValid(home) {
  return !!home && typeof home === 'object' && !Array.isArray(home)
    && !Object.keys(home).some(key => !['id', 'name', 'aliases'].includes(key))
    && typeof home.id === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(home.id)
    && (home.name === undefined || (typeof home.name === 'string' && !!home.name.trim()
      && home.name === home.name.trim() && home.name.length <= 64 && !/[\0\r\n@]/.test(home.name)))
    && Array.isArray(home.aliases) && home.aliases.length <= 20
    && !home.aliases.some(name => typeof name !== 'string' || !name.trim()
      || name !== name.trim() || name.length > 64 || /[\0\r\n@]/.test(name));
}

function normalizeHomeIdentity(home) {
  return homeIdentityValid(home) ? { id: home.id, ...(home.name ? { name: home.name } : {}), aliases: [...home.aliases] } : null;
}
function validateWorkspaceHomeIdentities(workspaces) {
  const names = new Map();
  const errors = [];
  for (const [index, workspace] of workspaces.entries()) {
    if (workspace?.homeIdentity == null && workspace?.mouseName == null) continue;
    const where = `workspace "${workspace.id || `(index ${index})`}"`;
    if (workspace.homeIdentity != null && !homeIdentityValid(workspace.homeIdentity)) {
      errors.push(`${where}: homeIdentity must have an English id and an array of aliases`);
      continue;
    }
    for (const name of [workspace.mouseName, workspace.homeIdentity?.id, workspace.homeIdentity?.name,
      ...(workspace.homeIdentity?.aliases || [])].filter(Boolean)) {
      if (names.has(name) && names.get(name) !== workspace.id) {
        errors.push(`${where}: homeIdentity name is already claimed by another workspace`);
      }
      names.set(name, workspace.id);
    }
  }
  return { names, errors };
}

function mouseNameOf(workspace) {
  return workspace?.mouseName || workspace?.mouse?.displayName || workspace?.homeIdentity?.name
    || workspace?.homeIdentity?.aliases?.[0] || workspace?.displayName || workspace?.id || '';
}
function threadActor(manager, agent) {
  if (!agent) return null;
  const window = manager?.get?.(agent);
  return window?.workspaceIdentity?.id || window?.workspace || agent;
}

function buildIdentity(initialAgents, workspaces = [], mouseBodies, store) {
  const targeting = new MouseWindowTarget({ mouseBodies, store });
  let displayNames = new Map();
  let models = new Map();
  let triggers = [];
  let names = [];
  let aliasToIds = new Map();
  let canonicalIds = new Map();
  let windowAliasToIds = new Map();
  let workspaceAliasToIds = new Map();
  let windowsById = new Map();
  let workspaceOwners = new Map();
  let stableWindowIds = new Map();
  let stableWorkspaceIds = new Map();
  let stableHomeIds = new Map();
  let stableMouseIds = new Map();
  let mouseIds = new Map();

  function compile(agents, bodies) {
    const currentWorkspaces = typeof workspaces === 'function' ? workspaces() : workspaces;
    const nextDisplayNames = new Map();
    const nextModels = new Map();
    let nextTriggers = [];
    const nextAliasToIds = new Map();
    const nextCanonicalIds = new Map();
    const nextWindowAliasToIds = new Map();
    const nextWorkspaceAliasToIds = new Map();
    const nextWindowsById = new Map();
    const nextWorkspaceOwners = new Map();
    const nextStableWindowIds = new Map();
    const nextStableWorkspaceIds = new Map();
    const nextStableHomeIds = new Map();
    const nextStableMouseIds = new Map();
    const nextMouseIds = new Map();
    const workspaceMice = new Map((currentWorkspaces || []).map(workspace => [workspace.id, {}]));
    const homeMice = new Map();

    function mouseForAgent(agent) {
      const bodyWorkspace = bodies?.localWorkspaceFor(agent);
      if (bodyWorkspace && workspaceMice.has(bodyWorkspace)) return workspaceMice.get(bodyWorkspace);
      if (agent.workspace == null) {
        const id = agent.workspaceIdentity?.id;
        const group = bodies?.contains(id, agent.bridgedDevice) ? `body:${id}` : id;
        if (id && !homeMice.has(group)) homeMice.set(group, {});
        return id ? homeMice.get(group) : {};
      }
      if (!workspaceMice.has(agent.workspace)) workspaceMice.set(agent.workspace, {});
      return workspaceMice.get(agent.workspace);
    }

    function addMouseId(ids, id, mouse) {
      if (id == null) return;
      const key = String(id).trim().toLowerCase();
      const mice = ids.get(key) || new Set();
      mice.add(mouse);
      ids.set(key, mice);
    }

    function addStableMouse(id, mouse, priority) {
      if (id == null) return;
      const key = String(id).trim().toLowerCase();
      const existing = nextStableMouseIds.get(key);
      if (!existing || priority < existing.priority) {
        nextStableMouseIds.set(key, { mouse, priority });
      } else if (priority === existing.priority && existing.mouse !== mouse) {
        nextStableMouseIds.set(key, { mouse: null, priority });
      }
    }

    function addAliases(index, names, ids) {
      for (const name of names) {
        const key = String(name).toLowerCase();
        const matches = index.get(key) || [];
        for (const id of ids) if (!matches.includes(id)) matches.push(id);
        index.set(key, matches);
      }
    }

    function addNames(names, ids) {
      addAliases(nextAliasToIds, names, ids);
      for (const name of names) {
        const text = String(name);
        nextTriggers.push({ text, ids: nextAliasToIds.get(text.toLowerCase()) });
      }
    }

    for (const agent of agents) {
      nextDisplayNames.set(agent.id, agent.displayName);
      nextModels.set(agent.id, agent.model || (agent.pi && agent.pi.model) || null);
      nextCanonicalIds.set(String(agent.id).toLowerCase(), agent.id);
      nextStableWindowIds.set(String(agent.id).toLowerCase(), agent.id);
      nextWindowsById.set(agent.id, agent);
      const agentNames = new Set([agent.id, agent.displayName, ...(agent.aliases || [])]);
      const mouse = mouseForAgent(agent);
      if (agent.workspace == null && agent.workspaceIdentity?.id) {
        addStableMouse(agent.workspaceIdentity.id, mouse,
          bodies?.contains(agent.workspaceIdentity.id, agent.bridgedDevice) ? 3 : 4);
        addMouseId(nextMouseIds, agent.workspaceIdentity.id, mouse);
      }
      addStableMouse(agent.id, mouse, 0);
      for (const name of agentNames) addMouseId(nextMouseIds, name, mouse);
      addAliases(nextWindowAliasToIds, agentNames, [agent.id]);
      addNames(agentNames, [agent.id]);
    }
    for (const workspace of currentWorkspaces || []) {
      const windows = agents.filter(agent => agent.workspace === workspace.id);
      const mains = windows.filter(agent => !agent.side);
      const targets = (mains.length ? mains : windows.filter(agent => agent.side)).map(agent => agent.id);
      const home = normalizeHomeIdentity(workspace.homeIdentity);
      const owner = mains.length === 1 ? mains[0].id : workspace.id;
      nextWorkspaceOwners.set(workspace.id, owner);
      nextDisplayNames.set(workspace.id, mouseNameOf(workspace));
      nextCanonicalIds.set(String(workspace.id).toLowerCase(), owner);
      nextStableWorkspaceIds.set(String(workspace.id).toLowerCase(), workspace.id);
      if (home) {
        nextCanonicalIds.set(home.id.toLowerCase(), owner);
        nextStableHomeIds.set(home.id.toLowerCase(), workspace.id);
      }
      const mouse = workspaceMice.get(workspace.id);
      const workspaceNames = new Set([
        workspace.id, workspace.displayName, mouseNameOf(workspace),
        ...(home ? [home.id, home.name, ...home.aliases] : []),
      ].filter(Boolean));
      addStableMouse(workspace.id, mouse, 1);
      if (home) addStableMouse(home.id, mouse, 2);
      for (const name of workspaceNames) addMouseId(nextMouseIds, name, mouse);
      addAliases(nextWorkspaceAliasToIds, workspaceNames, [workspace.id]);
      addNames(workspaceNames, targets);
    }

    const seen = new Set();
    nextTriggers = nextTriggers.filter(({ text }) => {
      const key = text.toLowerCase();
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    nextTriggers.sort((left, right) => right.text.length - left.text.length);
    return {
      displayNames: nextDisplayNames,
      models: nextModels,
      triggers: nextTriggers,
      names: nextTriggers.map(({ text }) => text),
      aliasToIds: nextAliasToIds,
      canonicalIds: nextCanonicalIds,
      windowAliasToIds: nextWindowAliasToIds,
      workspaceAliasToIds: nextWorkspaceAliasToIds,
      windowsById: nextWindowsById,
      workspaceOwners: nextWorkspaceOwners,
      stableWindowIds: nextStableWindowIds,
      stableWorkspaceIds: nextStableWorkspaceIds,
      stableHomeIds: nextStableHomeIds,
      stableMouseIds: nextStableMouseIds,
      mouseIds: nextMouseIds,
    };
  }

  function replace(agents) {
    const next = compile(agents, mouseBodies?.view());
    displayNames = next.displayNames;
    models = next.models;
    triggers = next.triggers;
    names = next.names;
    aliasToIds = next.aliasToIds;
    canonicalIds = next.canonicalIds;
    windowAliasToIds = next.windowAliasToIds;
    workspaceAliasToIds = next.workspaceAliasToIds;
    windowsById = next.windowsById;
    workspaceOwners = next.workspaceOwners;
    stableWindowIds = next.stableWindowIds;
    stableWorkspaceIds = next.stableWorkspaceIds;
    stableHomeIds = next.stableHomeIds;
    stableMouseIds = next.stableMouseIds;
    mouseIds = next.mouseIds;
  }

  replace(initialAgents);

  function workTargetOf(name) {
    if (name == null) return null;
    const key = String(name).trim().toLowerCase();
    const stableWindow = stableWindowIds.get(key);
    if (stableWindow) {
      return {
        kind: 'window',
        id: stableWindow,
        workspaceId: windowsById.get(stableWindow)?.workspace || null,
      };
    }
    const registered = registeredWorkTarget(key);
    if (registered) return registered.target;
    const stableWorkspace = stableWorkspaceIds.get(key) || stableHomeIds.get(key);
    if (stableWorkspace) {
      return {
        kind: 'workspace',
        id: workspaceOwners.get(stableWorkspace) || stableWorkspace,
        workspaceId: stableWorkspace,
      };
    }
    const windows = windowAliasToIds.get(key) || [];
    if (windows.length === 1) {
      return {
        kind: 'window',
        id: windows[0],
        workspaceId: windowsById.get(windows[0])?.workspace || null,
      };
    }
    if (windows.length > 1) return null;
    const workspaces = workspaceAliasToIds.get(key) || [];
    if (workspaces.length !== 1) return null;
    return {
      kind: 'workspace',
      id: workspaceOwners.get(workspaces[0]) || workspaces[0],
      workspaceId: workspaces[0],
    };
  }

  function registeredWorkTarget(key) {
    const candidates = [...windowsById.values()].filter(window => sameMouse(key, window.id));
    if (!candidates.some(window => targeting.registeredOriginStatus(window) !== null)) return null;
    const workspaces = workspaceAliasToIds.get(key) || [];
    const mouseName = workspaces.length > 0 || candidates.some(window => [window.workspaceIdentity?.id,
      window.workspaceIdentity?.name, ...(window.workspaceIdentity?.aliases || [])]
      .some(name => name && String(name).toLowerCase() === key));
    if (!mouseName) return null;
    const selected = selectMouseWindow(candidates.filter(window => targeting.registeredOriginStatus(window) !== false));
    if (!selected) return { target: null };
    const workspaceId = selected.workspace || null;
    return { target: workspaceId && workspaces.includes(workspaceId)
      ? { kind: 'workspace', id: workspaceOwners.get(workspaceId) || workspaceId, workspaceId }
      : { kind: 'window', id: selected.id, workspaceId } };
  }

  function normalizeAgentId(name) {
    if (name == null) return name;
    return workTargetOf(name)?.id || String(name).trim();
  }

  function workspaceIdOf(name) {
    return workTargetOf(name)?.workspaceId || null;
  }

  function windowOf(name) {
    const id = normalizeAgentId(name);
    return windowsById.get(id) || null;
  }

  function sameMouse(left, right) {
    if (left == null || right == null) return false;
    const leftKey = String(left).trim().toLowerCase();
    const rightKey = String(right).trim().toLowerCase();
    const stableLeft = stableMouseIds.get(leftKey);
    const stableRight = stableMouseIds.get(rightKey);
    const leftMice = mouseIds.get(leftKey);
    const rightMice = mouseIds.get(rightKey);
    const leftMouse = stableLeft ? stableLeft.mouse
      : (leftMice?.size === 1 ? leftMice.values().next().value : null);
    const rightMouse = stableRight ? stableRight.mouse
      : (rightMice?.size === 1 ? rightMice.values().next().value : null);
    return Boolean(leftMouse && rightMouse && leftMouse === rightMouse);
  }

  function resolveWindow(name, manager, activity, senderId = null) {
    const key = String(name).trim().toLowerCase();
    let candidates = (aliasToIds.get(key) || []).map(id => windowsById.get(id));
    const currentWorkspaces = typeof workspaces === 'function' ? workspaces() : workspaces;
    const ids = workspaceAliasToIds.get(key);
    const workspace = ids?.length === 1 && currentWorkspaces?.find(row => row.id === ids[0]);
    const companion = isCompanionWorkspace(workspace);
    if (!activity && !companion && !candidates.some(window => targeting.originalStatus(window, manager) !== null)) return null;
    const target = !activity && !companion && workTargetOf(key);
    if (!activity && !companion && !target) return null;
    const relaying = candidates.some(window => targeting.relayFor(window.workspaceIdentity?.id, manager));
    if (relaying && stableWindowIds.has(key)
      && windowsById.get(stableWindowIds.get(key)).workspaceIdentity?.id !== key) return windowsById.get(stableWindowIds.get(key));
    if (relaying) candidates = [...windowsById.values()].filter(window => sameMouse(key, window.id));
    const scoped = companion && !relaying ? candidates.filter(window => window.workspace === workspace.id) : [];
    const windows = scoped.length ? scoped
      : candidates.filter(window => activity || companion || sameMouse(target.id, window.id));
    const mains = scoped.filter(window => !window.side);
    return targeting.pickWindow(mains.length ? mains : windows.filter(window => window.id !== senderId), manager,
      { activity, companion: companion && mains.length > 0 });
  }

  function recipientIdOf(name, manager, activity, senderId) {
    const window = [...windowsById.values()].find(window => sameMouse(name, window.id));
    if (activity || targeting.relayFor(window?.workspaceIdentity?.id, manager)) {
      return resolveWindow(name, manager, activity, senderId)?.id || null;
    }
    return name;
  }

  // The universe is every name this scope answers to: the roster's triggers plus
  // caller-passed extraNames (dispatch adds workspace names). Longest wins at each "@";
  // the sender is excluded only after resolution, never before.
  function computeMentionTargets(content, rawSender, activity = {}, extraNames = [], manager, onResolved) {
    const senderId = normalizeAgentId(rawSender);
    const byText = new Map(triggers.map((trigger) => [trigger.text.toLowerCase(), trigger]));
    const hits = new Set();
    for (const name of mentionsIn(content, [...byText.keys(), ...extraNames])) {
      const trigger = byText.get(name);
      if (!trigger) continue;
      const selected = recipientIdOf(name, manager, activity, senderId);
      if (selected && selected !== senderId) {
        hits.add(selected);
        onResolved?.(name, selected);
      }
    }
    return [...hits];
  }

  function displayNameOf(id) {
    return displayNames.get(normalizeAgentId(id)) || id;
  }

  // Whether a name resolves to a rostered agent or workspace. Unknown names
  // (e.g. a human owner's display name) are left for the caller to handle —
  // the contract's verdict there is "log only, don't post".
  function isKnown(name) {
    if (name == null) return false;
    const key = String(name).trim().toLowerCase();
    return canonicalIds.has(key) || (aliasToIds.get(key) || []).length > 0;
  }

  function modelOf(id) {
    return models.get(normalizeAgentId(id)) || null;
  }

  return {
    normalizeAgentId,
    recipientIdOf,
    relay: targeting.relay,
    relayFor: (mouse, manager) => targeting.relayFor(mouse, manager),
    originalStatus: (window, manager) => targeting.originalStatus(window, manager),
    pickWindow: (windows, manager, options) => targeting.pickWindow(windows, manager, options),
    resolveWindow,
    workspaceIdOf,
    workTargetOf,
    windowOf,
    isKnown,
    sameMouse,
    computeMentionTargets,
    displayNameOf,
    modelOf,
    replace,
    get displayNames() { return Object.fromEntries(displayNames); },
    get triggers() { return triggers; },
    // Every name the roster answers to — id, displayName, and aliases. Callers that
    // resolve mentions against a wider scope (the sidecar, the empty-workspace
    // notice) start from this list, not from their own delivery subset.
    get names() { return [...names]; },
    get aliasToId() {
      return Object.fromEntries([...aliasToIds].map(([key, ids]) => [
        key, ids.length === 1 ? ids[0] : null,
      ]));
    },
  };
}

module.exports = {
  buildIdentity, homeIdentityValid, normalizeHomeIdentity, validateWorkspaceHomeIdentities, mouseNameOf,
  threadActor, isCompanionWorkspace,
};
