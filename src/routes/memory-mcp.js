'use strict';

const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { AjvJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/ajv-provider.js');
const conversationScope = require('../../kit/core/conversationArchive/conversationScope');
const searchEntries = require('../../kit/core/memory/searchEntries');
const { MEMORY_TOOL_NAMES, canUseMemoryTools, memoryToolNames } = require('../lib/McpConfig');
const { memorySwitches } = require('../lib/workspace-validation');
const dmLivesAtHome = require('../lib/dm-lives-at-home');
const homeMemory = require('../lib/home-memory');

const PATH = '/mcp/memory';
const [ADD, SEARCH] = MEMORY_TOOL_NAMES;
const TEXT = { type: 'string' };
const OPTIONAL_TEXT = { type: ['string', 'null'] };
const OPTIONAL_NUMBER = { type: ['number', 'null'] };
const WORDS = { type: 'array', items: TEXT };
const TOOLS = [
  {
    name: ADD,
    description: '打结：她说了以后值得记住的事时，当场记一条。字段写法照 mousecrew-memory-entries 技能；quote 必须逐字抄她在这一窗说过的原话，没有合适的原话就不写。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['content', 'quote'],
      properties: {
        content: TEXT, title: OPTIONAL_TEXT, focus: OPTIONAL_TEXT, happenedAt: OPTIONAL_TEXT, type: OPTIONAL_TEXT,
        quote: TEXT, triggers: WORDS, aliases: WORDS, antiTriggers: WORDS,
        // 六个加成字段：形状和范围由 kit/core/memory/bonusFields 判，这里只管 JSON 类型。
        topics: { type: ['array', 'null'], items: TEXT },
        valence: OPTIONAL_NUMBER, arousal: OPTIONAL_NUMBER, tension: OPTIONAL_NUMBER, confidence: OPTIONAL_NUMBER,
        links: { type: ['array', 'null'], items: { type: 'object', additionalProperties: false,
          properties: { to: { type: 'integer' }, label: OPTIONAL_TEXT, why: TEXT } } },
      },
    },
  },
  {
    name: SEARCH,
    description: '翻绳：想起以前的事、记忆里没浮上来时，用一两个词查本工作区的记忆库。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['query'],
      properties: { query: { type: 'string', minLength: 1, maxLength: 50 } },
    },
  },
];
const validator = new AjvJsonSchemaValidator();
const validate = new Map(TOOLS.map(tool => [tool.name, validator.getValidator(tool.inputSchema)]));
const WRITE_ERRORS = new Set(['archive_not_ready', 'archive_unavailable', 'word_list_unavailable']);

function result(text, data, isError = false) {
  return { content: [{ type: 'text', text }], ...(data ? { structuredContent: data } : {}),
    ...(isError ? { isError: true } : {}) };
}

function failure(code, detail) {
  return result(detail || code, { code, ...(detail ? { detail } : {}) }, true);
}

const fieldName = (path) => path.replace(/^data\/?/, '').split('/').filter(Boolean)
  .reduce((text, part) => (/^\d+$/.test(part) ? `${text}[${part}]` : (text ? `${text}.${part}` : part)), '');

function requestProblem(message) {
  const [path, ...words] = String(message || '').trim().split(/\s+/);
  const field = fieldName(path);
  const why = words.join(' ') || '样子不对';
  return field ? `入参的样子不对：「${field}」（${why}）` : `入参的样子不对（${why}）`;
}

function add(written) {
  if (written.duplicate) {
    return result(`已经有一条一字不差的记忆（#${written.id}）。`, { code: 'duplicate', id: written.id });
  }
  if (written.rejected) return failure(written.code, written.detail);
  const demoted = [];
  const discarded = [];
  for (const { word, reason } of written.demoted) {
    (reason === 'too_short' ? discarded : demoted).push({ word, reason });
  }
  const notes = [];
  if (demoted.length) notes.push(`降成别名：${demoted.map(({ word }) => word).join('、')}`);
  if (discarded.length) notes.push(`太短未保存：${discarded.map(({ word }) => word).join('、')}`);
  if (written.droppedLinks?.length) {
    notes.push(`没连上：#${written.droppedLinks.join('、#')}（不在这个工作区的库里）`);
  }
  return result(`记下了（#${written.id}）。${notes.join('；')}`,
    { id: written.id, demoted, ...(discarded.length ? { discarded } : {}),
      ...(written.droppedLinks?.length ? { droppedLinks: written.droppedLinks } : {}) });
}

