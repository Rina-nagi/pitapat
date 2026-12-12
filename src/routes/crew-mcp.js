const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { CREW_TOOL_NAMES } = require('../lib/McpConfig');
const { createCrewToolDefinitions } = require('../lib/crew-tool-definitions');
const { authenticatedAgent } = require('../lib/require-token');
const { selectMouseWindow } = require('../lib/mouse-window-target');
const { threadActor: actorForThread } = require('../lib/identity');
const { ownPrivateThreadHint } = require('../lib/thread-hints');
const { HINTS } = require('../lib/thread-rules');
const { threadListView } = require('../lib/thread-list-view');
const { threadWriteReceipt } = require('../lib/thread-write-receipt');
const { crewStatusView } = require('../lib/crew-status-view');
const { rosterListView } = require('../lib/roster-list-view');
const { handleOrderTool } = require('./crew-order-tools');

const { TOOLS, TOOL_VALIDATORS } = createCrewToolDefinitions(CREW_TOOL_NAMES);

function localOrigin(req) {
  const address = req.socket.localAddress || '127.0.0.1';
  const host = address.includes(':') ? `[${address}]` : address;
  return `http://${host}:${req.socket.localPort}`;
}

function apiClient(req, agent, scopedTokens) {
  const origin = localOrigin(req);
  const authorization = req.get('Authorization');
  const parentToken = req.mousecrewAuth && req.mousecrewAuth.kind === 'scoped'
    ? req.mousecrewAuth.token
    : null;
  return async (method, route, body) => {
    // Order and thread tools sign as the caller's workspace owner;
    // delegateToParent is the narrow door, so callers cannot choose another mouse.
    const delegated = scopedTokens
      ? (parentToken
        ? (agent === req.mousecrewAgent
          ? scopedTokens.delegate(parentToken)
          : scopedTokens.delegateToParent(parentToken))
        : scopedTokens.create(agent, { scope: 'crew-delegation' }))
      : null;
    if (scopedTokens && !delegated) {
      return { ok: false, data: { error: 'crew authorization expired' } };
    }
    let response;
    try {
      response = await fetch(origin + route, {
        method,
        headers: {
          'Content-Type': 'application/json',
          Authorization: delegated ? `Bearer ${delegated}` : authorization,
          'X-Mousecrew-Agent': agent,
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (error) {
      return { ok: false, data: { error: `crew API request failed: ${error.message}` } };
    } finally {
      if (delegated) scopedTokens.revoke(delegated);
    }
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { data = { error: text || `HTTP ${response.status}` }; }
    return { ok: response.ok, data };
  };
}

function encoded(value) {
  return encodeURIComponent(value);
}

function orderShowPath(args) {
  const query = new URLSearchParams();
  if (args.since !== undefined) query.set('since', String(args.since));
  if (args.full) query.set('full', '1');
  if (args.logs_cursor) query.set('logs_cursor', args.logs_cursor);
  if (args.timeline_cursor) query.set('timeline_cursor', args.timeline_cursor);
  return `/api/orders/${encoded(args.id)}${query.size ? `?${query}` : ''}`;
}

function threadShowPath(args) {
  const query = new URLSearchParams();
  if (args.discussion) query.set('discussion', '1');
  if (args.log_cursor) query.set('log_cursor', args.log_cursor);
  return `/api/threads/${encoded(args.name)}${query.size ? `?${query}` : ''}`;
}

function localError(message) {
  return { ok: false, data: { error: message } };
}

function deliveryArgs(args) {
  const delivery = Object.fromEntries(['handled_to', 'tier', 'repos', 'types', 'bug', 'samples']
    .filter(key => args[key] !== undefined).map(key => [key, args[key]]));
  return Object.keys(delivery).length ? { delivery } : {};
}

// 列表只走按页那支：没带 limit 就按默认一页 50 问，整份读的门会拒不带页参数的。
function orderListPath(args) {
  const query = new URLSearchParams({ limit: String(args.limit === undefined ? 50 : args.limit) });
  for (const [arg, key] of [['project', 'project_id'], ['assignee', 'assignee'], ['status', 'status'], ['thread', 'thread'], ['cursor', 'cursor']]) {
    if (args[arg] !== undefined) query.set(key, String(args[arg]));
  }
  return `/api/orders?${query}`;
}

async function threadList(api, args) {
  const query = new URLSearchParams({ limit: String(args.limit === undefined ? 50 : args.limit) });
  for (const key of ['owner', 'project', 'kind', 'parent', 'space', 'status', 'cursor']) {
    if (args[key] !== undefined) query.set(key, String(args[key]));
  }
  if (args.all) query.set('archived', 'all');
  if (!args.done && !args.all && args.status === undefined) {
    query.set('status', args.space === 'private' ? 'idea,doing' : 'discussing,building');
  }
  const listed = await api('GET', `/api/threads?${query}`);
  if (!listed.ok) return listed;
  return { ...listed, data: { threads: threadListView(listed.data.threads,
    { done: args.done || args.all || args.status !== undefined }), nextCursor: listed.data.nextCursor } };
}

function mapShowPath(args) {
  const query = new URLSearchParams(args.item === undefined ? { parent: args.parent ?? '' } : { item: args.item });
  return `/api/maps/${encoded(args.project)}?${query}`;
}

async function callTool(apiFor, agent, name, args, manager, voice) {
  const orderId = () => encoded(args.id), threadName = () => encoded(args.name);
  // Order and thread writes belong to the workspace mouse; meetings and
  // status still speak as the originating window.
  const caller = manager?.get(agent);
  const threadActor = actorForThread(manager, agent);
  const mouseWindows = caller?.workspace && typeof manager?.list === 'function'
    ? manager.list().filter(window => window.workspace === caller.workspace) : [];
  const defaultAssignee = selectMouseWindow(mouseWindows, manager)?.id || agent;
  const api = apiFor(/^(?:order_|thread_)/.test(name) ? threadActor : agent);
  const orderTool = await handleOrderTool({ api, threadActor, defaultAssignee, actorWorkspace: caller?.workspace, runner: caller?.runner }, name, args);
  if (orderTool) return orderTool;
  switch (name) {
    case 'order_list': {
      return api('GET', orderListPath(args));
    }
    case 'order_show': {
      return api('GET', orderShowPath(args));
    }
    case 'order_accept': return api('POST', `/api/orders/${orderId()}/accept`, { actor: threadActor });
    case 'order_advance': {
      const current = await api('GET', `/api/orders/${orderId()}`);
      if (!current.ok) return current;
      const next = { draft: 'in_progress', in_progress: 'submitted', rejected: 'in_progress' }[current.data.status];
      if (!next) return localError(`${args.id} is ${current.data.status}; there is no next state (过审用 order_audit_pass，合好用 order_merged；也可按状态用 order_pause 或 order_cancel)`);
      return api('POST', `/api/orders/${orderId()}/transition`, {
        to_status: next, actor: threadActor, comment: args.note || '',
        ...(args.commit ? { commit_hash: args.commit } : {}),
        ...(args.branch ? { git_branch: args.branch } : {}),
        ...(args.force_reason ? { force_reason: args.force_reason } : {}),
        ...deliveryArgs(args),
      });
    }
    case 'order_delivery': return api('POST', `/api/orders/${orderId()}/delivery`, {
      commit_hash: args.commit, note: args.note, actor: threadActor,
      ...(args.branch ? { git_branch: args.branch } : {}),
      ...(args.force_reason ? { force_reason: args.force_reason } : {}),
    });
    case 'order_audit_fail': return api('POST', `/api/orders/${orderId()}/transition`, {
      to_status: 'rejected', actor: threadActor, comment: args.reason, audit_revision: args.rev,
    });
    case 'order_unfreeze': return api('POST', `/api/orders/${orderId()}/unfreeze`, {
      actor: threadActor, reason: args.reason,
    });
    case 'order_pause': return api('POST', `/api/orders/${orderId()}/pause`, {
      actor: threadActor, blocked_by: args.blocked_by, reason: args.reason,
    });
    case 'order_resume': return api('POST', `/api/orders/${orderId()}/resume`, { actor: threadActor });
    case 'order_restart_done': return api('POST', '/api/orders/restart-done', {
      actor: threadActor, ...(args.ids ? { ids: args.ids } : {}),
    });
    case 'order_cancel': {
      const current = await api('GET', `/api/orders/${orderId()}`);
      if (!current.ok) return current;
      const pausedFrom = Array.isArray(current.data.timeline)
        ? [...current.data.timeline].reverse().find((entry) => entry && entry.status === 'paused')?.from
        : null;
      const inReview = current.data.status === 'auditing'
        || (current.data.status === 'paused' && pausedFrom === 'auditing');
      if (inReview && !args.void) return localError(`${args.id} is in review; set void to make that intent explicit`);
      if (args.void && !inReview) return localError('void is only for an auditing order or one paused from auditing');
      return api('POST', `/api/orders/${orderId()}/transition`, {
        to_status: 'closed', actor: threadActor, comment: args.reason, cancelled: true,
      });
    }
    case 'order_comment': return api('POST', `/api/orders/${orderId()}/logs`, {
      agent_name: threadActor, action: 'comment', detail: args.text,
      ...(args.to ? { to: args.to } : {}),
    });
    case 'thread_list': return threadList(api, args);
    case 'thread_show': {
      const shown = await api('GET', threadShowPath(args));
      if (!shown.ok || !shown.data || typeof shown.data !== 'object' || Array.isArray(shown.data)) return shown;
      return { ...shown, data: { ...shown.data, hint: ownPrivateThreadHint(shown.data, threadActor) } };
    }
    case 'thread_new': return api('POST', '/api/threads', {
      name: args.name, owner: threadActor, goal: args.goal || '', next: args.next || '', prev: args.prev || null,
      space: args.space || 'public', project: args.project || '', kind: args.kind || '', parent: args.parent || '', map_item: args.map_item ?? '', holder: args.holder || '',
    });
    case 'thread_set': return api('PATCH', `/api/threads/${threadName()}`, {
      field: args.field, value: args.value,
    });
    case 'thread_plan': return api('POST', `/api/threads/${threadName()}/plan`, {
      items: args.text.split('\n'),
    });
    case 'thread_uncheck': return api('POST', `/api/threads/${threadName()}/plan/${encoded(args.n)}/uncheck`, {});
    case 'thread_log': return api('POST', `/api/threads/${threadName()}/log`, {
      who: threadActor, what: args.what,
      ...(args.check !== undefined ? { check: args.check } : {}),
      ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
      ...(args.plan !== undefined ? { plan: args.plan } : {}),
      ...(args.no_plan_change !== undefined ? { no_plan_change: args.no_plan_change } : {}),
    });
    case 'thread_promote': return api('POST', `/api/threads/${threadName()}/promote`, {
      ...(args.design_doc !== undefined ? { design_doc: args.design_doc } : {}),
      ...(args.project !== undefined ? { project: args.project } : {}),
      ...(args.map_item !== undefined ? { map_item: args.map_item } : {}),
      ...(args.plan_items !== undefined ? { plan_items: args.plan_items } : {}),
      ...(args.next !== undefined ? { next: args.next } : {}),
    });
    case 'thread_demote': return api('POST', `/api/threads/${threadName()}/demote`, { why: args.why });
    case 'thread_start': return api('POST', `/api/threads/${threadName()}/start`, {});
    case 'thread_tick': return api('POST', `/api/threads/${threadName()}/tick`, {
      ...(args.note !== undefined ? { note: args.note } : {}),
    });
    case 'thread_done': return api('POST', `/api/threads/${threadName()}/close`, {
      ...(args.note !== undefined ? { note: args.note } : {}),
    });
    case 'thread_finish': return api('POST', `/api/threads/${threadName()}/finish`, { snapshot: args.snapshot });
    case 'thread_archive': return api('POST', `/api/threads/${threadName()}/archive`, args.undo
      ? { undo: true } : { why: args.why });
    case 'thread_watch': return api('POST', '/api/thread-watches', {
      thread: args.name, waiting_for: args.waiting_for, fire_at: args.fire_at,
    });
    case 'thread_unwatch': return api('DELETE', `/api/thread-watches/${threadName()}`);
    case 'thread_ask': return api('POST', `/api/threads/${threadName()}/asks`, {
      text: args.text, ...(args.order ? { order: args.order } : {}),
    });
    case 'thread_close': return api('POST', `/api/asks/${encoded(args.id)}/close`, {
      decision: args.decision,
    });
    case 'map_show': return api('GET', mapShowPath(args));
    case 'map_add': return api('POST', '/api/maps', { project: args.project, text: args.text, ...(args.parent_id !== undefined ? { parent_id: args.parent_id } : {}) });
    case 'map_edit': return api('PATCH', `/api/maps/${encoded(args.id)}`, { text: args.text });
    case 'map_delete': return api('DELETE', `/api/maps/${encoded(args.id)}`);
    case 'meeting_request': return api('POST', '/api/meeting-requests', {
      topic: args.topic, members: args.members, ...(args.reason ? { reason: args.reason } : {}), requester: agent,
    });
    case 'meeting_end': return api('POST', `/api/meetings/${orderId()}/end`, {
      sender: agent, conclusion: args.conclusion,
    });
    case 'status': return crewStatusView(await api('GET', '/api/agents/status'), manager);
    case 'brain_list': return api('GET', '/api/main-agent/brains');
    case 'workspace_voice_set': return voice.setVoice(agent, args);
    case 'workspace_brain_set': return api('PUT', `/api/main-agent/workspaces/${encoded(args.workspace)}/brain`, {
      ...(args.brain ? { brain: args.brain } : {}), ...(args.clear ? { clear: true } : {}),
      ...(args.allow_metered ? { allow_metered: true } : {}),
    });
    case 'side_window_open': return api('POST', '/api/main-agent/side-windows', {
      workspace: args.workspace, thread: args.thread, ...(args.project ? { project: args.project } : {}),
      ...(args.brain ? { brain: args.brain } : {}), ...(args.allow_metered ? { allow_metered: true } : {}),
    });
    case 'main_window_open': return api('POST', '/api/main-agent/main-windows', {
      workspace: args.workspace, ...(args.displayName ? { displayName: args.displayName } : {}),
      ...(args.brain ? { brain: args.brain } : {}), ...(args.allow_metered ? { allow_metered: true } : {}),
    });
    case 'main_window_message': return api('POST', '/api/side-windows/main-message', { text: args.text });
    case 'report_done': return api('POST', `/api/main-agent/reports/${encoded(args.id)}/done`, {
      resolution: args.resolution, ...(args.need_user ? { need_user: true } : {}),
    });
    case 'roster_list': return rosterListView(await api('GET', '/api/roster?group=app'));
    case 'group_reply_to': return api('POST', '/api/group/recipients', { to: args.to });
    case 'project_list': return api('GET', '/api/projects');
    case 'project_create': {
      const created = await api('POST', '/api/projects', {
        name: args.name,
        ...(args.prefix !== undefined ? { prefix: args.prefix } : {}),
        ...(args.folder !== undefined ? { folder: args.folder } : {}),
        ...(args.description !== undefined ? { description: args.description } : {}),
        ...(args.repo !== undefined ? { repo: args.repo } : {}),
      });
      if (!created.ok) return created;
      const threadName = created.data.name;
      const threadCreated = threadActor
        ? await apiFor(threadActor)('POST', '/api/threads', {
          name: threadName, owner: threadActor, goal: args.description || '', next: '',
          space: 'public', project: created.data.id, kind: 'main',
        })
        : { ok: false, data: {
          error: 'thread_actor_unavailable', detail: 'workspace mouse identity unavailable',
        } };
      if (threadCreated.ok) {
        return { ok: true, data: { ...created.data, thread: threadName, hint: HINTS.project_created } };
      }
      const rawThreadError = threadCreated.data && typeof threadCreated.data === 'object'
        ? threadCreated.data : { error: String(threadCreated.data || 'thread creation failed') };
      const error = rawThreadError.error || 'thread_create_failed';
      const detail = rawThreadError.detail
        || (error === 'thread_exists' ? `thread "${threadName}" already exists` : error);
      const threadError = { ...rawThreadError, error, detail };
      return {
        ok: true,
        data: {
          ...created.data,
          thread: null,
          thread_error: threadError,
          hint: HINTS.project_thread_failed.replace('{reason}', detail),
        },
      };
    }
    case 'project_add_repo': return api('POST', `/api/projects/${encoded(args.project)}/repos`, {
      path: args.repo,
    });
    default: return localError(`Unknown crew tool: ${name}`);
  }
}

function toolResult(result) {
  const output = result.data;
  return {
    content: [{ type: 'text', text: JSON.stringify(output) }],
    ...(!result.ok ? { isError: true } : {}),
  };
}

function serverFor(req, agent, scopedTokens, manager, voice) {
  const apiFor = (identity) => apiClient(req, identity, scopedTokens);
  const server = new Server(
    { name: 'mousecrew-crew', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name;
    const validate = TOOL_VALIDATORS.get(name);
    if (!validate) return toolResult(localError(`Unknown crew tool: ${name}`));
    const args = request.params.arguments ?? {};
    const validation = validate(args);
    if (!validation.valid) {
      return toolResult(localError(`Invalid arguments for ${name}: ${validation.errorMessage}`));
    }
    const result = await callTool(apiFor, agent, name, validation.data, manager, voice);
    return toolResult(threadWriteReceipt(name, validation.data, result));
  });
  return server;
}

function createCrewMcpRouter({ requireToken, scopedTokens = null, manager = null, voice }) {
  const router = express.Router();
  router.use('/mcp/crew', requireToken);
  router.post('/mcp/crew', async (req, res) => {
    const agent = authenticatedAgent(req);
    if (!agent || !agent.trim()) {
      return res.status(400).json({
        jsonrpc: '2.0', error: { code: -32602, message: 'X-Mousecrew-Agent header is required.' }, id: null,
      });
    }
    const server = serverFor(req, agent.trim(), scopedTokens, manager, voice);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0', error: { code: -32603, message: error.message }, id: null,
        });
      }
    }
    return undefined;
  });
  for (const method of ['get', 'delete']) {
    router[method]('/mcp/crew', (_req, res) => res.status(405).json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
    }));
  }
  return router;
}

module.exports = { createCrewMcpRouter };
