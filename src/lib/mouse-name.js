'use strict';

function mouseNameError(value) {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim()
      || value.length > 64 || /[\0\r\n@]/.test(value)) {
    return 'mouseName must be a non-empty string of at most 64 characters without @ or newlines';
  }
  return null;
}

function withWorkspaceMouseName(workspace, mouseName) {
  return {
    ...workspace,
    mouseName,
    ...(workspace.homeIdentity
      ? { homeIdentity: { ...workspace.homeIdentity, name: mouseName } }
      : {}),
  };
}

function workspaceMouseNameError(workspace) {
  const value = workspace?.mouseName;
  if (workspace?.mouse && value !== undefined) {
    return 'locked workspaces store the mouse name in mouse.displayName';
  }
  if (value === undefined) return null;
  const error = mouseNameError(value);
  if (error) return error;
  return workspace.homeIdentity && value !== workspace.homeIdentity.name
    ? 'mouseName must match homeIdentity.name'
    : null;
}

module.exports = { mouseNameError, withWorkspaceMouseName, workspaceMouseNameError };
