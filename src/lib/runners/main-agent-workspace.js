'use strict';

// 主 agent 是哪个工作区归 main-agent.js 管，它在上面的块里，这里引不到；由 server.js 拼装时把它交进来。
let mainAgent = null;

function useMainAgent(source) {
  mainAgent = source;
  return source;
}

function isMainAgentWorkspace(workspace) {
  if (!workspace || !mainAgent) return false;
  return mainAgent.read().workspace === workspace;
}

module.exports = { isMainAgentWorkspace, useMainAgent };
