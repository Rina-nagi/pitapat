const { phonePathForbidden } = require('../src/lib/require-token');

const MODES = [
  ['standalone', {}],
  ['mousecrew', { homeBridge: { kind: 'mousecrew', privateUrl: 'http://127.0.0.1:1' } }],
  ['external', { homeBridge: { kind: 'external', privateUrl: 'http://127.0.0.1:1' } }],
];

const EXCEPTIONS = [
  { mode: 'external', key: 'POST /api/asks/:id/dismiss', reason: 'external 家桥只注册 reply/close，且接家桥时不挂本地 asks 路由' },
];

function routesOf(stack, found = new Set()) {
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      for (const route of paths) {
        for (const method of Object.keys(layer.route.methods)) found.add(`${method.toUpperCase()} ${route}`);
      }
    } else if (Array.isArray(layer.handle?.stack)) routesOf(layer.handle.stack, found);
  }
  return found;
}

function phoneErrors(rows) {
  return rows.filter(row => phonePathForbidden({ method: row.method,
    originalUrl: row.path.replace(/:\w+/g, 'probe'),
  }, true)).map(row => `line ${row.line}: phone forbidden: ${row.method} ${row.path}`);
}

function routeErrors(rows, routes, mode, exceptions = EXCEPTIONS) {
  const errors = [];
  for (const row of rows) {
    const key = `${row.method} ${row.path}`;
    const exception = exceptions.find(entry => entry.mode === mode && entry.key === key);
    if (routes.has(key)) {
      if (exception) errors.push(`line ${row.line}: expired exception (${mode}): ${key}`);
    } else if (!exception) errors.push(`line ${row.line}: unregistered (${mode}): ${key}`);
  }
  for (const entry of exceptions.filter(entry => entry.mode === mode)) {
    if (!entry.reason.trim()) errors.push(`exception needs a reason: ${entry.key}`);
    if (!rows.some(row => `${row.method} ${row.path}` === entry.key)) errors.push(`stale exception: ${entry.key}`);
  }
  return errors;
}

module.exports = { EXCEPTIONS, MODES, routesOf, phoneErrors, routeErrors };
