const fs = require('fs');

function readMention(config, result, key) {
  if (config[key] === undefined) return;
  if (typeof config[key] !== 'string' || !config[key].trim()
      || config[key].length > 64 || /[@\0\r\n]/.test(config[key])) {
    throw new Error(`home-bridge.json ${key} must be a non-empty name of at most 64 characters without @ or line breaks`);
  }
  result[key] = config[key].trim();
}

function readReplyHints(config, result) {
  if (config.replyHints === undefined) return;
  const hints = config.replyHints;
  if (!hints || typeof hints !== 'object' || Array.isArray(hints)
      || Object.keys(hints).some(key => !['dm', 'group', 'notGroupTurn'].includes(key))) {
    throw new Error('home-bridge.json replyHints must contain only dm, group, and notGroupTurn');
  }
  for (const [key, value] of Object.entries(hints)) {
    if (typeof value !== 'string' || !value.trim() || value.length > 300 || /[\0\r\n\u2028\u2029]/.test(value)) {
      throw new Error(`home-bridge.json replyHints.${key} must be a non-empty single-line string of at most 300 characters`);
    }
  }
  result.replyHints = hints;
}

function readOrigins(config, result) {
  for (const key of ['privateUrl', 'publicUrl']) {
    try {
      const url = new URL(config[key]);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
          || url.search || url.hash || url.pathname !== '/') throw new Error();
      result[key] = url.origin;
    } catch { throw new Error(`home-bridge.json ${key} must be an HTTP(S) origin without credentials`); }
  }
}

function readGroup(config, result) {
  if (config.group === undefined) return;
  const group = config.group;
  if (!group || typeof group !== 'object' || Array.isArray(group)
      || Object.keys(group).some(key => !['room', 'name', 'members'].includes(key))) {
    throw new Error('home-bridge.json group must contain only room, name, and members');
  }
  for (const key of ['room', 'name']) {
    if (typeof group[key] !== 'string' || !group[key].trim() || group[key].length > 200
        || /[\0\r\n]/.test(group[key])) {
      throw new Error(`home-bridge.json group.${key} must be a non-empty single-line string of at most 200 characters`);
    }
  }
  if (!Array.isArray(group.members) || group.members.length > 200
      || group.members.some(name => typeof name !== 'string' || !name.trim()
        || name.length > 64 || /[\0\r\n@]/.test(name))) {
    throw new Error('home-bridge.json group.members must be an array of at most 200 non-empty names, each at most 64 characters without @ or line breaks');
  }
  result.group = group;
}

function readHomeBridge(file, resolveTokenFile) {
  let config;
  try { config = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('home-bridge.json is unreadable or invalid JSON');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)
      || Object.keys(config).some(key => !['privateUrl', 'publicUrl', 'tokenFile', 'senderNames', 'orderPrefixes', 'humanField', 'mainAgentMention', 'humanMention', 'group', 'kind', 'replyHints'].includes(key))) {
    throw new Error('home-bridge.json accepts only privateUrl, publicUrl, tokenFile, senderNames, orderPrefixes, humanField, mainAgentMention, humanMention, group, kind, and replyHints');
  }
  const result = {};
  readOrigins(config, result);
  if (typeof config.tokenFile !== 'string' || !config.tokenFile.trim() || /[\0\r\n]/.test(config.tokenFile)) {
    throw new Error('home-bridge.json tokenFile must be a non-empty file path');
  }
  result.tokenFile = resolveTokenFile(config.tokenFile);
  if (config.senderNames !== undefined) {
    if (!config.senderNames || typeof config.senderNames !== 'object' || Array.isArray(config.senderNames)
        || Object.values(config.senderNames).some(value => typeof value !== 'string')) {
      throw new Error('home-bridge.json senderNames must map string ids to string names');
    }
    result.senderNames = config.senderNames;
  }
  if (config.orderPrefixes !== undefined) {
    if (!Array.isArray(config.orderPrefixes)
        || config.orderPrefixes.some(prefix => typeof prefix !== 'string' || !/^[A-Z]{2,8}$/.test(prefix))) {
      throw new Error('home-bridge.json orderPrefixes must be an array of uppercase alphabetic prefixes, length 2 to 8');
    }
    result.orderPrefixes = config.orderPrefixes;
  }
  if (config.humanField !== undefined) {
    if (typeof config.humanField !== 'string' || !/^[a-z_]+$/.test(config.humanField)) {
      throw new Error('home-bridge.json humanField must contain only lowercase letters and underscores');
    }
    result.humanField = config.humanField;
  }
  readMention(config, result, 'mainAgentMention');
  readMention(config, result, 'humanMention');
  readReplyHints(config, result);
  readGroup(config, result);
  if (config.kind !== undefined && config.kind !== 'mousecrew') {
    throw new Error('home-bridge.json kind must be "mousecrew" or left out');
  }
  result.kind = config.kind === 'mousecrew' ? 'mousecrew' : 'external';
  return result;
}

module.exports = { readHomeBridge };
