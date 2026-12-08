// config.js — load + validate config and the agent roster.
//
// Two rules worth knowing before you edit this file:
//
// 1. Validation is a feature, not paperwork. Every check below exists because the
//    equivalent misconfiguration produced a *silent* wrong behaviour in the system
//    this was extracted from — nothing crashed, it just quietly did the wrong thing.
//    Loud at startup beats subtle at 3am.
//
// 2. `@mention` matching is substring-based (that is what people actually type), so a
//    display name that is a prefix of another one will silently wake the wrong agent.
//    We refuse to start rather than ship that ambiguity.

const fs = require('fs');
const { validateExtraArgs } = require('../kit/launch-options.mjs');
const path = require('path');
const { readHomeBridge } = require('./lib/home-bridge-config');
const { loadHomeHeartbeat } = require('./lib/home-heartbeat-config');
const validateWakeItems = require('../kit/core/wake/validate');
const { autoWashSettings, validateAutoWashShape } = require('./lib/auto-wash');
const { capabilitiesFor, isRunner, runnerKey } = require('./lib/runner-capabilities');
const { validateWindowRow, defaultCompactKind } = require('./lib/window-validation');
const { normalizeVerifyRepos, normalizeDeployTrees } = require('./lib/commit-verify');
const {
  DEFAULT_BATCH_GROUP, DEFAULT_INLINE_LIMIT,
  DEFAULT_FORCE_ON_EXPIRY, DEFAULT_FORCED_GRACE_MS,
  DEFAULT_WAKE_MAX_CONTENT, DEFAULT_WAKE_SETTLE_MS,
} = require('./lib/sidecar-core');
const {
  DEFAULT_DRAFT_QUIET_MS, DEFAULT_FORCED_DRAFT_HOLD_MS,
} = require('./lib/input-draft');
const { homeIdentityValid, normalizeHomeIdentity, mouseNameOf } = require('./lib/identity');
const expandTilde = require('./lib/expand-tilde');
const { DEFAULT_DB_PATH, DEFAULT_TOKEN_FILE } = require('./lib/default-paths');
const defaultClaudeHome = require('../kit/import/claudeHome');
const { validateWorkspaces, windowMemory, isCompanionWorkspace } = require('./lib/workspace-validation');

function resolveAgentsFile({ agentsFile, root } = {}) {
  const base = root || process.cwd();
  return agentsFile || process.env.MOUSECREW_AGENTS || path.join(base, 'agents.json');
}

function readJson(file) {
  const raw = fs.readFileSync(file, 'utf8');
  // Strip "// key" documentation entries so the example files can carry prose.
  const parsed = JSON.parse(raw);
  return stripComments(parsed);
}

function loadHomeBridge(dataDir) {
  return readHomeBridge(path.join(dataDir, 'home-bridge.json'),
    tokenFile => path.resolve(dataDir, expandTilde(tokenFile)));
}

function stripComments(value) {
  if (Array.isArray(value)) return value.map(stripComments);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.startsWith('//')) continue;
      out[k] = stripComments(v);
    }
    return out;
  }
  return value;
}

const DEFAULTS = {
  host: '127.0.0.1',
  port: 8787,
  dbPath: DEFAULT_DB_PATH,
  archivePath: './data/group-archive.jsonl',
  tokenFile: DEFAULT_TOKEN_FILE,
  phonesFile: null,
  mobileDir: path.resolve(__dirname, '..', 'desktop/renderer/dist-mobile'),
  telegramFile: null,
  projectsDir: '~/mousecrew/projects',
  projectDiscoveryFile: null,
  projects: [],
  verifyRepos: {},
  deployTrees: {},
  nudge: {
    enabled: true,
    scanMs: 300000,
    claimIdleMs: 600000,
    progressIdleMs: 2400000,
    baseIntervalMs: 1800000,
    backoffCapMs: 14400000,
    backoffAfter: 3,
  },
  delivery: {
    stalePendingMs: 600000,
    maxPending: 200,
    batchGroup: DEFAULT_BATCH_GROUP,
    inlineLimit: DEFAULT_INLINE_LIMIT,
    forceOnExpiry: DEFAULT_FORCE_ON_EXPIRY,
    forcedGraceMs: DEFAULT_FORCED_GRACE_MS,
    draftQuietMs: DEFAULT_DRAFT_QUIET_MS,
    forcedDraftHoldMs: DEFAULT_FORCED_DRAFT_HOLD_MS,
    wakeDir: null,
    wakeMaxContent: DEFAULT_WAKE_MAX_CONTENT,
    wakeSettleMs: DEFAULT_WAKE_SETTLE_MS,
    rotationPollMs: 300000,
  },
  contextWatch: {
    enabled: true,
    thresholdTurns: 10,
    thresholdTokens: null,
    handoffDir: './data/handoff',
  },
  notify: { type: 'none', url: '' },
  remoteBridge: { enabled: true, reconnectWaitMs: 60000 },
};

