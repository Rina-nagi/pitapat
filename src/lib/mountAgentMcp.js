const { createReplyAttachmentMcpRouter } = require('../routes/reply-attachment-mcp');
const { createCrewMcpRouter } = require('../routes/crew-mcp');
const { createTodoMcpRouter } = require('../routes/todo-mcp');
const createBackgroundMcpRouter = require('../routes/background-mcp');
const installExternalMcp = require('./external-mcp-mount');

function mountAgentMcp(app, { config, manager, requireToken, scopedTokens, voice }) {
  const external = installExternalMcp(app, { config, manager, requireToken, scopedTokens });
  if (config.replyAttachmentMcp) app.use(createReplyAttachmentMcpRouter({ manager, requireToken }));
  if (config.crewMcp) {
    app.use(createCrewMcpRouter({ requireToken, scopedTokens, manager, voice }));
    app.use(createBackgroundMcpRouter({ manager, requireToken }));
  }
  if (config.todoMcp) app.use(createTodoMcpRouter({ manager, requireToken }));
  return external;
}

module.exports = mountAgentMcp;
