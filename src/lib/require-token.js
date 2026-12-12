// require-token.js — bearer token on every API call. No grace mode.
//
// Two rules that look paranoid and are not:
//
// 1. Never authorize by source address. Behind a reverse proxy every public request
//    arrives from 127.0.0.1, so "local requests are trusted" means "everyone is trusted",
//    and the logs look perfectly normal while it happens.
//
// 2. Fail closed. If the token file is missing, unreadable, or has unsafe access rules, refuse
//    every request. A system that silently drops its own front door open when
//    misconfigured is worse than one that won't boot.

const crypto = require('crypto');
const { createSay } = require('./logbook');
const fs = require('fs');
const parseurl = require('parseurl');
const { isApiV1 } = require('./api-v1');
const deviceKeyAllowed = require('./device-key-scope');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');

function readTokenFile(file, privateFiles) {
  return readTokenSnapshot(file, privateFiles).token;
}

function readTokenSnapshot(file, privateFiles) {
  let text, parsed;
  if (process.platform === 'win32') {
    (privateFiles || getWindowsPrivateFiles()).assert(file);
    try { text = fs.readFileSync(file, 'utf8'); parsed = JSON.parse(text); }
    catch (error) {
      if (error instanceof SyntaxError) throw new SyntaxError(`${file} 内容格式错误`);
      throw error;
    }
  } else {
    const st = fs.statSync(file);
    // Permissions wider than owner-only mean the secret is already shared; treating the
    // file as valid at that point is just filing the problem away.
    if (st.mode & 0o077) {
      throw new Error(`${file} is group/world accessible (want 0600)`);
    }
    text = fs.readFileSync(file, 'utf8');
    parsed = JSON.parse(text);
  }
  if (!parsed.token) throw new Error(`${file} has no "token" field`);
  return { token: parsed.token, fileFingerprint: crypto.createHash('sha256').update(text).digest('hex') };
}

