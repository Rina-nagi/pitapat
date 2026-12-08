const { createHmac, randomBytes } = require('node:crypto');
const insideWashDirs = require('../core/wash-dirs/insideWashDirs');
const mkdirPArg = require('../core/wash-dirs/mkdirPArg');
const allowedRecall = require('../core/wash-dirs/recallArg');
const scrubProxyArgs = require('../core/mcp-display/scrubProxyArgs');

function stringValue(value) {
  if (typeof value === 'string') return value;
  const json = JSON.stringify(value);
  return json === undefined ? String(value) : json;
}

function clipped(value, limit) {
  const characters = Array.from(stringValue(value));
  if (characters.length <= limit) return characters.join('');
  return `${characters.slice(0, limit).join('')}\u2026(truncated)`;
}

function oneLine(value) {
  return typeof value === 'string' ? value.replace(/\p{Cc}/gu, ' ').replace(/\s+/g, ' ').trim() : '';
}

function firstLine(input, keys) {
  for (const key of keys) {
    const line = oneLine(input[key]);
    if (line) return line;
  }
  return '';
}

function callTitle(toolName, input) {
  return firstLine(record(input) ? input : {}, ['description', 'label']) || toolName;
}

function serverFromTool(tool, serverNames) {
  if (typeof tool !== 'string') return null;
  return [...serverNames]
    .sort((left, right) => right.length - left.length)
    .find((name) => tool.startsWith(`${name}_`)) || null;
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function names(value) {
  return Array.isArray(value) && value.every(name => typeof name === 'string' && name.length > 0);
}

function keysWithin(input, keys) {
  return Object.keys(input).every(key => keys.includes(key));
}

function validArgs(value) {
  if (value === undefined || value === '' || record(value)) return true;
  if (typeof value !== 'string') return false;
  try { return record(JSON.parse(value)); } catch { return false; }
}

function discovery(input) {
  const server = input.server === undefined || typeof input.server === 'string';
  if (typeof input.describe === 'string' && input.describe && server) {
    return keysWithin(input, ['describe', 'server']);
  }
  if (typeof input.instructions === 'string' && input.instructions) {
    return keysWithin(input, ['instructions']);
  }
  if (typeof input.search === 'string' && server) {
    return keysWithin(input, ['search', 'server', 'regex', 'includeSchemas', 'limit', 'offset', 'searchMode'])
      && (input.regex === undefined || input.regex === false)
      && (input.includeSchemas === undefined || typeof input.includeSchemas === 'boolean')
      && (input.limit === undefined || Number.isInteger(input.limit))
      && (input.offset === undefined || Number.isInteger(input.offset))
      && (input.searchMode === undefined || input.searchMode === 'lexical');
  }
  return typeof input.server === 'string' && !!input.server && keysWithin(input, ['server']);
}

function unscopedAppServer(tool, policy, activeServers) {
  const known = [...new Set([...policy.mcpServers, ...activeServers])];
  const plain = name => name.replace(/-/g, '_');
  const prefixed = known.filter(name => [name, plain(name)].some(form => tool.startsWith(`${form}_`)));
  const owners = prefixed.length > 0 ? prefixed
    : policy.appMcpServers.filter(name => safeMcpCall({ server: name, tool, proxy: true }, policy));
  if (owners.length !== 1) return null;
  const [server] = owners;
  const twins = known.filter(name => plain(name) === plain(server));
  return policy.appMcpServers.includes(server) && activeServers.includes(server) && twins.length === 1
    ? server : null;
}

function mcpCall(event, policy, activeServers) {
  const { input, toolName } = event;
  const proxy = toolName === 'mcp' || toolName.startsWith('mcp__');
  const fallback = { tool: toolName, server: null, ...(proxy ? { unresolved: true } : {}) };
  const { mcpServers, appMcpServers } = policy;
  if (!record(input) || !names(mcpServers) || !names(appMcpServers)
      || !appMcpServers.every(name => mcpServers.includes(name)) || !record(policy.safeMcpTools)) {
    return fallback;
  }
  if (!proxy) return { tool: toolName, server: serverFromTool(toolName, mcpServers) };
  if (!activeServers) return fallback;
  if (toolName === 'mcp' && discovery(input)) return { metadataOnly: true };
  const { tool } = input;
  if (typeof tool !== 'string' || !/^[A-Za-z0-9_-]+$/.test(tool) || !validArgs(input.args)) return fallback;
  let server;
  if (toolName === 'mcp') {
    if (!keysWithin(input, ['tool', 'server', 'args'])) return fallback;
    if (Object.hasOwn(input, 'server')) {
      if (!activeServers.includes(input.server)) return fallback;
      server = input.server;
    } else {
      server = unscopedAppServer(tool, policy, activeServers);
    }
  } else {
    if (!keysWithin(input, ['tool', 'args'])) return fallback;
    const matched = activeServers.filter(name => `mcp__${name.replace(/-/g, '_')}` === toolName);
    if (matched.length !== 1) return fallback;
    [server] = matched;
  }
  if (!server) return fallback;
  const prefix = `${server}_`;
  const rawTool = tool.startsWith(prefix) ? tool.slice(prefix.length) : tool;
  if (!rawTool) return fallback;
  if (toolName === 'mcp' && !Object.hasOwn(input, 'server')) input.server = server;
  return { tool: rawTool, server, proxy: true };
}

function safeMcpCall(call, policy) {
  if (!call.server || !policy.appMcpServers?.includes(call.server)) return false;
  const safe = Object.hasOwn(policy.safeMcpTools, call.server) && policy.safeMcpTools[call.server];
  if (!Array.isArray(safe)) return false;
  const prefix = `${call.server}_`;
  const tool = !call.proxy && call.tool.startsWith(prefix) ? call.tool.slice(prefix.length) : call.tool;
  return safe.includes(tool);
}

function proxyApprovalInput(input) {
  if (!record(input)) return {};
  const rendered = Object.fromEntries(['tool', 'server', 'connect', 'action', 'describe', 'search']
    .filter(key => typeof input[key] === 'string').map(key => [key, input[key]]));
  const args = scrubProxyArgs(input.args);
  if (args) rendered.args = args;
  return rendered;
}

module.exports = function approval(pi) {
  pi.registerFlag('mousecrew-approval-policy', {
    description: 'JSON tool approval policy supplied by the mousecrew host',
    type: 'string',
  });

  let activeServers = null;
  let approvalKey = randomBytes(32);
  pi.on('session_start', () => { activeServers = null; approvalKey = randomBytes(32); });
  pi.on('session_shutdown', () => { activeServers = null; });
  pi.events?.on('pi-mcp-adapter/status/v1', snapshot => {
    activeServers = snapshot?.version === 1 && Array.isArray(snapshot.servers) && snapshot.servers.length
      ? snapshot.servers.map(server => server?.name) : null;
    if (!names(activeServers)) activeServers = null;
  });

  pi.on('tool_call', async (event, ctx) => {
    const raw = pi.getFlag('mousecrew-approval-policy');
    let parsed;
    try { parsed = JSON.parse(raw); } catch { /* Ask rather than trust an unreadable policy. */ }
    const policy = record(parsed) ? parsed : {};
    const info = pi.getAllTools().find((tool) => tool.name === event.toolName);
    const sourceInfo = info && info.sourceInfo;
    const matchesExtension = extension => typeof extension === 'string' && extension === sourceInfo?.path;
    const builtin = sourceInfo?.source === 'builtin' || matchesExtension(policy.bashDescriptionExtension);
    const adapter = matchesExtension(policy.mcpExtension);
    const background = matchesExtension(policy.backgroundExtension);
    const web = matchesExtension(policy.webExtension);
    if (builtin && names(policy.safeTools) && policy.safeTools.includes(event.toolName)) return undefined;
    if (background && ['background_output', 'background_list', 'background_stop'].includes(event.toolName)) {
      return undefined;
    }
    if (web && event.toolName === 'search_web') return undefined;

    // Session-wash allowance: writing or editing inside THIS window's own handoff or
    // compaction-block directory needs no card, and neither does a bare `mkdir -p` of
    // a path inside them. A recall whose paths stay in those directories (see
    // recallArg) is marked for the host, which ties the mark to the round that
    // writes the handoff — the extension alone cannot see which round it is in.
    // Everything else — outside paths, another window's directories, any other
    // command — still asks.
    const wash = policy.washDirs;
    let washRecall = false;
    if (builtin && wash) {
      const input = event.input && typeof event.input === 'object' ? event.input : {};
      if ((event.toolName === 'write' || event.toolName === 'edit')
          && insideWashDirs(input.path, wash)) return undefined;
      if (event.toolName === 'bash') {
        const arg = mkdirPArg(input.command);
        if (arg !== null && insideWashDirs(arg, wash)) return undefined;
        if (allowedRecall(input.command, wash)) washRecall = true;
      }
    }

    const source = builtin ? 'builtin' : 'mcp';
    let call;
    if (builtin) call = { tool: event.toolName, server: null };
    else if (background) {
      const input = event.input && typeof event.input === 'object' ? event.input : {};
      call = {
        tool: event.toolName,
        server: event.toolName === 'background_input' && typeof input.taskId === 'string'
          ? input.taskId
          : null,
      };
    } else if (web) {
      call = { tool: event.toolName, server: null };
    } else {
      call = adapter ? mcpCall(event, policy, activeServers) : { tool: event.toolName, server: null };
    }
    if (call.metadataOnly || safeMcpCall(call, policy)) return undefined;
    const proxy = adapter && (event.toolName === 'mcp' || event.toolName.startsWith('mcp__'));
    const appProxy = call.proxy && policy.appMcpServers.includes(call.server);
    const browserProxy = appProxy && call.server === 'mousecrew_browser';
    // The host keys session decisions on the displayed tool. A private key prevents
    // that visible identifier from being used to guess low-entropy arguments.
    const approvalTool = call.unresolved
      ? `${call.tool} #${createHmac('sha256', approvalKey).update(JSON.stringify([event.toolName, event.input])).digest('hex')}`
      : appProxy ? `${call.server}_${call.tool}` : call.tool;
    const input = proxy ? proxyApprovalInput(event.input) : event.input;
    let title = call.server ? `${call.server}: ${call.tool}` : callTitle(event.toolName, input);
    if (call.unresolved) {
      const tool = input.tool;
      const intent = /^[A-Za-z0-9_-]{1,100}$/.test(tool ?? '') && !/^[a-f0-9]{64}$/i.test(tool) ? tool
        : Object.hasOwn(input, 'connect') ? 'MCP 连接'
        : Object.hasOwn(input, 'search') ? 'MCP 搜索'
        : Object.hasOwn(input, 'describe') ? 'MCP 工具说明'
        : 'MCP 调用';
      title = `${intent}（无法识别服务）`;
    }
    const request = {
      type: 'mousecrew_approval',
      tool: approvalTool,
      title: clipped(title, 160),
      input: clipped(browserProxy ? input.args || {} : input, 1000),
      source,
      ...(call.server ? { server: call.server } : {}),
      ...(washRecall ? { washRecall: true } : {}),
    };
    const choice = await ctx.ui.select(JSON.stringify(request), ['Allow once', 'Allow for session', 'Deny']);
    if (choice !== 'Allow once' && choice !== 'Allow for session') {
      return { block: true, reason: 'User denied this tool call' };
    }
    return undefined;
  });
};
