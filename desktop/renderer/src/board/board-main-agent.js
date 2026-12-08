const PROBLEM_TEXT = {
  missing: '还没选哪个工作区代表主 Agent。',
  invalid: '主 Agent 设置文件坏了，需要重新选择工作区。',
  unknown_workspace: '原来选的主 Agent 工作区已经不在了。',
  no_window: '主 Agent 工作区里一个窗口都没有。',
  ambiguous: '主 Agent 工作区里有不止一只主窗，现在认不出该找谁。',
  locked_workspace: '主 Agent 在锁定工作区，开不了副窗。',
};

export function mainAgentProblemText(problem) {
  return PROBLEM_TEXT[problem] || '主 Agent 暂时认不出来。';
}

export function workspaceName(workspaces, id) {
  const workspace = (Array.isArray(workspaces) ? workspaces : []).find(item => item?.id === id);
  return workspace?.displayName || workspace?.id || id || '主 Agent 工作区';
}

export function windowName(agents, id) {
  return agents?.[id]?.displayName || id || '主 Agent';
}

export function mainAgentHint({ mainAgent, workspaces, agents, threadName }) {
  const workspace = (Array.isArray(workspaces) ? workspaces : []).find(item => item?.id === mainAgent?.workspace);
  if (mainAgent?.problem) return {
    ready: false,
    locked: false,
    workspaceName: workspaceName(workspaces, mainAgent.workspace),
    windowName: windowName(agents, mainAgent.window),
    sideName: '',
    text: `主 Agent 还没设好：${mainAgentProblemText(mainAgent.problem)}`,
  };
  if (!mainAgent?.workspace || !mainAgent?.window) return {
    ready: false,
    locked: false,
    workspaceName: '主 Agent 工作区',
    windowName: '主 Agent',
    sideName: '',
    text: `主 Agent 还没设好：${mainAgentProblemText('missing')}`,
  };
  const owner = windowName(agents, mainAgent.window);
  const sideName = `${owner} · ${threadName}`;
  if (workspace?.lockedMouse) return {
    ready: false,
    locked: true,
    workspaceName: workspaceName(workspaces, mainAgent.workspace),
    windowName: owner,
    sideName,
    text: `会在 ${workspaceName(workspaces, mainAgent.workspace)} 工作区找 ${owner}；锁定工作区开不了副窗。`,
  };
  return {
    ready: true,
    locked: false,
    workspaceName: workspaceName(workspaces, mainAgent.workspace),
    windowName: owner,
    sideName,
    text: `会在 ${workspaceName(workspaces, mainAgent.workspace)} 工作区给 ${owner} 开「${sideName}」副窗，并跳到聊天。`,
  };
}
