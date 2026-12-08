const fs = require('node:fs');
const path = require('node:path');
const KimiCu = require('./KimiCu');
const crewSearchKeywords = require('./crew-search-keywords.json');
const { memorySwitches } = require('./workspace-validation');
const memorySearchKeywords = require('./memory-search-keywords.json');

const BROWSER_SERVER = 'mousecrew_browser';
const IMAGE_SERVER = 'mousecrew_image';
const REPLY_ATTACHMENT_SERVER = 'mousecrew_reply_attachment';
const CREW_SERVER = 'mousecrew_crew';
const TODO_SERVER = 'mousecrew_todo';
const MEMORY_SERVER = 'mousecrew_memory';
const SAFE_BROWSER_TOOLS = ['snapshot', 'screenshot', 'state'];
const CREW_TOOL_NAMES = Object.freeze([
  'order_list', 'order_show', 'order_create', 'order_dispatch', 'order_accept',
  'order_advance', 'order_delivery', 'order_audit_pass', 'order_merged', 'order_audit_fail', 'order_unfreeze',
  'order_pause', 'order_resume', 'order_restart_done', 'order_cancel', 'order_comment',
  'thread_list', 'thread_show', 'thread_new', 'thread_set', 'thread_plan',
  'map_show', 'map_add', 'map_edit', 'map_delete',
  'thread_uncheck', 'thread_log', 'thread_promote', 'thread_demote',
  'thread_start', 'thread_tick', 'thread_done', 'thread_finish', 'thread_archive',
  'thread_watch', 'thread_unwatch', 'thread_ask', 'thread_close',
  'meeting_request', 'meeting_end', 'status',
  'brain_list', 'workspace_brain_set', 'side_window_open', 'main_window_open', 'main_window_message', 'report_done',
  'project_list', 'project_create', 'project_add_repo',
  'roster_list', 'group_reply_to', 'delivery_flow_set', 'delivery_flow_show',
]);
const TODO_TOOL_NAMES = Object.freeze(['todo_list']);
const MEMORY_TOOL_NAMES = Object.freeze(['memory_add', 'memory_search']);
const REPLY_ATTACHMENT_TOOL_NAMES = Object.freeze(['attach_reply_file']);

function canUseMemoryTools(cfg) {
  return ['companion', 'work-companion'].includes(cfg.compactKind);
}

// 挂哪些记忆工具只在这一处算：窗口种类、工作区那两个开关、是不是预写分叉。
// 预写分叉只可能有 memory_search（换窗分叉不写条目）。
function memoryToolNames(cfg, { handoffPrewrite = false } = {}) {
  if (!canUseMemoryTools(cfg)) return [];
  const { library, recall } = memorySwitches(cfg.memory);
  return [
    ...(library && !handoffPrewrite ? ['memory_add'] : []),
    ...(recall ? ['memory_search'] : []),
  ];
}

