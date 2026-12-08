'use strict';

const { conversationRelay, isCompanionWorkspace } = require('./workspace-validation');
const MouseBodies = require('./mouse-bodies');
const DeviceCommands = require('./device-commands');
const MouseCopyReceiver = require('./mouse-copy-receiver');

function homeCommandHandlers(deps) {
  const { workspaces, homeFilesSync, config } = deps;
  const receiver = new MouseCopyReceiver(deps);
  const list = params => {
    if (!params || typeof params !== 'object' || Array.isArray(params) || Object.keys(params).length) {
      throw Object.assign(new Error('工作区列表命令不收参数。'), { code: 'invalid_params' });
    }
    return DeviceCommands.json({ workspaceRoot: Boolean(config.workspaceRoot), workspaces: workspaces().map(space => ({ workspaceId: space.id, homeIdentity: space.homeIdentity || null,
      displayName: space.displayName, companion: isCompanionWorkspace(space), conversationRelay: conversationRelay(space), locked: !!space.mouse })) }, 'copy_list_too_large');
  };
  const push = async (params, { signal }) => {
    if (!params || Object.keys(params).join(',') !== 'mouse' || !MouseBodies.validMouse(params.mouse)) {
      throw Object.assign(new Error('请提供鼠的家里身份。'), { code: 'invalid_params' });
    }
    const workspace = workspaces().find(space => space.homeIdentity?.id === params.mouse);
    if (!workspace || workspace.mouse) throw Object.assign(new Error('没有可推送的工作区。'), { code: 'no_identity' });
    const status = await homeFilesSync.copySync(workspace.id, signal);
    return { conflicts: status.total, issues: status.issues.length };
  };
  return Object.freeze({ 'mouse-copy-list': list, 'mouse-copy-push': push,
    'mouse-relay-stop': (params, context) => deps.manager.companionActive().relayStop.stop(params, context),
    'mouse-copy-create': (params, context) => receiver.create(params, context),
    'mouse-copy-adopt': (params, context) => receiver.adopt(params, context) });
}

module.exports = homeCommandHandlers;