const VALID_TRANSPORTS = new Set(['local', 'remote', 'terminal']);
const VALID_ROTATION_KINDS = new Set(['tokens', 'marker']);
const LOCKED_MOUSE_FIELDS = [
  'displayName', 'transport', 'runner', 'permissions', 'localMcp', 'kimiCu',
  'compactKind', 'autoCompact', 'autoWash', 'lifetick', 'wakeMessage', 'wakeItems', 'idleShutdown',
  'exec', 'pi', 'acp', 'model', 'effort', 'extraArgs', 'systemPromptFile', 'cliCommand',
  'claudeHome', 'workDir', 'repos', 'idleTimeoutMs',
  'turnIdleMs', 'turnHardMs', 'contextLimit', 'contextWatch', 'terminal',
];

function validateRotation(rotation, where) {
  if (rotation === undefined) return [];
  const rules = Array.isArray(rotation) ? rotation : [rotation];
  if (!rules.length) return [`${where}: terminal.rotation must contain at least one rule`];
  const errors = [];
  for (const [index, rule] of rules.entries()) {
    const at = `${where}: terminal.rotation${rules.length > 1 ? `[${index}]` : ''}`;
    if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    if (!VALID_ROTATION_KINDS.has(rule.kind)) {
      errors.push(`${at}.kind must be "tokens" or "marker"`);
    }
    if (!Number.isInteger(rule.limit) || rule.limit < 1) {
      errors.push(`${at}.limit must be a positive integer`);
    }
    if (rule.kind === 'marker' && (typeof rule.marker !== 'string' || !rule.marker)) {
      errors.push(`${at}.marker must be a non-empty string`);
    }
  }
  return errors;
}

function validateProjects(projects) {
  if (!Array.isArray(projects)) {
    return { projects: [], errors: ['projects: expected an array'] };
  }

  const errors = [];
  const ids = new Set();
  const prefixes = new Map();
  for (const [index, project] of projects.entries()) {
    if (!project || typeof project !== 'object' || Array.isArray(project)) {
      errors.push(`projects[${index}]: expected an object`);
      continue;
    }
    const where = `project "${project.id || `(index ${index})`}"`;
    if (typeof project.id !== 'string' || !project.id.trim()) {
      errors.push(`${where}: id must be a non-empty string`);
    } else if (ids.has(project.id)) {
      errors.push(`${where}: duplicate id`);
    } else {
      ids.add(project.id);
    }
    if (typeof project.name !== 'string' || !project.name.trim()) {
      errors.push(`${where}: name must be a non-empty string`);
    }
    if (typeof project.prefix !== 'string' || !/^[A-Z]{2,5}$/.test(project.prefix)) {
      errors.push(`${where}: prefix "${project.prefix}" must be 2-5 uppercase letters`);
    } else if (prefixes.has(project.prefix)) {
      errors.push(`${where}: prefix "${project.prefix}" is also used by "${prefixes.get(project.prefix)}"`);
    } else {
      prefixes.set(project.prefix, project.id);
    }
  }
  return { projects, errors };
}

/**
 * Validate the roster. Returns { agents, errors } — the caller decides whether to die.
 * Kept pure (no fs, no process.exit) so the rules are testable.
 */
