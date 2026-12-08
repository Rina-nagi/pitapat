// workspace.js — one crew member, one repo. Enforced here rather than documented elsewhere.
//
// Why this is a module and not a paragraph in the README:
//
// Humans hesitate before editing code they don't own. Agents don't. Point two agents at
// the same tree and they will each finish their own half of the same file, confidently,
// and you get to spend a day working out which half is real. Worse, an agent that writes
// directly into a deployment tree turns the next fast-forward pull into an error, and the
// whole release lane stops — days later, with the cause four commits back.
//
// So: assignment is a checked operation. An agent may only be given work whose repo is in
// its `repos` list.

class WorkspaceRules {
  /**
   * @param {Array} agents normalized agent configs
   */
  constructor(agents, workspaces = []) {
    this.workspaces = typeof workspaces === 'function' ? workspaces : () => workspaces;
    this.refresh(agents);
  }

  refresh(agents) {
    this.byId = new Map(agents.map((a) => [a.id, a]));
  }

  get(id) { return this.byId.get(id) || null; }

  workspaceWindows(id) {
    return [...this.byId.values()].filter((agent) => agent.workspace === id);
  }

  hasWorkspace(id) {
    return (this.workspaces() || []).some((workspace) => workspace.id === id);
  }

  setCompanionActive(service) { this.companionActive = service; }

  mainWindow(id) {
    const mains = this.workspaceWindows(id).filter((agent) => !agent.side);
    if (mains.length === 1) return mains[0];
    return this.companionActive?.selected(mains) || null;
  }

  workConfig(id) {
    const window = this.get(id);
    if (window) return window;
    if (!this.hasWorkspace(id)) return null;
    return this.mainWindow(id) || this.workspaceWindows(id)[0] || { id, repos: [] };
  }

  /**
   * May `agentId` be assigned an order belonging to `repo`?
   * An order with no repo is unscoped (docs, chores) and allowed anywhere — being strict
   * there would just push people to invent a fake repo name.
   * An agent with no `repos` list is unrestricted, which is the sane default for a
   * single-repo setup where the whole feature would otherwise be noise.
   */
  canWork(agentId, repo) {
    const a = this.workConfig(agentId);
    if (!a) return { ok: false, reason: `unknown agent "${agentId}"` };
    if (!repo) return { ok: true };
    if (!a.repos || a.repos.length === 0) return { ok: true };
    if (a.repos.includes(repo)) return { ok: true };
    return {
      ok: false,
      reason: `"${agentId}" does not own repo "${repo}" (owns: ${a.repos.join(', ') || 'none'}) — ` +
              `assign it to whoever does instead of letting it edit a tree it doesn't manage`,
    };
  }

  /** Who should this repo's work go to? Useful for error messages and for routing hints. */
  ownersOf(repo) {
    const ids = [];
    const workspaces = this.workspaces() || [];
    const workspaceIds = new Set(workspaces.map((workspace) => workspace.id));
    for (const item of workspaces) {
      const main = this.mainWindow(item.id);
      const id = main?.id || item.id;
      const config = this.workConfig(id);
      if (!repo || config?.repos?.includes(repo)) ids.push(id);
    }
    for (const agent of this.byId.values()) {
      if (agent.workspace && workspaceIds.has(agent.workspace)) continue;
      if (!repo || agent.repos?.includes(repo)) ids.push(agent.id);
    }
    return ids;
  }

}

module.exports = { WorkspaceRules };
