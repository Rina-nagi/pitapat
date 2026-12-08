const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { AjvJsonSchemaValidator } = require('@modelcontextprotocol/sdk/validation/ajv-provider.js');
const { TODO_TOOL_NAMES } = require('../lib/McpConfig');
const { authenticatedAgent } = require('../lib/require-token');

const [TODO_TOOL_NAME] = TODO_TOOL_NAMES;

const DESCRIPTION = `Use this tool to maintain a structured TODO list as you work through a multi-step task. Use it proactively and often when progress tracking helps the current work. This is especially useful in long-running investigations and implementation tasks with several tool calls.

**When to use:**
- Multi-step tasks that span several tool calls
- Tracking investigation progress across a large codebase search
- Planning a sequence of edits before making them
- After receiving new multi-step instructions, capture the requirements as todos
- Before starting a tracked task, mark exactly one item as \`in_progress\`
- Immediately after finishing a tracked task, mark it \`done\`; do not batch completions at the end

**When NOT to use:**
- Single-shot answers that complete in one or two tool calls
- Trivial requests where tracking adds no clarity
- Purely conversational or informational replies

**Avoid churn:**
- Do not re-call this tool when nothing meaningful has changed since the last call — update the list only after real progress.
- When unsure of the current state, call query mode first (omit \`todos\`) to check the list before deciding what to update.
- If no available tool can move any task forward, tell the user where you are stuck instead of repeatedly re-ordering the same todos.

**How to use:**
- Call with \`todos: [...]\` to replace the full list. Statuses: pending / in_progress / done.
- Call with no \`todos\` argument to retrieve the current list without changing it.
- Call with \`todos: []\` to clear the list.
- Keep titles short and actionable (e.g. "Read session-control.ts", "Add planMode flag to TurnManager").
- Update statuses as you make progress.
- When work is underway, keep exactly one task \`in_progress\`.
- Only mark a task \`done\` when it is fully accomplished.
- Never mark a task \`done\` if tests are failing, implementation is partial, unresolved errors remain, or required files/dependencies could not be found.
- If you encounter a blocker, keep the blocked task \`in_progress\` or add a new pending task describing what must be resolved.`;

const TOOL = {
  name: TODO_TOOL_NAME,
  description: DESCRIPTION,
  inputSchema: {
    type: 'object',
    properties: {
      todos: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            title: { type: 'string', minLength: 1 },
            status: { type: 'string', enum: ['pending', 'in_progress', 'done'] },
          },
          required: ['title', 'status'],
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
  },
};

const validator = new AjvJsonSchemaValidator().getValidator(TOOL.inputSchema);

function render(items, updatedAt) {
  return [
    'Todo list:',
    ...items.map((item) => `  [${item.status}] ${item.title}`),
    `Updated: ${updatedAt === null || updatedAt === undefined ? 'null' : updatedAt}`,
  ].join('\n');
}

function result(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    ...(isError ? { isError: true } : {}),
  };
}

function serverFor(manager, agent) {
  const server = new Server(
    { name: 'mousecrew-todo', version: '1.0.0' },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [TOOL] }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name !== TOOL.name) {
      return result(`Unknown todo tool: ${request.params.name}`, true);
    }
    const validation = validator(request.params.arguments ?? {});
    if (!validation.valid) {
      return result(`Invalid arguments for ${TODO_TOOL_NAME}: ${validation.errorMessage}`, true);
    }
    const runtime = manager.runtime(agent);
    if (!runtime) return result(`Unknown local agent: ${agent}`, true);
    try {
      const snapshot = Object.hasOwn(validation.data, 'todos')
        ? runtime.replaceTodo(validation.data.todos)
        : runtime.readTodo();
      return result(render(snapshot.items, snapshot.updatedAt));
    } catch (error) {
      return result(error.message, true);
    }
  });
  return server;
}

function createTodoMcpRouter({ manager, requireToken }) {
  const router = express.Router();
  router.use('/mcp/todo', requireToken);
  router.post('/mcp/todo', async (req, res) => {
    const agent = authenticatedAgent(req);
    if (!agent || !agent.trim()) {
      return res.status(400).json({
        jsonrpc: '2.0', error: { code: -32602, message: 'X-Mousecrew-Agent header is required.' }, id: null,
      });
    }
    const server = serverFor(manager, agent.trim());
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
    router[method]('/mcp/todo', (_req, res) => res.status(405).json({
      jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed.' }, id: null,
    }));
  }
  return router;
}

module.exports = { createTodoMcpRouter };