function parseBearer(header) {
  if (!header || typeof header !== 'string') return null;
  const m = header.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

/** Constant-time compare so response timing can't be used to guess the token. */
function tokenMatches(presented, expected) {
  if (!presented || !expected) return false;
  const a = Buffer.from(String(presented));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function fingerprint(token) {
  if (!token) return null;
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 6);
}

const MCP_SCOPED_PATH = /^\/mcp\/(?:todo|reply-attachment|image|browser|crew|memory|background)$/;
const EXTERNAL_MCP_SCOPED_PATH = /^\/mcp\/ext\/[^/]+$/;

const SCOPED_ROUTES = Object.freeze([
  {
    method: 'POST', path: MCP_SCOPED_PATH,
    headerIdentity: true, processOnly: true,
  },
  {
    method: 'GET', path: MCP_SCOPED_PATH,
    headerIdentity: true, processOnly: true,
  },
  {
    method: 'DELETE', path: MCP_SCOPED_PATH,
    headerIdentity: true, processOnly: true,
  },
  {
    method: 'POST', path: EXTERNAL_MCP_SCOPED_PATH,
    headerIdentity: true, processOnly: true, mismatchStatus: 401,
  },
  {
    method: 'GET', path: EXTERNAL_MCP_SCOPED_PATH,
    headerIdentity: true, processOnly: true, mismatchStatus: 401,
  },
  {
    method: 'DELETE', path: EXTERNAL_MCP_SCOPED_PATH,
    headerIdentity: true, processOnly: true, mismatchStatus: 401,
  },
  { method: 'GET', path: /^\/api\/windows\/self$/ },
  { method: 'GET', path: /^\/api\/windows\/self\/recall$/ },
  { method: 'POST', path: /^\/api\/windows\/self\/dm-sent$/ },
  { method: 'GET', path: /^\/api\/worktree-sweep$/ },
  { method: 'POST', path: /^\/api\/main-agent\/worktree-sweep$/, headerIdentity: true },
  { method: 'GET', path: /^\/api\/main-agent\/brains$/, headerIdentity: true },
  { method: 'PUT', path: /^\/api\/main-agent\/workspaces\/[^/]+\/brain$/, headerIdentity: true },
  { method: 'POST', path: /^\/api\/main-agent\/(?:side-windows|main-windows)$/, headerIdentity: true },
  { method: 'POST', path: /^\/api\/main-agent\/reports\/[^/]+\/done$/, headerIdentity: true },
  { method: 'GET', path: /^\/api\/delivery-flow$/ },
  { method: 'PUT', path: /^\/api\/main-agent\/delivery-flow$/, headerIdentity: true },
  { method: 'PUT', path: /^\/api\/main-agent\/orders\/[^/]+\/flow$/, headerIdentity: true },
  { method: 'POST', path: /^\/api\/side-windows\/main-message$/, headerIdentity: true },
  { method: 'GET', path: /^\/api\/roster$/, headerIdentity: true },
  { method: 'POST', path: /^\/api\/group\/recipients$/, headerIdentity: true },
  { method: 'GET', path: /^\/api\/orders(?:\/[^/]+)?$/ },
  { method: 'POST', path: /^\/api\/orders$/, bodyIdentity: 'actor' },
  { method: 'POST', path: /^\/api\/orders\/restart-done$/, bodyIdentity: 'actor' },
  {
    method: 'POST',
    path: /^\/api\/orders\/[^/]+\/(?:transition|delivery|dispatch|assign|accept|unfreeze|pause|resume)$/,
    bodyIdentity: 'actor',
  },
  { method: 'POST', path: /^\/api\/orders\/[^/]+\/logs$/, bodyIdentity: 'agent_name' },
  { method: 'GET', path: /^\/api\/threads(?:\/[^/]+)?$/ },
  { method: 'GET', path: /^\/api\/thread-watches$/ },
  { method: 'POST', path: /^\/api\/thread-watches$/, bodyIdentity: 'owner' },
  { method: 'DELETE', path: /^\/api\/thread-watches\/[^/]+$/ },
  { method: 'POST', path: /^\/api\/threads$/, bodyIdentity: 'owner' },
  { method: 'PATCH', path: /^\/api\/threads\/[^/]+$/, ownerAssignment: true },
  { method: 'POST', path: /^\/api\/threads\/[^/]+\/plan$/ },
  { method: 'POST', path: /^\/api\/threads\/[^/]+\/plan\/[^/]+\/uncheck$/ },
  { method: 'POST', path: /^\/api\/threads\/[^/]+\/(?:promote|demote|start|tick|close)$/, bodyIdentity: 'who' },
  { method: 'POST', path: /^\/api\/threads\/[^/]+\/log$/, bodyIdentity: 'who' },
  { method: 'POST', path: /^\/api\/threads\/[^/]+\/asks$/, bodyIdentity: 'who' },
  { method: 'GET', path: /^\/api\/asks$/ },
  { method: 'POST', path: /^\/api\/asks\/[^/]+\/close$/, bodyIdentity: 'who' },
  { method: 'POST', path: /^\/api\/threads\/[^/]+\/(?:finish|archive)$/ },
  { method: 'GET', path: /^\/api\/projects$/ },
  { method: 'POST', path: /^\/api\/projects$/ },
  { method: 'POST', path: /^\/api\/projects\/[^/]+\/repos$/ },
  { method: 'GET', path: /^\/api\/maps\/[^/]+$/ },
  { method: 'POST', path: /^\/api\/maps$/ },
  { method: 'PATCH', path: /^\/api\/maps\/[^/]+$/ },
  { method: 'DELETE', path: /^\/api\/maps\/[^/]+$/ },
  { method: 'POST', path: /^\/api\/meeting-requests$/, bodyIdentity: 'requester' },
  { method: 'POST', path: /^\/api\/meetings\/[^/]+\/end$/, bodyIdentity: 'sender' },
  { method: 'GET', path: /^\/api\/agents\/status$/ },
]);

class ScopedTokenRegistry {
  constructor({ randomBytes = crypto.randomBytes, parentOf = () => null } = {}) {
    this.randomBytes = randomBytes;
    this.parentOf = parentOf;
    this.tokens = new Map();
    this.revokeListeners = new Set();
  }

  onRevoke(listener) {
    if (typeof listener !== 'function') throw new TypeError('revoke listener must be a function');
    this.revokeListeners.add(listener);
    return () => this.revokeListeners.delete(listener);
  }

  create(agent, { active = true, scope = 'agent-process' } = {}) {
    const token = this.randomBytes(32).toString('base64url');
    this.tokens.set(token, { agent: String(agent), active, scope, parent: null });
    return token;
  }

  delegate(parentToken) {
    const parent = this.tokens.get(parentToken);
    if (!parent || !parent.active || parent.scope !== 'agent-process') return null;
    const token = this.create(parent.agent, { scope: 'crew-delegation' });
    this.tokens.get(token).parent = parentToken;
    return token;
  }

  // The narrow door to sign as the token window's workspace owner, read off
  // the live roster by the injected resolver — never a caller-supplied name.
  delegateToParent(parentToken) {
    const parent = this.tokens.get(parentToken);
    if (!parent || !parent.active || parent.scope !== 'agent-process') return null;
    const parentAgent = this.parentOf(parent.agent);
    if (!parentAgent) return null;
    if (parentAgent === parent.agent) return this.delegate(parentToken);
    const token = this.create(parentAgent, { scope: 'crew-delegation' });
    this.tokens.get(token).parent = parentToken;
    return token;
  }

  activate(token) {
    const record = this.tokens.get(token);
    if (!record) return false;
    record.active = true;
    return true;
  }

  bindProcessEnvironment(token, environment) {
    const record = this.tokens.get(token);
    if (!record || record.scope !== 'agent-process') return false;
    record.environment = Object.freeze({ ...environment });
    return true;
  }

  processEnvironment(token) {
    if (this.authenticate(token)?.scope !== 'agent-process') return null;
    return this.tokens.get(token).environment || null;
  }

  revoke(token) {
    const removed = [];
    if (this.tokens.delete(token)) removed.push(token);
    for (const [childToken, record] of this.tokens) {
      if (record.parent === token) {
        this.tokens.delete(childToken);
        removed.push(childToken);
      }
    }
    for (const listener of this.revokeListeners) {
      for (const item of removed) {
        try { listener(item); } catch { /* 接收方不能拦住撤销 */ }
      }
    }
    return removed.length > 0;
  }

  authenticate(token) {
    const record = token && this.tokens.get(token);
    if (!record || !record.active) return null;
    if (record.parent) {
      const parent = this.tokens.get(record.parent);
      if (!parent || !parent.active || parent.scope !== 'agent-process') return null;
    }
    return { agent: record.agent, scope: record.scope };
  }

  originatingAgent(token) {
    const record = token && this.tokens.get(token);
    if (!record || !record.active) return null;
    if (record.scope === 'agent-process') return record.agent;
    if (record.scope !== 'crew-delegation' || !record.parent) return null;
    const parent = this.tokens.get(record.parent);
    if (!parent || !parent.active || parent.scope !== 'agent-process') return null;
    return parent.agent;
  }
}

function scopedRoute(req) {
  const method = String(req.method || '').toUpperCase();
  const rawPath = req.originalUrl || req.url || req.path || '';
  const requestPath = new URL(rawPath, 'http://localhost').pathname;
  return SCOPED_ROUTES.find(route => route.method === method && route.path.test(requestPath)) || null;
}

function bindScopedIdentity(req, res, route, agent, token, scope) {
  if (route.headerIdentity) {
    const claimed = req.headers && req.headers['x-mousecrew-agent'];
    if (typeof claimed !== 'string' || claimed.trim() !== agent) {
      res.status(route.mismatchStatus || 403).json({ error: 'agent identity does not match token' });
      return false;
    }
  }
  if (route.bodyIdentity) {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) req.body = {};
    const claimed = req.body[route.bodyIdentity];
    if (claimed !== undefined && claimed !== null && String(claimed).trim() !== agent) {
      res.status(403).json({ error: 'agent identity does not match token' });
      return false;
    }
    req.body[route.bodyIdentity] = agent;
  }
  if (route.ownerAssignment && req.body && req.body.field === 'owner'
      && String(req.body.value || '').trim() !== agent) {
    res.status(403).json({ error: 'agent identity does not match token' });
    return false;
  }
  req.mousecrewAuth = { kind: 'scoped', agent, token, scope };
  req.mousecrewAgent = agent;
  return true;
}

