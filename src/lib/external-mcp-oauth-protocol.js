'use strict';

const sdk = require('@modelcontextprotocol/sdk/client/auth.js');
const { OAuthError } = require('@modelcontextprotocol/sdk/server/auth/errors.js');
const outboundRequest = require('./outbound-request');
const { checkedExternalUrl } = require('./external-mcp-entry');
const { client_id: CLIENT_ID, ...clientMetadata } = require('../oauth-site/oauth/client.json');

function authError(reason) {
  return Object.assign(new Error(reason), { code: 'external_mcp_authorization_failed' });
}

function isAuthorizationRejected(error) {
  return [400, 401].includes(error.httpStatus) && error instanceof OAuthError
    && !['server_error', 'temporarily_unavailable', 'too_many_requests'].includes(error.errorCode);
}

function safeUrl(value) {
  if (!checkedExternalUrl(String(value))) throw authError('授权服务的地址不安全，只支持 HTTPS 或本机 HTTP。');
  return String(value);
}

function fetchFor(signal) {
  return async (url, options = {}) => {
    const response = await outboundRequest({
      url: safeUrl(url), method: options.method || 'GET', headers: options.headers,
      body: options.body, redirect: 'manual', timeoutMs: 10_000, maxBytes: 1024 * 1024,
      signal: signal && options.signal ? AbortSignal.any([signal, options.signal]) : signal || options.signal,
    });
    const text = await response.text();
    return new Response([204, 205, 304].includes(response.status) ? null : text, {
      status: response.status, headers: response.headers,
    });
  };
}

function redirectUri(port) {
  const url = new URL(clientMetadata.redirect_uris[0]);
  url.port = String(port);
  return url.href;
}

async function discover(url, signal, resourceMetadataUrl) {
  const metadataUrl = resourceMetadataUrl ? new URL(safeUrl(resourceMetadataUrl)) : undefined;
  const info = await sdk.discoverOAuthServerInfo(safeUrl(url), { resourceMetadataUrl: metadataUrl, fetchFn: fetchFor(signal) });
  if (!info.resourceMetadata || !info.authorizationServerMetadata) {
    throw authError('对方没有提供可用的浏览器授权说明。');
  }
  const metadata = info.authorizationServerMetadata;
  safeUrl(info.authorizationServerUrl);
  safeUrl(metadata.authorization_endpoint);
  safeUrl(metadata.token_endpoint);
  return {
    url: info.authorizationServerUrl, metadata, resourceMetadataUrl: metadataUrl?.href,
    resource: info.resourceMetadata.resource,
    scope: info.resourceMetadata.scopes_supported?.join(' '),
  };
}

async function clientFor(server, redirect, signal) {
  if (server.metadata.client_id_metadata_document_supported === true) return { client_id: CLIENT_ID };
  if (!server.metadata.registration_endpoint) {
    throw authError('对方既不支持客户端说明网址，也没有自动登记入口，暂时不能在浏览器里授权。');
  }
  safeUrl(server.metadata.registration_endpoint);
  return sdk.registerClient(server.url, {
    metadata: server.metadata, clientMetadata: { ...clientMetadata, redirect_uris: [redirect] },
    scope: server.scope, fetchFn: fetchFor(signal),
  });
}

function start(server, clientInformation, redirect, state) {
  return sdk.startAuthorization(server.url, {
    metadata: server.metadata, clientInformation, redirectUrl: redirect,
    state, resource: server.resource, scope: server.scope,
  });
}

function tokenOptions(credentials, signal) {
  return {
    metadata: credentials.server.metadata, clientInformation: credentials.clientInformation,
    resource: credentials.server.resource, fetchFn: fetchFor(signal),
  };
}

function exchange(credentials, code, verifier, redirect, signal) {
  return sdk.exchangeAuthorization(credentials.server.url, {
    ...tokenOptions(credentials, signal), authorizationCode: code, codeVerifier: verifier, redirectUri: redirect,
  });
}

async function refresh(credentials, signal) {
  const options = tokenOptions(credentials, signal);
  let httpStatus;
  try {
    return await sdk.refreshAuthorization(credentials.server.url, {
      ...options, refreshToken: credentials.tokens.refresh_token,
      fetchFn: async (url, init) => {
        const response = await options.fetchFn(url, init);
        httpStatus = response.status;
        return response;
      },
    });
  } catch (error) {
    throw Object.assign(error, { httpStatus });
  }
}

function withTokens(credentials, tokens) {
  if (tokens.token_type.toLowerCase() !== 'bearer') throw authError('对方返回的令牌类型不支持。');
  return {
    ...credentials, tokens, invalid: false,
    expiresAt: tokens.expires_in === undefined ? null : Date.now() + tokens.expires_in * 1000,
  };
}

module.exports = {
  CLIENT_ID, clientMetadata, authError, isAuthorizationRejected, redirectUri, discover, clientFor, start, exchange, refresh, withTokens,
  challenge: sdk.extractWWWAuthenticateParams,
};
