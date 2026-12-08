function withoutWindowAccess(env) {
  if (env === null || typeof env !== 'object') throw new TypeError('environment must be an object');
  const result = { ...env };
  for (const key of Object.keys(result)) {
    const name = key.toUpperCase();
    if (['MOUSECREW_CONFIG', 'MOUSECREW_TOKEN', 'MOUSECREW_URL', 'PI_MCP_CONFIG_MODE'].includes(name)
        || name.startsWith('MOUSECREW_RECALL_')) delete result[key];
  }
  return result;
}

module.exports = withoutWindowAccess;