function validateAgents(agents, workspaces = []) {
  const errors = [];
  if (!Array.isArray(agents)) return { agents: [], errors: ['agents: expected an array'] };
  if (agents.length === 0 && (!Array.isArray(workspaces) || workspaces.length === 0)) {
    return { agents, errors: ['agents: expected a non-empty array'] };
  }

  if (!Array.isArray(workspaces)) {
    return { agents, errors: ['workspaces: expected an array'] };
  }

  const workspaceValidation = validateWorkspaces(workspaces);
  const workspaceById = workspaceValidation.byId;
  const workspaceHomeNames = workspaceValidation.homeNames;
  const workspaceWorkDirs = workspaceValidation.workDirs;
  errors.push(...workspaceValidation.errors);

  const membersByWorkspace = new Map();
  for (const agent of agents) {
    if (!agent || !agent.workspace) continue;
    const members = membersByWorkspace.get(agent.workspace) || [];
    members.push(agent);
    membersByWorkspace.set(agent.workspace, members);
  }
  const validationAgents = [];
  for (const agent of agents) {
    const locked = workspaceById.get(agent && agent.workspace)?.mouse;
    if (!locked || typeof locked !== 'object' || Array.isArray(locked)) {
      validationAgents.push(agent);
      continue;
    }
    if (agent.homeIdentity != null) errors.push(`agent "${agent.id}": homeIdentity is not supported in a locked workspace`);
    const duplicated = LOCKED_MOUSE_FIELDS.filter((key) => Object.hasOwn(agent, key));
    if (duplicated.length) {
      errors.push(
        `agent "${agent.id || '(no id)'}": locked workspace "${agent.workspace}" already owns `
        + `${duplicated.join(', ')}; remove them from this window entry`,
      );
    }
    validationAgents.push({
      ...locked,
      id: agent.id,
      aliases: agent.aliases || [],
      workspace: agent.workspace,
    });
  }
  for (const workspace of workspaces) {
    if (!workspace?.mouse || typeof workspace.mouse !== 'object' || Array.isArray(workspace.mouse)) continue;
    const members = membersByWorkspace.get(workspace.id) || [];
    if (members.length > 1) {
      errors.push(`workspace "${workspace.id}": locked workspaces can contain at most one window`);
    }
    if (members.length === 0) {
      validationAgents.push({
        ...workspace.mouse,
        id: `locked-workspace:${workspace.id}`,
        aliases: [],
        workspace: workspace.id,
      });
    }
  }

  const ids = new Set();
  const triggers = new Map();   // lowercased trigger -> agent ids
  const localWorkDirs = new Map();
  const homeNames = new Map([...workspaceHomeNames].map(([name, workspace]) => [
    name, { id: `workspace:${workspace}`, workspace, kind: 'workspace' },
  ]));

  for (const a of validationAgents) {
    const where = `agent "${a.id || '(no id)'}"`;
    if (!a.id) { errors.push('an agent has no id'); continue; }
    if (ids.has(a.id)) errors.push(`${where}: duplicate id`);
    ids.add(a.id);

    const workspace = a.workspace == null ? null : workspaceById.get(a.workspace);
    if (a.workspace != null && !workspace) {
      errors.push(`${where}: unknown workspace "${a.workspace}"`);
    }

    const transport = a.transport || 'local';
    if (a.side != null) {
      const side = a.side;
      const same = agents.filter((other) => other !== a && other.side
        && other.workspace === a.workspace && other.side.branch === side?.branch);
      if (!side || typeof side !== 'object' || Array.isArray(side)
          || (side.parent !== undefined && (typeof side.parent !== 'string' || !side.parent.trim()))
          || typeof side.branch !== 'string' || !side.branch.trim()
          || typeof side.parentThread !== 'string' || !side.parentThread.trim()
          || (side.collected !== undefined && typeof side.collected !== 'boolean')) {
        errors.push(`${where}: side must be { branch, parentThread } with optional parent and collected flag`);
      } else if (side.parent && !ids.has(side.parent)) {
        errors.push(`${where}: side.parent "${side.parent}" is not another window in the roster`);
      } else if (same.length) {
        errors.push(`${where}: only one side window may hold branch "${side.branch}" in workspace "${a.workspace}"`);
      }
      if (workspace?.mouse) errors.push(`${where}: side windows are not supported in a locked workspace`);
    }
    if (a.homeIdentity != null) {
      const home = a.homeIdentity;
      if (transport !== 'local' || !homeIdentityValid(home)) {
        errors.push(`${where}: homeIdentity must have an English id and an array of aliases on a local window`);
      } else {
        for (const name of [home.id, ...home.aliases]) {
          const claimed = homeNames.get(name);
          if (claimed && !((claimed.kind === 'workspace' && claimed.workspace === a.workspace)
              || (claimed.kind === 'window' && claimed.id === a.id))) {
            errors.push(`${where}: homeIdentity name is already claimed by another window`);
          } else homeNames.set(name, { id: a.id, workspace: a.workspace, kind: 'window' });
        }
      }
    }
    if (!VALID_TRANSPORTS.has(transport)) {
      errors.push(`${where}: transport "${transport}" must be one of ${[...VALID_TRANSPORTS].join(' | ')}`);
    }
    if (transport === 'local') {
      // autoWash 那条留在本文件：它问的是窗口块的 ./lib/auto-wash，挪进底座就是一条新的往上引
      // （欠账表只许变短）。代价是一行窗口好几处错时，它排在这些检查的最前面。
      if (a.autoWash !== undefined) {
        const error = validateAutoWashShape(a.autoWash);
        if (error) errors.push(`${where}: ${error}`);
      }
      errors.push(...validateWindowRow(a, where));
      const workDir = a.workDir || (workspace && workspace.workDir);
      if (!workDir) errors.push(`${where}: local agents need a workDir`);
      if (workDir) {
        const resolved = path.resolve(expandTilde(workDir));
        if (workspaceWorkDirs.has(resolved) && workspaceWorkDirs.get(resolved) !== a.workspace) {
          errors.push(`${where}: workDir resolves to the same path as workspace "${workspaceWorkDirs.get(resolved)}" (${resolved})`);
        } else if (localWorkDirs.has(resolved)) {
          const previous = localWorkDirs.get(resolved);
          if (!a.workspace || previous.workspace !== a.workspace) {
            errors.push(`${where}: workDir resolves to the same path as agent "${previous.id}" (${resolved})`);
          }
        } else {
          localWorkDirs.set(resolved, { id: a.id, workspace: a.workspace || null });
        }
      }
    }
    if (transport === 'terminal' && !(a.terminal && a.terminal.adapter)) {
      errors.push(`${where}: terminal agents need terminal.adapter (e.g. "tmux")`);
    }
    if (transport === 'terminal' && a.terminal && a.terminal.inputBox !== undefined
        && a.terminal.inputBox !== 'claude-code') {
      errors.push(`${where}: terminal.inputBox must be "claude-code" when configured`);
    }
    if (transport === 'terminal' && a.terminal && a.terminal.busyPattern !== undefined
        && (typeof a.terminal.busyPattern !== 'string' || !a.terminal.busyPattern.trim())) {
      errors.push(`${where}: terminal.busyPattern must be a non-empty string when configured`);
    }
    if (transport === 'terminal' && a.terminal) {
      errors.push(...validateRotation(a.terminal.rotation, where));
    }
    if (a.repos !== undefined && !Array.isArray(a.repos)) {
      errors.push(`${where}: repos must be an array`);
    }

    // Every name a human might type after "@".
    const names = [a.displayName || a.id, ...(a.aliases || [])];
    for (const n of names) {
      const key = String(n).toLowerCase();
      const owners = triggers.get(key) || [];
      for (const owner of owners) {
        if (owner.id !== a.id && (!a.workspace || owner.workspace !== a.workspace)) {
          errors.push(`mention "@${n}" is claimed by both "${owner.id}" and "${a.id}"`);
        }
      }
      owners.push({ id: a.id, workspace: a.workspace || null });
      triggers.set(key, owners);
    }
  }

  const occupiedWorkspaces = new Set(agents.map((agent) => agent.workspace).filter(Boolean));
  for (const workspace of workspaces) {
    if (!workspace || occupiedWorkspaces.has(workspace.id)
        || typeof workspace.displayName !== 'string' || !workspace.displayName.trim()) continue;
    const key = workspace.displayName.toLowerCase();
    const owners = triggers.get(key) || [];
    for (const owner of owners) {
      errors.push(`mention "@${workspace.displayName}" is claimed by both "${owner.id}" and workspace "${workspace.id}"`);
    }
    owners.push({ id: `workspace:${workspace.id}`, workspace: workspace.id });
    triggers.set(key, owners);
  }

  return { agents, errors };
}