const oneLine = (text) => text?.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ').trim();

function search(entries) {
  const lines = entries.map(({ id, happenedAt, title, content, triggers }) => {
    const date = oneLine(happenedAt);
    const heading = oneLine(title);
    const snippet = oneLine(Array.from(content).slice(0, 300).join(''));
    const words = triggers.length ? `｜触发词：${triggers.map(oneLine).join('、')}` : '';
    return `#${id}｜${date ? `${date}｜` : ''}${heading ? `${heading}：` : ''}${snippet}${words}`;
  });
  return result(lines.join('\n') || '没找到');
}

function serverFor(manager, agent) {
  const server = new Server({ name: 'mousecrew-memory', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const window = manager.get(agent);
    const available = new Set(memoryToolNames(window || {}));
    return { tools: TOOLS.filter(tool => available.has(tool.name)) };
  });
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const window = manager.get(agent);
    if (!window) return failure('not_a_window');
    if (!canUseMemoryTools(window)) return failure('not_companion');
    // 窗口起来以后才关掉的开关：已经挂上的那个工具照样拒，回一句人话。
    const switches = memorySwitches(window.memory);
    if (params.name === ADD && !switches.library) return failure('memory_off', '这个工作区的记忆库关着，不记新条目。');
    if (params.name === SEARCH && !switches.recall) return failure('recall_off', '这个工作区的召回关着，不翻记忆库。');
    const scope = conversationScope({ workspace: window.workspace });
    if (!scope) return failure('workspace_required');
    const home = dmLivesAtHome(manager.deps.homeKind, window);
    if (!home) try {
      const windows = manager.list().filter(candidate => candidate.workspace === scope.workspaceId);
      const code = manager.deps.archiveLocality(manager.deps.homeKind, windows);
      if (code !== null) return failure(['home_required', 'not_local'].includes(code) ? code : 'locality_unavailable');
    } catch {
      return failure('locality_unavailable');
    }
    const check = validate.get(params.name);
    if (!check) return failure('unknown_tool');
    const checked = check(params.arguments ?? {});
    if (!checked.valid) return failure('invalid_request', requestProblem(checked.errorMessage));
    if (params.name === ADD && !checked.data.quote.trim()) return failure('quote_required');
    if (params.name === SEARCH && !checked.data.query.trim()) return failure('invalid_request');
    try {
      if (home) return params.name === ADD
        ? add((await homeMemory.write(manager.deps.getHomeBridge(), window, [checked.data]))[0])
        : search(await homeMemory.search(manager.deps.getHomeBridge(), window, checked.data.query));
      const memory = manager.deps.getMemory();
      return params.name === ADD ? add(memory.write(scope, [checked.data], { source: 'hand' })[0])
        : search(searchEntries(memory.list(scope), checked.data.query));
    } catch (error) {
      if (['home_unreachable', 'home_rejected'].includes(error?.code)) return failure(error.code, error.message);
      return failure(WRITE_ERRORS.has(error?.code) ? error.code : 'memory_unavailable');
    }
  });
  return server;
}

function createMemoryMcpRouter({ manager, requireToken }) {
  const router = express.Router();
  const forbidden = (res) => res.status(403).json({ error: 'forbidden' });
  router.use(PATH, (req, res, next) => {
    if (!req.get('Authorization')) return forbidden(res);
    return requireToken(req, res, next);
  }, (req, res, next) => {
    if (req.mousecrewAuth?.kind !== 'scoped' || req.mousecrewAuth.scope !== 'agent-process'
        || !manager.get(req.mousecrewAgent)) return forbidden(res);
    return next();
  });
  router.post(PATH, async (req, res) => {
    const server = serverFor(manager, req.mousecrewAgent);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch {
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: 'Memory tool unavailable.' }, id: null });
      }
    }
  });
  for (const method of ['get', 'delete']) {
    router[method](PATH, (_req, res) => res.status(405).json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
    }));
  }
  return router;
}

module.exports = createMemoryMcpRouter;