const PHONE_FORBIDDEN_ROUTES = Object.freeze([
  { path: /^\/api\/mouse-bodies(?:\/|$)/ },
  { path: /^\/api\/mouse-copy(?:\/|$)/ },
  { path: /^\/api\/mouse-files(?:\/|$)/ },
  { path: /^\/api\/agent\/[^/]+\/relay-handoff$/ },
  { method: 'POST', path: /^\/api\/archive-move\/export$/ },
  { method: 'POST', path: /^\/api\/archive-move\/import$/ },
  { method: 'POST', path: /^\/api\/archive-move\/commit$/ },
  { method: 'POST', path: /^\/api\/archive-move\/matches$/ },
  { method: 'POST', path: /^\/api\/memory-move\/(?:export|commit)$/ },
  { method: 'POST', path: /^\/api\/home-move\/(?:board|group|custody)\/[^/]+$/ },
  { method: 'POST', path: /^\/api\/agent\/[^/]+\/memory\/move$/ },
  { method: 'PUT', path: /^\/api\/home-group\/settings$/ },
  { path: /^\/api\/projects\/folder-scan$/ },
  { path: /^\/api\/phone\/codes$/ },
  { path: /^\/api\/phone\/phones(?:\/|$)/ },
  { path: /^\/api\/login(?:\/|$)/ },
  { path: /^\/api\/services(?:\/|$)/ },
  { path: /^\/api\/memory\/vector-settings$/ },
  { path: /^\/api\/mcp\/external(?:\/|$)/ },
  { path: /^\/api\/voice(?:\/|$)/ },
  { path: /^\/api\/worktree-sweep$/ },
  { path: /^\/api\/main-agent\/worktree-sweep$/ },
  { path: /^\/api\/quota\/codex\/reset-credit$/ },
  { path: /^\/api\/agents\/[^/]+\/env$/ },
  { method: 'PUT', path: /^\/api\/profile\/(?:name|avatar)$/ },
  { method: 'PUT', path: /^\/api\/workspaces\/[^/]+\/docs\/[^/]+$/ },
  { method: 'DELETE', path: /^\/api\/workspaces\/[^/]+\/docs\/[^/]+$/ },
  { method: 'POST', path: /^\/api\/workspaces\/[^/]+\/docs-sync\/resolve$/ },
  { method: 'POST', path: /^\/api\/workspaces\/[^/]+\/hooks\/claude\/move$/ },
  { path: /^\/api\/main-agent\/(?:brains|workspaces\/[^/]+\/brain|side-windows|main-windows|reports\/[^/]+\/done)$/ },
  { path: /^\/api\/main-agent\/workspaces\/[^/]+\/fallback$/ },
  { path: /^\/api\/main-agent\/delivery-flow$/ },
  { path: /^\/api\/user-notifications$/ },
  { path: /^\/mcp(?:\/|$)/ },
  { method: 'POST', path: /^\/api\/agent\/[^/]+\/shell$/ },
]);

