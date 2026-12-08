module.exports = function scrubProxyArgs(args) {
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return undefined; }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  return JSON.parse(JSON.stringify(args, (key, value) => (
    /header|authorization|token|secret|password|cookie|api[-_]?key/i.test(key) ? undefined : value
  )));
};
