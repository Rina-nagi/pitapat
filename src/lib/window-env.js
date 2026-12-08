'use strict';

const NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;
const NAME_PATTERN_SOURCE = '^[A-Z_][A-Z0-9_]*$';
const NAME_MAX_LENGTH = 64;
const VALUE_MAX_LENGTH = 4096;
const ENTRY_MAX = 50;
const RESERVED_PREFIXES = Object.freeze(['MOUSECREW_']);
const RESERVED_NAMES = Object.freeze([
  'PI_MCP_CONFIG_MODE',
  'PI_CODING_AGENT_DIR',
  'ELECTRON_RUN_AS_NODE',
  'CLAUDE_CONFIG_DIR',
  'HOME',
]);

function reservedReason(name) {
  if (RESERVED_PREFIXES.some(prefix => name.startsWith(prefix))) return '由壳子内部使用';
  if (name === 'CLAUDE_CONFIG_DIR') return '请使用现成的「Claude 配置目录」设置';
  if (RESERVED_NAMES.includes(name)) return '由壳子或运行器管理';
  return null;
}

function validateWindowEnv(env) {
  if (env === undefined) return null;
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    return '环境变量必须是名字到字符串值的对象。';
  }
  const entries = Object.entries(env);
  if (entries.length > ENTRY_MAX) return `环境变量最多 ${ENTRY_MAX} 项。`;
  for (const [name, value] of entries) {
    if (name.length > NAME_MAX_LENGTH) {
      return `环境变量名 ${name} 最长 ${NAME_MAX_LENGTH} 个字符。`;
    }
    if (!NAME_PATTERN.test(name)) {
      return `环境变量名 ${name} 只许大写字母、数字和下划线，且不能以数字开头。`;
    }
    const reason = reservedReason(name);
    if (reason) return `环境变量名 ${name} 不能填写：${reason}。`;
    if (typeof value !== 'string') return `环境变量 ${name} 的值必须是字符串。`;
    if (value.includes('\0')) return `环境变量 ${name} 的值不能包含空字符。`;
    if (value.length > VALUE_MAX_LENGTH) {
      return `环境变量 ${name} 的值最长 ${VALUE_MAX_LENGTH} 个字符。`;
    }
  }
  return null;
}

function windowEnvRules() {
  return {
    namePattern: NAME_PATTERN_SOURCE,
    nameMaxLength: NAME_MAX_LENGTH,
    valueMaxLength: VALUE_MAX_LENGTH,
    maxEntries: ENTRY_MAX,
    reservedPrefixes: [...RESERVED_PREFIXES],
    reservedNames: [...RESERVED_NAMES],
  };
}

function sameWindowEnv(left = {}, right = {}) {
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  return leftEntries.length === rightEntries.length
    && leftEntries.every(([name, value]) => right[name] === value);
}

function mergeWindowEnvironment(base, user, connection) {
  if (process.platform !== 'win32') return { ...base, ...user, ...connection };
  const entries = new Map();
  for (const layer of [base, user, connection]) {
    for (const [name, value] of Object.entries(layer || {})) {
      entries.set(name.toUpperCase(), [name, value]);
    }
  }
  return Object.fromEntries(entries.values());
}

function windowChildEnvironment(cfg, connectionEnv) {
  return mergeWindowEnvironment(process.env, cfg?.env, connectionEnv);
}

function windowEnvironmentValue(environment, name) {
  if (process.platform !== 'win32') return environment[name];
  return Object.entries(environment).find(([key]) => key.toUpperCase() === name.toUpperCase())?.[1];
}

module.exports = {
  mergeWindowEnvironment, windowChildEnvironment, windowEnvironmentValue,
  sameWindowEnv, validateWindowEnv, windowEnvRules,
};