const PHONE_ALLOWED_ROUTES = Object.freeze([
  { method: 'GET', path: /^\/api\/login\/models$/ },
]);

function expressPath(req) {
  const path = (parseurl.original(req)?.pathname || '').toLowerCase();
  return path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
}

const PHONE_WORKSPACE_ROUTES = Object.freeze([
  { method: 'PUT', path: /^\/api\/profile\/(?:name|avatar)$/ },
  { method: 'PUT', path: /^\/api\/workspaces\/[^/]+\/docs\/[^/]+$/ },
  { method: 'DELETE', path: /^\/api\/workspaces\/[^/]+\/docs\/[^/]+$/ },
  { method: 'GET', path: /^\/api\/main-agent\/brains$/ },
  { method: 'GET', path: /^\/api\/main-agent\/workspaces\/[^/]+\/fallback$/ },
  { method: 'PUT', path: /^\/api\/main-agent\/workspaces\/[^/]+\/fallback$/ },
]);

function phonePathForbidden(req, workspaceSettings = false) {
  const method = String(req.method || '').toUpperCase();
  const requestPath = expressPath(req);
  const rawPath = req.originalUrl || req.url || req.path || '';
  if (method === 'GET'
      && rawPath.startsWith('/')
      && !rawPath.includes('#')
      && PHONE_ALLOWED_ROUTES.some(route =>
        route.method === method && route.path.test(requestPath))) return false;
  if (workspaceSettings && PHONE_WORKSPACE_ROUTES.some(route =>
    route.method === method && route.path.test(requestPath))) return false;
  return PHONE_FORBIDDEN_ROUTES.some(route =>
    (!route.method || route.method === method) && route.path.test(requestPath));
}

