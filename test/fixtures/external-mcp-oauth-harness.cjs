'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const express = require('express');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { fixture, call, connect } = require('./external-mcp-harness.cjs');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function oauthServer(t, {
  cimd = true, dcr = false, unsafeEndpoint = false,
  metadataPath = '/.well-known/oauth-protected-resource/mcp', challenge = true,
} = {}) {
  const seen = { requests: [], registrations: [], exchanges: [], refreshes: [], authorizations: [], mcp: [] };
  const state = {
    access: null, refresh: null, serial: 0, refuseRefresh: false, refuseExchange: false,
    holdExchange: null, holdRefresh: null, hold401: null, deniedAccess: new Set(), refreshResponse: null,
  };
  const codes = new Map();
  const app = express();
  app.use(express.json());
  app.use(express.urlencoded({ extended: false }));
  app.use((req, _res, next) => {
    seen.requests.push({ method: req.method, path: req.path });
    next();
  });
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const resource = { resource: `${base}/mcp`, authorization_servers: [base], scopes_supported: ['tools'] };
  const metadata = {
    issuer: base, authorization_endpoint: unsafeEndpoint ? 'http://unsafe.example/authorize' : `${base}/authorize`,
    token_endpoint: `${base}/token`, response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'], client_id_metadata_document_supported: cimd,
    ...(dcr ? { registration_endpoint: `${base}/register` } : {}),
  };
  app.get(metadataPath, (_req, res) => res.json(resource));
  if (metadataPath === '/.well-known/oauth-protected-resource/mcp') {
    app.get('/.well-known/oauth-protected-resource', (_req, res) => res.json(resource));
  }
  app.get('/.well-known/oauth-authorization-server', (_req, res) => res.json(metadata));
  app.post('/register', (req, res) => {
    seen.registrations.push(req.body);
    res.json({ ...req.body, client_id: `registered-${seen.registrations.length}`, client_secret: 'fixture-client-secret-private' });
  });
  app.get('/authorize', (req, res) => {
    seen.authorizations.push(req.query);
    const code = `fixture-code-${crypto.randomUUID()}`;
    codes.set(code, req.query);
    const redirect = new URL(req.query.redirect_uri);
    redirect.searchParams.set('state', req.query.state);
    redirect.searchParams.set('code', code);
    res.redirect(302, redirect.href);
  });
  const issue = () => {
    state.serial++;
    state.access = `fixture-access-private-${state.serial}`;
    state.refresh = `fixture-refresh-private-${state.serial}`;
    return { access_token: state.access, refresh_token: state.refresh, token_type: 'Bearer', expires_in: 120 };
  };
  app.post('/token', async (req, res) => {
    if (req.body.grant_type === 'authorization_code') {
      seen.exchanges.push(req.body);
      if (state.holdExchange) {
        state.holdExchange.entered.resolve();
        await state.holdExchange.release.promise;
      }
      const request = codes.get(req.body.code);
      codes.delete(req.body.code);
      const challenge = crypto.createHash('sha256').update(req.body.code_verifier || '').digest('base64url');
      if (state.refuseExchange || !request || request.redirect_uri !== req.body.redirect_uri
        || request.client_id !== req.body.client_id || request.code_challenge !== challenge) {
        return res.status(400).json({ error: 'invalid_grant', error_description: `rejected ${req.body.code}` });
      }
      return res.json(issue());
    }
    seen.refreshes.push(req.body);
    if (state.holdRefresh) {
      state.holdRefresh.entered.resolve();
      await state.holdRefresh.release.promise;
    }
    if (state.refreshResponse) return res.status(state.refreshResponse.status).json(state.refreshResponse.body);
    if (state.refuseRefresh || req.body.refresh_token !== state.refresh) {
      return res.status(400).json({ error: 'invalid_grant', error_description: `rejected ${req.body.refresh_token}` });
    }
    return res.json(issue());
  });
  app.all('/mcp', async (req, res) => {
    seen.mcp.push({ method: req.method, authorization: req.headers.authorization, body: req.body });
    const unauthorized = !state.access || req.headers.authorization !== `Bearer ${state.access}`
      || state.deniedAccess.has(state.access);
    if (unauthorized) {
      if (state.hold401 && req.body?.params?.arguments?.text === 'late-401') {
        state.hold401.entered.resolve();
        await state.hold401.release.promise;
      }
      if (challenge) res.set('WWW-Authenticate', `Bearer resource_metadata="${base}${metadataPath}"`);
      return res.status(401).send('authorization required');
    }
    if (req.method !== 'POST') return res.status(405).end();
    const mcp = new Server({ name: 'oauth-mcp-fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [{ name: 'authorized_echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }],
    }));
    mcp.setRequestHandler(CallToolRequestSchema, async request => ({
      content: [{ type: 'text', text: request.params.arguments?.text || 'authorized' }],
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { transport.close(); mcp.close(); });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
    return undefined;
  });
  t.after(async () => {
    for (const hold of [state.holdExchange, state.holdRefresh, state.hold401]) hold?.release.resolve();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  return { base, url: `${base}/mcp`, seen, state, metadata, server };
}

async function oauthFixture(t, options) {
  const logs = [];
  const h = await fixture(t, { logbook: { append: row => logs.push(row) } });
  const remote = await oauthServer(t, options);
  const added = await call(h, 'POST', '/api/mcp/external', {
    name: 'authorized', type: 'url', url: remote.url, workspaceId: 'desk',
  });
  assert.equal(added.status, 200, added.text);
  h.id = added.json.entries[0].id;
  return Object.assign(h, { remote, logs });
}

const authPath = h => `/api/mcp/external/${h.id}/authorization`;

async function begin(h) {
  const result = await call(h, 'POST', authPath(h));
  assert.equal(result.status, 200, result.text);
  return result.json;
}

async function browserCode(authorization) {
  const response = await fetch(authorization.url, { redirect: 'manual' });
  assert.equal(response.status, 302);
  return new URL(response.headers.get('location'));
}

async function complete(h) {
  const started = await begin(h);
  const callback = await browserCode(started);
  const response = await fetch(callback);
  return { started, callback, response, text: await response.text() };
}

function hold() { return { entered: deferred(), release: deferred() }; }

module.exports = { oauthFixture, oauthServer, authPath, begin, browserCode, complete, hold, call, connect };