function removeLegacyGeneratedFiles(cfg) {
  const directory = path.join(cfg.workDir, '.mousecrew', 'mcp');
  let names;
  try {
    names = fs.readdirSync(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const bases = [`${cfg.id}-claude.json`, `${cfg.id}-pi.json`];
  for (const name of names) {
    const generated = bases.some((base) => (
      name === base || (name.startsWith(`${base}.`) && /^\d+\.tmp$/.test(name.slice(base.length + 1)))
    ));
    if (generated) fs.unlinkSync(path.join(directory, name));
  }
}

class McpConfig {
  constructor(cfg, deps = {}) {
    this.cfg = cfg;
    this.kimiCu = deps.kimiCu || new KimiCu();
    this.processAccess = deps.processAccess || null;
  }

  claude(additionalSettings = {}, handoffPrewrite = false) {
    const local = this._localServers();
    const selection = this._selection(local);
    const args = [];
    const injected = {};
    if (selection.injectKimi) {
      injected['kimi-cu'] = this._kimiDefinition(false);
    }
    if (this.cfg.browserMcp) {
      injected[BROWSER_SERVER] = this._httpDefinition(this.cfg.browserMcp, false);
    }
    if (this.cfg.imageMcp) {
      injected[IMAGE_SERVER] = this._httpDefinition(this.cfg.imageMcp, false);
    }
    if (this.cfg.replyAttachmentMcp) {
      injected[REPLY_ATTACHMENT_SERVER] = this._httpDefinition(this.cfg.replyAttachmentMcp, false);
    }
    if (this.cfg.crewMcp) {
      injected[CREW_SERVER] = this._httpDefinition(this.cfg.crewMcp, false);
    }
    if (this.cfg.todoMcp) {
      injected[TODO_SERVER] = this._httpDefinition(this.cfg.todoMcp, false);
    }
    const memoryMcp = this._memoryContext(handoffPrewrite);
    if (memoryMcp) injected[MEMORY_SERVER] = this._httpDefinition(memoryMcp, false);
    if (Object.keys(injected).length) {
      args.push('--mcp-config', this._write('claude', {
        mcpServers: injected,
      }));
    }
    const denied = [...local.keys()].filter((name) => (
      !selection.enabled.has(name)
      && !(this.cfg.browserMcp && name === BROWSER_SERVER)
      && !(this.cfg.imageMcp && name === IMAGE_SERVER)
      && !(this.cfg.replyAttachmentMcp && name === REPLY_ATTACHMENT_SERVER)
      && !(this.cfg.crewMcp && name === CREW_SERVER)
      && !(this.cfg.todoMcp && name === TODO_SERVER)
      && !(memoryMcp && name === MEMORY_SERVER)
    ));
    const settings = { ...additionalSettings };
    if (denied.length) {
      settings.deniedMcpServers = denied.map((serverName) => ({ serverName }));
      settings.disabledMcpjsonServers = denied;
    }
    const allowed = [
      ...(this.cfg.browserMcp
        ? SAFE_BROWSER_TOOLS.map((tool) => `mcp__${BROWSER_SERVER}__${tool}`)
        : []),
      ...(this.cfg.replyAttachmentMcp
        ? REPLY_ATTACHMENT_TOOL_NAMES.map((tool) => `mcp__${REPLY_ATTACHMENT_SERVER}__${tool}`)
        : []),
      ...(this.cfg.crewMcp
        ? CREW_TOOL_NAMES.map((tool) => `mcp__${CREW_SERVER}__${tool}`)
        : []),
      ...(this.cfg.todoMcp
        ? TODO_TOOL_NAMES.map((tool) => `mcp__${TODO_SERVER}__${tool}`)
        : []),
      ...(memoryMcp
        ? memoryToolNames(this.cfg, { handoffPrewrite }).map((tool) => `mcp__${MEMORY_SERVER}__${tool}`)
        : []),
    ];
    if (allowed.length) {
      settings.permissions = {
        ...additionalSettings.permissions,
        allow: [...(additionalSettings.permissions?.allow || []), ...allowed],
      };
    }
    if (Object.keys(settings).length) args.push('--settings', JSON.stringify(settings));
    return { args };
  }

  pi(handoffPrewrite = false) {
    const local = this._localServers();
    const selection = this._selection(local);
    const mcpServers = {};
    for (const name of selection.enabled) {
      const definition = local.get(name);
      if (definition) mcpServers[name] = this._piDefinition(definition, selection.kimiNames.has(name));
    }
    if (selection.injectKimi) mcpServers['kimi-cu'] = this._kimiDefinition(true);
    const appServerNames = [];
    for (const [name, context, searchKeywords] of [
      [BROWSER_SERVER, this.cfg.browserMcp], [IMAGE_SERVER, this.cfg.imageMcp],
      [REPLY_ATTACHMENT_SERVER, this.cfg.replyAttachmentMcp], [CREW_SERVER, this.cfg.crewMcp, crewSearchKeywords],
      [TODO_SERVER, this.cfg.todoMcp],
      [MEMORY_SERVER, this._memoryContext(handoffPrewrite), memorySearchKeywords],
    ]) {
      if (!context) continue;
      appServerNames.push(name);
      mcpServers[name] = {
        ...this._httpDefinition(context, handoffPrewrite),
        ...(!handoffPrewrite ? { directTools: false, lifecycle: 'eager' } : {}),
        ...(!handoffPrewrite && searchKeywords ? { searchKeywords } : {}),
      };
    }
    return {
      path: this._write('pi', {
        settings: { approveTools: false, toolPrefix: 'server', scriptMode: false },
        mcpServers,
      }),
      serverNames: Object.keys(mcpServers),
      appServerNames,
    };
  }

  acp(handoffPrewrite = false) {
    return [
      [BROWSER_SERVER, this.cfg.browserMcp], [IMAGE_SERVER, this.cfg.imageMcp],
      [REPLY_ATTACHMENT_SERVER, this.cfg.replyAttachmentMcp],
      [CREW_SERVER, this.cfg.crewMcp], [TODO_SERVER, this.cfg.todoMcp],
      [MEMORY_SERVER, this._memoryContext(handoffPrewrite)],
    ].filter(([, context]) => context).map(([name, context]) => {
      const { type, url, headers } = this._httpDefinition(context, false);
      return { type, name, url, headers: Object.entries(headers).map(([key, value]) => ({ name: key, value })) };
    });
  }

  _memoryContext(handoffPrewrite = false) {
    if (!this.cfg.crewMcp || !memoryToolNames(this.cfg, { handoffPrewrite }).length) return null;
    return { url: new URL('/mcp/memory', this.cfg.crewMcp.url).href };
  }

  _selection(local) {
    const installed = this.kimiCu.status().installed;
    const atHome = this.kimiCu.inAccountHome();
    const kimiNames = new Set();
    if (installed || !atHome) {
      for (const [name, definition] of local) {
        if (name === 'kimi-cu' || this._sameExecutable(definition.command)) kimiNames.add(name);
      }
    }
    const localEnabled = this.cfg.localMcp !== false;
    const kimiEnabled = installed && this.cfg.kimiCu !== false && atHome;
    const enabled = new Set();
    for (const name of local.keys()) {
      if (kimiNames.has(name) ? kimiEnabled : localEnabled) enabled.add(name);
    }
    return { enabled, kimiNames, injectKimi: kimiEnabled && kimiNames.size === 0 };
  }

  _localServers() {
    const userConfig = this._read(this._claudeConfigFile());
    const projectConfig = this._read(path.join(this.cfg.workDir, '.mcp.json'));
    const localProject = this._projectEntry(userConfig);
    return new Map([
      ...Object.entries(userConfig.mcpServers || {}),
      ...Object.entries(projectConfig.mcpServers || {}),
      ...Object.entries(localProject.mcpServers || {}),
    ]);
  }

  _claudeConfigFile() {
    if (this.cfg.claudeHomeExplicit || process.env.CLAUDE_CONFIG_DIR) {
      return path.join(this.cfg.claudeHome, '.claude.json');
    }
    return path.join(path.dirname(this.cfg.claudeHome), '.claude.json');
  }

  _projectEntry(userConfig) {
    const projects = userConfig.projects;
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return {};
    const resolved = path.resolve(this.cfg.workDir);
    let canonical = resolved;
    try { canonical = fs.realpathSync(resolved); } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return projects[canonical] || projects[resolved] || {};
  }

  _read(file) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('root must be an object');
      }
      return value;
    } catch (error) {
      if (error.code === 'ENOENT') return {};
      throw new Error(`invalid MCP config ${file}: ${error.message}`);
    }
  }

  _sameExecutable(command) {
    return this.kimiCu.matches(command);
  }

  _piDefinition(definition, kimi) {
    const next = { ...definition, approveTools: false };
    if (kimi) next.directTools = true;
    return next;
  }

  _kimiDefinition(directTools) {
    return {
      command: this.kimiCu.executable,
      args: ['mcp'],
      ...(directTools ? { directTools: true, approveTools: false } : {}),
    };
  }

  _httpDefinition(context, directTools) {
    if (!this.processAccess || !this.processAccess.token) {
      throw new Error('process-scoped MCP token is required');
    }
    const token = this.processAccess.token;
    return {
      type: 'http',
      url: context.url,
      headers: {
        Authorization: `Bearer ${token}`,
        'X-Mousecrew-Agent': this.cfg.id,
      },
      ...(directTools ? { directTools: true, approveTools: false } : {}),
    };
  }

  _write(kind, value) {
    const directory = this.processAccess
      ? this.processAccess.configDirectory
      : path.join(this.cfg.workDir, '.mousecrew', 'mcp');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const target = path.join(directory, `${this.cfg.id}-${kind}.json`);
    const temp = `${target}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
      fs.renameSync(temp, target);
      fs.chmodSync(target, 0o600);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* absent */ }
      throw error;
    }
    return target;
  }
}

module.exports = McpConfig;
module.exports.CREW_TOOL_NAMES = CREW_TOOL_NAMES;
module.exports.TODO_TOOL_NAMES = TODO_TOOL_NAMES;
module.exports.MEMORY_TOOL_NAMES = MEMORY_TOOL_NAMES;
module.exports.MEMORY_SERVER = MEMORY_SERVER;
module.exports.canUseMemoryTools = canUseMemoryTools;
module.exports.memoryToolNames = memoryToolNames;
module.exports.REPLY_ATTACHMENT_TOOL_NAMES = REPLY_ATTACHMENT_TOOL_NAMES;
module.exports.removeLegacyGeneratedFiles = removeLegacyGeneratedFiles;