function normalizeAgent(a, workspaces = [], {
  browserMcp = null, imageMcp = null, replyAttachmentMcp = null, crewMcp = null, todoMcp = null,
} = {}) {
  if (!Array.isArray(workspaces)) workspaces = [];
  const workspace = workspaces.find((item) => item.id === a.workspace) || null;
  if (workspace?.mouse) {
    a = {
      ...workspace.mouse,
      id: a.id,
      aliases: a.aliases || [],
      workspace: a.workspace,
    };
  }
  const workspaceIdentity = normalizeHomeIdentity(workspace?.homeIdentity);
  const windowIdentity = normalizeHomeIdentity(a.homeIdentity);
  const workDir = a.workDir || (workspace && workspace.workDir);
  const expandedWorkDir = workDir ? expandTilde(workDir) : null;
  const pi = a.pi ? {
    ...a.pi,
    command: a.pi.command || ['pi'],
    sessionDir: a.pi.sessionDir
      ? path.resolve(expandedWorkDir, a.pi.sessionDir)
      : path.join(expandedWorkDir, '.mousecrew', 'sessions', a.id),
  } : null;
  return {
    id: a.id,
    displayName: a.displayName || a.id,
    aliases: a.aliases || [],
    ...(windowIdentity ? { homeIdentity: windowIdentity } : {}),
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    mouseName: mouseNameOf(workspace) || a.displayName || a.id,
    workspace: a.workspace || null,
    ...(workspace?.env && Object.keys(workspace.env).length ? { env: workspace.env } : {}),
    memory: windowMemory(workspace?.memory, workspace?.workDir),
    transport: a.transport || 'local',
    runner: runnerKey(a.runner),
    permissions: a.permissions || 'ask',
    localMcp: a.localMcp !== false,
    kimiCu: a.kimiCu !== false,
    compactKind: a.compactKind || defaultCompactKind({
      companionWorkspace: isCompanionWorkspace(workspace), side: a.side != null,
    }),
    autoCompact: a.autoCompact === true,
    autoWash: autoWashSettings({ ...a, runner: runnerKey(a.runner) }).autoWash,
    lifetick: a.lifetick === true,
    wakeMessage: a.wakeMessage === undefined ? null : a.wakeMessage,
    idleShutdown: a.idleShutdown !== false,
    ...(isRunner(a.runner) && capabilitiesFor(a.runner).wakeItems
      ? { wakeItems: a.wakeItems === undefined ? [] : a.wakeItems }
      : {}),
    exec: a.exec || null,
    pi,
    acp: a.acp || null,
    model: a.model || null,
    effort: a.effort || null,
    extraArgs: validateExtraArgs(a.extraArgs),
    systemPromptFile: a.systemPromptFile ? expandTilde(a.systemPromptFile) : null,
    cliCommand: a.cliCommand || null,
    claudeHome: defaultClaudeHome({ configured: a.claudeHome }),
    claudeHomeExplicit: a.claudeHome !== undefined,
    workDir: expandedWorkDir,
    workspaceDir: workspace?.workDir ? path.resolve(expandTilde(workspace.workDir)) : null,
    repos: a.repos || [],
    ...(a.side != null ? { side: a.side } : {}),
    idleTimeoutMs: Number.isFinite(a.idleTimeoutMs) && a.idleTimeoutMs > 0 ? a.idleTimeoutMs : 60 * 60 * 1000,
    turnIdleMs: a.turnIdleMs || 10 * 60 * 1000,
    turnHardMs: a.turnHardMs || 30 * 60 * 1000,
    contextLimit: a.contextLimit || 200_000,
    contextWatch: a.contextWatch !== false,
    terminal: a.terminal || null,
    browserMcp,
    imageMcp,
    replyAttachmentMcp,
    crewMcp,
    todoMcp,
  };
}

