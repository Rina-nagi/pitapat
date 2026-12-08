'use strict';

// What a completed login does with its result: create a window (optionally as
// a side window on a topic) or replace an existing window's mouse. LoginService
// owns the login lifecycle and events; this module owns the HTTP shape of those
// two backend calls. LoginService imports it; nothing here imports it back.
function windowFailed(windowError = {}) {
  return Object.assign(new Error('Window setup failed.'), {
    code: 'window_failed', windowError,
  });
}

function createLoginWindowSetup({ connection, fetchImpl = globalThis.fetch } = {}) {
  function resolveConnection() {
    const value = connection();
    if (!value || typeof value.baseUrl !== 'string' || typeof value.token !== 'string') {
      throw new Error('login connection is unavailable');
    }
    return value;
  }

  async function request(signal, route, options = {}) {
    let response;
    try {
      const { baseUrl, token } = resolveConnection();
      response = await fetchImpl(`${baseUrl}${route}`, {
        ...options,
        signal,
        headers: {
          Authorization: `Bearer ${token}`,
          ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(options.headers || {}),
        },
      });
    } catch {
      throw windowFailed();
    }
    let body = null;
    try { body = await response.json(); } catch { /* non-JSON failure */ }
    if (response.ok) return body;
    const details = Array.isArray(body?.details) ? body.details.filter(item => typeof item === 'string') : [];
    throw windowFailed({
      ...(body && typeof body.error === 'string' ? { error: body.error } : {}),
      ...(body && typeof body.code === 'string' ? { code: body.code } : {}),
      ...(details.length ? { details } : {}),
    });
  }

  async function replaceWindow(signal, windowId, body, carry) {
    await request(signal, `/api/agents/${encodeURIComponent(windowId)}/mouse`, {
      method: 'PUT', body: JSON.stringify(carry === undefined ? body : { ...body, carry }),
    });
    return windowId;
  }

  async function createWindow(signal, workspaceId, displayName, body, side = {}) {
    let name = displayName;
    let locked = false;
    if (name === undefined) {
      const data = await request(signal, '/api/workspaces');
      const workspace = data?.workspaces?.find(entry => entry.id === workspaceId);
      if (!workspace) {
        throw windowFailed({ error: 'Workspace lookup did not return the selected workspace' });
      }
      locked = Boolean(workspace.lockedMouse);
      if (typeof workspace.displayName !== 'string' || !workspace.displayName.trim()) {
        throw windowFailed();
      }
      name = workspace.displayName;
    }
    // A locked workspace keeps the topic/project intent but never carries a
    // login-produced config: the route answers 409 locked_workspace at build
    // time. Without a topic the payload stays the historical {} main-window
    // create. The displayName is not forwarded for locked workspaces (the
    // backend sideEntry overwrites it anyway).
    const payload = locked
      ? {
          ...(side.topic ? { topic: side.topic } : {}),
          ...(side.project ? { project: side.project } : {}),
        }
      : {
          ...body, displayName: name,
          ...(side.topic ? { topic: side.topic } : {}),
          ...(side.project ? { project: side.project } : {}),
        };
    const created = await request(
      signal,
      `/api/workspaces/${encodeURIComponent(workspaceId)}/windows`,
      { method: 'POST', body: JSON.stringify(payload) },
    );
    if (created?.queued === true) return { queued: true, thread: created.entry?.thread || null };
    if (typeof created?.id !== 'string' || !created.id.trim()) throw windowFailed();
    return { windowId: created.id };
  }

  return { request, createWindow, replaceWindow };
}

function isWindowFailure(error) {
  return error?.code === 'window_failed';
}

module.exports = { createLoginWindowSetup, isWindowFailure };
