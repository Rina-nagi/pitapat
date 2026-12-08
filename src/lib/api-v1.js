const fs = require('node:fs');
const path = require('node:path');
const parseurl = require('parseurl');

const API_VERSIONS = Object.freeze(['v1']);
const ROUTES_FILE = path.join(__dirname, 'api-v1-routes.tsv');
const API_V1 = Symbol('api-v1');
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const SIMPLE_FLAGS = new Set(['keyed', 'by-query', 'binary', 'empty', 'stream']);
const FIELD = '[A-Za-z_][A-Za-z0-9_]*(?:\\[\\])?(?:\\.[A-Za-z_][A-Za-z0-9_]*(?:\\[\\])?)*';
const FLAG_FIELD = new RegExp(`^(?:strip=${FIELD}(?:,${FIELD})*|id-any=${FIELD}|paged=[A-Za-z_][A-Za-z0-9_]*)$`);

function fail(file, line, message) {
  throw new Error(`${file}:${line}: ${message}`);
}

function readRoutes(file = ROUTES_FILE) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch { fail(file, 1, 'cannot read api v1 routes'); }
  const lines = text.replace(/\r?\n$/, '').split(/\r?\n/);
  if (lines.shift() !== 'method\tpath\tdescription\tflags') fail(file, 1, 'invalid api v1 header');
  if (!lines.length) fail(file, 1, 'api v1 routes are empty');
  const seen = new Set();
  return lines.map((line, index) => {
    const number = index + 2;
    const columns = line.split('\t');
    if (columns.length !== 4) fail(file, number, 'expected four columns');
    const [method, route, description, flags] = columns;
    if (!METHODS.has(method) || !/^\/api(?:\/(?:[A-Za-z0-9_-]+|:[A-Za-z_][A-Za-z0-9_]*))+$/.test(route)
        || !description.trim()) fail(file, number, 'invalid method, path or description');
    const tags = flags ? flags.split(' ') : [];
    if (tags.some(tag => !SIMPLE_FLAGS.has(tag) && !FLAG_FIELD.test(tag))) fail(file, number, 'unknown api v1 flag');
    const key = `${method} ${route}`;
    if (seen.has(key)) fail(file, number, 'duplicate api v1 route');
    seen.add(key);
    return { method, path: route, description, flags: tags, line: number };
  });
}

function isApiV1(req) {
  return req[API_V1] === true;
}

function routePattern(route) {
  const segments = route.split('/').map(segment => segment.startsWith(':') ? '[^/]+'
    : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${segments.join('/')}\/?$`, 'i');
}

function stripSeat(seat, fields) {
  for (const field of fields) {
    const parts = field.split('.');
    let target = seat;
    for (const part of parts.slice(0, -1)) target = target?.[part];
    if (target) delete target[parts.at(-1)];
  }
}

// A `paged=<field>` row answers a limit/cursor read with `{ <field>: [...], nextCursor }`.
function pagedField(row, search) {
  const tag = row.flags.find(flag => flag.startsWith('paged='));
  const params = new URLSearchParams(search || '');
  return tag && (params.has('limit') || params.has('cursor')) ? tag.slice('paged='.length) : null;
}

function stripResponse(res, row, search) {
  const fields = row.flags.find(flag => flag.startsWith('strip='));
  if (!fields) return;
  const paths = fields.slice('strip='.length).split(',');
  const json = res.json;
  res.json = function (body) {
    if (this.statusCode < 200 || this.statusCode >= 300) return json.call(this, body);
    const copy = structuredClone(body);
    const paged = pagedField(row, search);
    const seats = paged ? copy[paged] || [] : row.flags.includes('keyed') ? Object.values(copy) : [copy];
    for (const seat of seats) stripSeat(seat, paths);
    return json.call(this, copy);
  };
}

function createApiV1(file, observeResponse) {
  const byMethod = new Map();
  for (const row of readRoutes(file)) {
    const routes = byMethod.get(row.method) || [];
    routes.push({ ...row, pattern: routePattern(row.path) });
    byMethod.set(row.method, routes);
  }
  return function apiV1(req, res, next) {
    const parsed = parseurl.original(req);
    const pathname = parsed?.pathname || '';
    if (!/^\/api\/v1(?:\/|$)/i.test(pathname)) {
      if (observeResponse) {
        const row = byMethod.get(req.method)?.find(route => route.pattern.test(pathname));
        if (row) observeResponse(req, res, row);
      }
      return next();
    }
    const internalPath = pathname.replace(/^\/api\/v1/i, '/api');
    const row = byMethod.get(req.method)?.find(route => route.pattern.test(internalPath));
    if (!row) {
      return res.status(404).json({ error: 'not in api v1' });
    }
    Object.defineProperty(req, API_V1, { value: true });
    req.url = internalPath + (parsed.search || '');
    req.originalUrl = req.url;
    if (observeResponse) observeResponse(req, res, row);
    stripResponse(res, row, parsed.search);
    return next();
  };
}

module.exports = { API_VERSIONS, ROUTES_FILE, readRoutes, createApiV1, isApiV1, pagedField };
