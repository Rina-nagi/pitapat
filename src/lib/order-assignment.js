const UNTHREADED_WORKSPACE = '这个工作区没有主窗，派给它的单要挂一条线';

function createOrderAssignment({ identity, workspace }) {
  function targetOf(name) {
    return identity.workTargetOf(name) || {
      kind: 'unknown',
      id: identity.normalizeAgentId(name),
      workspaceId: null,
    };
  }

  function workspaceProblem(target) {
    if (target.kind !== 'workspace') return null;
    const mains = workspace.workspaceWindows(target.workspaceId).filter(window => !window.side);
    if (mains.length > 1 && !workspace.mainWindow(target.workspaceId)) {
      return {
        status: 409,
        body: {
          error: `unknown agent "${target.workspaceId}"`,
          owners: mains.map(window => window.id),
        },
      };
    }
    return null;
  }

  function validate(name, { repo, thread }) {
    const target = targetOf(name);
    const problem = workspaceProblem(target);
    if (problem) return problem;
    const verdict = workspace.canWork(target.id, repo);
    if (!verdict.ok) {
      return {
        status: 409,
        body: { error: verdict.reason, owners: workspace.ownersOf(repo) },
      };
    }
    if (target.kind === 'workspace' && !thread && !workspace.mainWindow(target.workspaceId)) {
      return { status: 400, body: { error: UNTHREADED_WORKSPACE } };
    }
    return { target };
  }

  function validateStored(order) {
    const target = targetOf(order.assignee);
    const problem = workspaceProblem(target);
    if (problem) return problem;
    if (target.kind === 'workspace' && !order.thread && !workspace.mainWindow(target.workspaceId)) {
      return { status: 400, body: { error: UNTHREADED_WORKSPACE } };
    }
    return { target };
  }

  function matches(stored, requested) {
    return stored === requested || identity.sameMouse(stored, requested);
  }

  return { validate, validateStored, matches };
}

module.exports = { createOrderAssignment };