function authenticatedAgent(req) {
  return req.mousecrewAgent || req.get('X-Mousecrew-Agent');
}

/**
 * @param {object} opts { tokenFile, loadToken, logbook } — loadToken is for tests, so they never
 *   need a real 0600 file on disk.
 * @returns {(req,res,label?) => boolean} true when allowed; on refusal it has ALREADY
 *   written 401, so the caller just returns.
 */
function createRequireToken({ tokenFile, loadToken, logbook, scopedTokens, phoneKeys, deviceKeys, link, privateFiles } = {}) {
  const say = createSay({ logbook, kind: 'auth' });
  const load = loadToken || (() => readTokenFile(tokenFile, privateFiles));

  function authenticateScoped(req, res, scoped, presented, label) {
    const route = scopedRoute(req);
    if (isApiV1(req) || !route || (route.processOnly && scoped.scope !== 'agent-process')) {
      say('warn', `403 ${label} scoped=${fingerprint(presented)}`);
      res.status(403).json({ error: 'forbidden' });
      return false;
    }
    const allowed = bindScopedIdentity(req, res, route, scoped.agent, presented, scoped.scope);
    if (allowed) req.mousecrewOriginatingAgent = scopedTokens.originatingAgent(presented);
    return allowed;
  }

  return function requireToken(req, res, label = '') {
    let expected;
    try {
      expected = load();
    } catch (e) {
      say('error', `cannot read token (${e.message}) -> refusing ${label}`);
      res.status(401).json({ error: 'unauthorized' });
      return false;
    }
    const presented = parseBearer(req.headers && req.headers.authorization);
    if (!tokenMatches(presented, expected)) {
      const scoped = scopedTokens && scopedTokens.authenticate(presented);
      if (scoped) return authenticateScoped(req, res, scoped, presented, label);
      const phone = phoneKeys && phoneKeys.authenticate(presented);
      if (phone) {
        if (!isApiV1(req) || phonePathForbidden(req, true)) {
          say('warn', `403 ${label} phone=${phone.id} name=${phone.name}`);
          res.status(403).json({ error: 'forbidden' });
          return false;
        }
        req.mousecrewAuth = { kind: 'phone', phoneId: phone.id };
        req.phoneId = phone.id;
        phoneKeys.trackConnection(phone.id, res);
        return true;
      }
      const device = deviceKeys && deviceKeys.authenticate(presented);
      if (device) {
        if (isApiV1(req) || !deviceKeyAllowed(String(req.method || '').toUpperCase(), expressPath(req))) {
          say('warn', `403 ${label} device=${device.id} name=${device.name}`);
          res.status(403).json({ error: 'forbidden' });
          return false;
        }
        req.mousecrewAuth = { kind: 'device', deviceKeyId: device.id };
        deviceKeys.trackConnection(device.id, res);
        return true;
      }
      const view = deviceKeys?.authenticateView?.(presented);
      if (view) {
        if (isApiV1(req) || phonePathForbidden(req)) {
          say('warn', `403 ${label} device=${view.id}`);
          res.status(403).json({ error: 'forbidden' });
          return false;
        }
        req.mousecrewAuth = { kind: 'phone', phoneId: view.id };
        req.phoneId = view.id;
        deviceKeys.trackConnection(view.id, res);
        return true;
      }
      if (link?.authenticateMember(presented)) {
        if (isApiV1(req) || phonePathForbidden(req)) {
          say('warn', `403 ${label} linked-device`);
          res.status(403).json({ error: 'forbidden' });
          return false;
        }
        req.mousecrewAuth = { kind: 'phone', phoneId: 'linked-main' };
        req.phoneId = 'linked-main';
        link.trackConnection(res);
        return true;
      }
      // Log a fingerprint, never the value.
      say('warn', `401 ${label} presented=${fingerprint(presented) || 'none'}`);
      res.status(401).json({ error: 'unauthorized' });
      return false;
    }
    if (isApiV1(req)) {
      res.status(403).json({ error: 'forbidden' });
      return false;
    }
    req.mousecrewAuth = { kind: 'server' };
    return true;
  };
}

module.exports = {
  ScopedTokenRegistry, authenticatedAgent, createRequireToken, readTokenFile, readTokenSnapshot, parseBearer,
  tokenMatches, fingerprint, scopedRoute, phonePathForbidden,
};
