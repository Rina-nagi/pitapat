function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function ServePortState(config, port, targetPort) {
  const atPort = value => Object.entries(value.Web || {}).filter(([key]) => key.endsWith(`:${port}`));
  for (const child of Object.values(config.Foreground || {})) {
    if (!isRecord(child) || child.TCP?.[port] || atPort(child).length) return 'foreign';
  }
  const tcp = config.TCP?.[port], web = atPort(config);
  if (!tcp && !web.length) return 'free';
  if (!isRecord(tcp) || tcp.HTTPS !== true || Object.keys(tcp).length !== 1 || web.length !== 1) return 'foreign';
  const [[host, value]] = web;
  const handlers = value?.Handlers, handler = handlers?.['/'];
  if (config.AllowFunnel?.[host] || !isRecord(handlers) || Object.keys(handlers).length !== 1
      || !isRecord(handler) || Object.keys(handler).length !== 1) return 'foreign';
  const target = `http://127.0.0.1:${targetPort}`;
  return targetPort !== null && (handler.Proxy === target || handler.Proxy === target + '/') ? 'ours' : 'foreign';
}

module.exports = ServePortState;
