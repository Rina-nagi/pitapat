'use strict';

// 开窗用哪个模型：请求里点的那个、工作区存着的那个，还是沿用某个窗口的配置。
// 这一段只管「拿什么去开」；能不能开由 window-opening 的闸门答。
function createOpeningConfig({ workspaceBrain = null, quotaOpening = null, latestWindow }) {
  function configSource(space, parent, body) {
    return body || parent || latestWindow(space.id);
  }

  // The login rows are read before the last gate, so that gate and sides.open
  // stay in one synchronous stretch: a cancel or a lock arriving during the
  // read still wins over a window nobody is waiting for any more.
  async function loginRows(id, body) {
    const stored = body ? null : workspaceBrain?.read(id, { logInvalid: false });
    return stored ? workspaceBrain.openingLogins(stored) : null;
  }

  function openingConfig(space, parent, body, requestedBrain, inheritTemplate = true, logInvalid = true, rows = null) {
    if (body) return { body, template: body, brainSelected: false, available: true };
    const template = inheritTemplate ? configSource(space, parent, null) : null;
    const stored = workspaceBrain?.read(space.id, { logInvalid }) || null;
    // A stored brain whose provider is logged out would only fail inside the
    // fresh process, so opening ignores it and takes the no-brain path instead.
    // A brain cleared during the login read leaves nothing to decide on: take
    // the no-brain path rather than asking whether a null brain is logged out.
    const storedBrain = stored && rows && workspaceBrain.loggedOutError(stored, rows) ? null : stored;
    if (logInvalid && !storedBrain && stored) workspaceBrain.noteLoginIgnored(space.id, stored);
    const selectedBrain = requestedBrain || storedBrain;
    const permissions = requestedBrain?.permissions || storedBrain?.permissions || template?.permissions || 'ask';
    const effort = requestedBrain?.effort || storedBrain?.effort || template?.effort;
    const selected = selectedBrain ? {
      body: workspaceBrain.toWindowConfig({ ...selectedBrain, permissions, effort }),
      template,
      brainSelected: true, available: true,
    } : { body: null, template, brainSelected: false, available: Boolean(template) };
    return logInvalid && quotaOpening ? quotaOpening.select(space, selected) : selected;
  }

  function requireLocal(source) {
    // Raw roster rows may omit transport; normalization has always treated
    // that as local, so absence must not turn an old window into a remote one.
    if (source && (source.transport || 'local') !== 'local') {
      return { ok: false, status: 409, error: '只有本机窗能开副窗', code: 'parent_not_local' };
    }
    return null;
  }

  return { configSource, loginRows, openingConfig, requireLocal };
}

module.exports = { createOpeningConfig };