function load({ configFile, agentsFile, root, workspaceRoot, appContext = false } = {}) {
  const base = root || process.cwd();
  const cfgPath = configFile || process.env.MOUSECREW_CONFIG || path.join(base, 'config.json');
  const agtPath = resolveAgentsFile({ agentsFile, root: base });
  const fileCfg = fs.existsSync(cfgPath) ? readJson(cfgPath) : {};
  const cfg = { ...DEFAULTS, ...fileCfg };
  for (const key of ['nudge', 'delivery', 'contextWatch', 'notify', 'remoteBridge']) {
    cfg[key] = { ...DEFAULTS[key], ...(fileCfg[key] || {}) };
  }
  cfg.dbPath = path.resolve(base, expandTilde(cfg.dbPath));
  if (cfg.projectDiscoveryFile !== null
      && (typeof cfg.projectDiscoveryFile !== 'string' || !cfg.projectDiscoveryFile.trim())) {
    throw new Error('projectDiscoveryFile must be null or a non-empty path');
  }
  cfg.projectDiscoveryFile = cfg.projectDiscoveryFile === null
    ? path.join(path.dirname(cfg.dbPath), 'project-discovery.json')
    : path.resolve(base, expandTilde(cfg.projectDiscoveryFile));
  cfg.workspaceRoot = workspaceRoot ? path.resolve(base, expandTilde(workspaceRoot)) : null;
  cfg.claudeAccountsDir = path.join(path.dirname(path.resolve(cfgPath)), 'claude-accounts');
  cfg.homeBridge = loadHomeBridge(path.dirname(cfg.dbPath));
  cfg.homeHeartbeat = loadHomeHeartbeat(path.dirname(cfg.dbPath));
  cfg.archivePath = path.resolve(base, expandTilde(cfg.archivePath));
  cfg.tokenFile = expandTilde(cfg.tokenFile);
  if (cfg.phonesFile !== null
      && (typeof cfg.phonesFile !== 'string' || !cfg.phonesFile.trim())) {
    throw new Error('phonesFile must be null or a non-empty path');
  }
  const tokenPath = path.resolve(base, cfg.tokenFile);
  cfg.phonesFile = cfg.phonesFile === null
    ? path.join(path.dirname(tokenPath), 'phones.json')
    : path.resolve(base, expandTilde(cfg.phonesFile));
  if (typeof cfg.mobileDir !== 'string' || !cfg.mobileDir.trim()) {
    throw new Error('mobileDir must be a non-empty path');
  }
  cfg.mobileDir = path.resolve(base, expandTilde(cfg.mobileDir));
  if (cfg.telegramFile !== null
      && (typeof cfg.telegramFile !== 'string' || !cfg.telegramFile.trim())) {
    throw new Error('telegramFile must be a non-empty path when configured');
  }
  if (cfg.telegramFile !== null) {
    cfg.telegramFile = path.resolve(base, expandTilde(cfg.telegramFile));
  }
  if (typeof cfg.projectsDir !== 'string' || !cfg.projectsDir.trim()) {
    throw new Error('projectsDir must be a non-empty path');
  }
  cfg.projectsDir = path.resolve(base, expandTilde(cfg.projectsDir));
  cfg.contextWatch.handoffDir = path.resolve(base, expandTilde(cfg.contextWatch.handoffDir));
  if (cfg.contextWatch.thresholdTokens !== null
      && (!Number.isInteger(cfg.contextWatch.thresholdTokens) || cfg.contextWatch.thresholdTokens < 1)) {
    throw new Error('contextWatch.thresholdTokens must be a positive integer when configured');
  }
  cfg.verifyRepos = normalizeVerifyRepos(cfg.verifyRepos, base);
  cfg.deployTrees = normalizeDeployTrees(cfg.deployTrees, base);
  if (typeof cfg.delivery.batchGroup !== 'boolean') {
    throw new Error('delivery.batchGroup must be a boolean');
  }
  if (!Number.isInteger(cfg.delivery.inlineLimit) || cfg.delivery.inlineLimit < 1) {
    throw new Error('delivery.inlineLimit must be a positive integer');
  }
  if (typeof cfg.delivery.forceOnExpiry !== 'boolean') {
    throw new Error('delivery.forceOnExpiry must be a boolean');
  }
  if (!Number.isInteger(cfg.delivery.forcedGraceMs) || cfg.delivery.forcedGraceMs < 1) {
    throw new Error('delivery.forcedGraceMs must be a positive integer');
  }
  if (!Number.isInteger(cfg.delivery.draftQuietMs) || cfg.delivery.draftQuietMs < 1) {
    throw new Error('delivery.draftQuietMs must be a positive integer');
  }
  if (!Number.isInteger(cfg.delivery.forcedDraftHoldMs) || cfg.delivery.forcedDraftHoldMs < 0) {
    throw new Error('delivery.forcedDraftHoldMs must be a non-negative integer');
  }
  if (cfg.delivery.wakeDir !== null
      && (typeof cfg.delivery.wakeDir !== 'string' || !cfg.delivery.wakeDir.trim())) {
    throw new Error('delivery.wakeDir must be a non-empty path when configured');
  }
  if (!Number.isInteger(cfg.delivery.wakeMaxContent) || cfg.delivery.wakeMaxContent < 1) {
    throw new Error('delivery.wakeMaxContent must be a positive integer');
  }
  if (!Number.isInteger(cfg.delivery.wakeSettleMs) || cfg.delivery.wakeSettleMs < 0) {
    throw new Error('delivery.wakeSettleMs must be a non-negative integer');
  }
  if (!Number.isInteger(cfg.delivery.rotationPollMs) || cfg.delivery.rotationPollMs < 1) {
    throw new Error('delivery.rotationPollMs must be a positive integer');
  }
  if (cfg.delivery.wakeDir !== null) {
    cfg.delivery.wakeDir = path.resolve(base, expandTilde(cfg.delivery.wakeDir));
  }
  const projectConfig = validateProjects(cfg.projects);
  if (projectConfig.errors.length) {
    throw new Error('project config is invalid:\n  - ' + projectConfig.errors.join('\n  - '));
  }
  cfg.projects = projectConfig.projects;

  if (!fs.existsSync(agtPath)) {
    throw new Error(`agents file not found: ${agtPath} (copy agents.example.json to agents.json)`);
  }
  const rosterFile = readJson(agtPath);
  const roster = rosterFile.agents;
  const workspaces = rosterFile.workspaces || [];
  const { errors } = validateAgents(roster, workspaces);
  if (errors.length) {
    throw new Error('agent roster is invalid:\n  - ' + errors.join('\n  - '));
  }

  const normalizedWorkspaces = workspaces.map((workspace) => ({
    ...workspace,
    workDir: expandTilde(workspace.workDir),
  }));
  cfg.workspaces = normalizedWorkspaces;
  cfg.browserMcp = appContext ? {
    url: `http://${cfg.host}:${cfg.port}/mcp/browser`,
    tokenFile: cfg.tokenFile,
  } : null;
  cfg.imageMcp = appContext ? {
    url: `http://${cfg.host}:${cfg.port}/mcp/image`,
    tokenFile: cfg.tokenFile,
  } : null;
  cfg.replyAttachmentMcp = {
    url: `http://${cfg.host}:${cfg.port}/mcp/reply-attachment`,
    tokenFile: cfg.tokenFile,
  };
  cfg.crewMcp = {
    url: `http://${cfg.host}:${cfg.port}/mcp/crew`,
    tokenFile: cfg.tokenFile,
  };
  cfg.todoMcp = {
    url: `http://${cfg.host}:${cfg.port}/mcp/todo`,
    tokenFile: cfg.tokenFile,
  };
  const agents = roster.map((agent) => normalizeAgent(agent, normalizedWorkspaces, {
    browserMcp: cfg.browserMcp,
    imageMcp: cfg.imageMcp,
    replyAttachmentMcp: cfg.replyAttachmentMcp,
    crewMcp: cfg.crewMcp,
    todoMcp: cfg.todoMcp,
  }));
  const inputBoxEnabled = agents.some((agent) => (
    agent.transport === 'terminal' && agent.terminal && agent.terminal.inputBox
  ));
  if (inputBoxEnabled && cfg.delivery.forcedDraftHoldMs >= cfg.delivery.forcedGraceMs) {
    throw new Error('delivery.forcedDraftHoldMs must be shorter than delivery.forcedGraceMs when terminal.inputBox is enabled');
  }

  return { config: cfg, agents, roster, workspaces, agentsFile: path.resolve(agtPath) };
}

module.exports = {
  load, validateAgents, validateProjects, validateWakeItems,
  normalizeAgent, expandTilde, defaultClaudeHome, resolveAgentsFile, stripComments, DEFAULTS, loadHomeHeartbeat,
};
