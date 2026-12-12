'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const KimiCu = require('./KimiCu');
const { windowChildEnvironment, windowEnvironmentValue } = require('./window-env');
const {
  NAME_MAX, isObject, nameKey, validateName, checkedExternalUrl, validateSecretMap,
} = require('./external-mcp-entry');
const { MAX_ENTRIES, entryProblem } = require('./ExternalMcpStore');

const SOURCE_RUNNERS = new Set(['claude', 'pi']);
const VARIABLE = /\$\{([^}]+)\}/g;

function label(value) {
  return JSON.stringify(String(value).slice(0, 40));
}

function isSource(cfg) {
  return !!cfg && cfg.transport === 'local' && SOURCE_RUNNERS.has(cfg.runner) && cfg.localMcp !== false
    && typeof cfg.workspace === 'string' && !!cfg.workspace
    && typeof cfg.workDir === 'string' && !!cfg.workDir;
}

function bySourceOrder(left, right) {
  return left.workspace.localeCompare(right.workspace) || String(left.id).localeCompare(String(right.id));
}

function claudeConfigFile(cfg) {
  if (cfg.claudeHomeExplicit || process.env.CLAUDE_CONFIG_DIR) return path.join(cfg.claudeHome, '.claude.json');
  return path.join(path.dirname(cfg.claudeHome), '.claude.json');
}

// JSON.parse 的报错会带一截原文，配置里的 key 可能就在那截里：只报错误码或种类。
function unreadableReason(error) {
  if (error.code) return error.code;
  return error instanceof SyntaxError ? 'JSON 格式不对' : '最外层不是对象';
}

function readConfig(file, cache, problems) {
  if (cache.has(file)) return cache.get(file);
  let value = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!isObject(parsed)) throw new TypeError('root');
    value = parsed;
  } catch (error) {
    if (error.code !== 'ENOENT') problems.push(`读不了 ${file}（${unreadableReason(error)}），跳过这一份`);
  }
  cache.set(file, value);
  return value;
}

function projectEntry(userConfig, workDir) {
  if (!isObject(userConfig.projects)) return {};
  const resolved = path.resolve(workDir);
  let canonical;
  try { canonical = fs.realpathSync(resolved); } catch { canonical = resolved; }
  const entry = userConfig.projects[canonical] || userConfig.projects[resolved];
  return isObject(entry) ? entry : {};
}

function nameList(value) {
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter(item => typeof item === 'string') : [];
}

function windowServers(cfg, cache, problems) {
  const home = typeof cfg.claudeHome === 'string' && cfg.claudeHome ? cfg.claudeHome : null;
  const user = home ? readConfig(claudeConfigFile(cfg), cache, problems) : {};
  const project = readConfig(path.join(cfg.workDir, '.mcp.json'), cache, problems);
  const local = projectEntry(user, cfg.workDir);
  const settings = [
    ...(home ? [path.join(home, 'settings.json')] : []),
    path.join(cfg.workDir, '.claude', 'settings.json'),
    path.join(cfg.workDir, '.claude', 'settings.local.json'),
  ].map(file => readConfig(file, cache, problems));
  const disabled = new Set(nameList(local.disabledMcpServers));
  const rejected = new Set([local, ...settings].flatMap(config => nameList(config.disabledMcpjsonServers)));
  const servers = new Map();
  for (const [scope, config] of [['user', user], ['project', project], ['local', local]]) {
    if (!isObject(config.mcpServers)) continue;
    for (const [name, raw] of Object.entries(config.mcpServers)) servers.set(name, { raw, scope });
  }
  return [...servers].map(([name, { raw, scope }]) => {
    if (disabled.has(name)) return [name, raw, 'Claude Code 里这个工作区停用了它'];
    if (scope === 'project' && rejected.has(name)) return [name, raw, 'Claude Code 里拒用了工作区 .mcp.json 里的它'];
    return [name, raw, null];
  });
}

function expand(value, environment, missing) {
  return value.replace(VARIABLE, (whole, body) => {
    const split = body.indexOf(':-');
    const name = split < 0 ? body : body.slice(0, split);
    const found = windowEnvironmentValue(environment, name);
    if (found !== undefined) return found;
    if (split >= 0) return body.slice(split + 2);
    missing.add(name);
    return whole;
  });
}

function expandedMap(value, kind, environment, missing) {
  if (!isObject(value)) return { problem: validateSecretMap(value, kind) };
  return { map: Object.fromEntries(Object.entries(value).map(([name, item]) => (
    [name, typeof item === 'string' ? expand(item, environment, missing) : item]
  ))) };
}

function commandEntry(raw, environment, missing) {
  if (typeof raw.command !== 'string') return '没有启动命令';
  const args = raw.args ?? [];
  if (!Array.isArray(args) || args.some(arg => typeof arg !== 'string')) return '参数不是字符串列表';
  const env = expandedMap(raw.env ?? {}, 'env', environment, missing);
  if (env.problem) return env.problem;
  const command = expand(raw.command, environment, missing);
  if (command.includes('\0')) return '命令里有空字符';
  const expandedArgs = args.map(arg => expand(arg, environment, missing));
  return { type: 'command', command, args: expandedArgs, env: env.map, url: '', headers: {} };
}

function urlEntry(raw, environment, missing) {
  if (typeof raw.url !== 'string') return '没有网址';
  const url = checkedExternalUrl(expand(raw.url, environment, missing));
  if (!url) return '网址用不了（只收 https，或本机的 http）';
  const headers = expandedMap(raw.headers ?? {}, 'headers', environment, missing);
  if (headers.problem) return headers.problem;
  return { type: 'url', command: '', args: [], env: {}, url, headers: headers.map };
}

function definitionOf(name, raw, environment, kimiCu) {
  if (!isObject(raw)) return { skip: '定义不是对象' };
  if (nameKey(name) === 'kimi-cu' || kimiCu.matches(raw.command)) {
    return { skip: '是 Kimi Computer Use，归它自己的开关' };
  }
  const nameProblem = validateName(name, []);
  if (nameProblem) return { skip: nameProblem };
  const missing = new Set();
  const type = raw.type ?? 'stdio';
  let entry;
  if (type === 'stdio') entry = commandEntry(raw, environment, missing);
  else if (type === 'http' || type === 'sse') entry = urlEntry(raw, environment, missing);
  else return { skip: `连法 ${label(type)} 装不下` };
  return typeof entry === 'string' ? { skip: entry } : { entry, missing };
}

function signatureOf(entry) {
  const sorted = map => Object.keys(map).sort().map(key => [key, map[key]]);
  return JSON.stringify([entry.type, entry.command, entry.args, sorted(entry.env), entry.url, sorted(entry.headers)]);
}

function noteOnce(notes, name, text) {
  notes.set(`${name}\0${text}`, [name, text]);
}

function collect(windows, kimiCu) {
  const cache = new Map();
  const problems = [];
  const groups = [];
  const skipped = new Map();
  for (const cfg of windows.filter(isSource).sort(bySourceOrder)) {
    const environment = windowChildEnvironment(cfg);
    for (const [name, raw, off] of windowServers(cfg, cache, problems)) {
      const result = off ? { skip: off } : definitionOf(name, raw, environment, kimiCu);
      if (result.skip) {
        noteOnce(skipped, name, result.skip);
        continue;
      }
      const signature = signatureOf(result.entry);
      let group = groups.find(item => nameKey(item.name) === nameKey(name) && item.signature === signature);
      if (!group) groups.push(group = { name, signature, entry: result.entry, workspaceIds: new Set(), missing: new Set() });
      group.workspaceIds.add(cfg.workspace);
      for (const variable of result.missing) group.missing.add(variable);
    }
  }
  return { groups, skipped, problems };
}

function derivedName(base, order) {
  if (order === 1) return base;
  const suffix = `-${order}`;
  return `${base.slice(0, NAME_MAX - suffix.length)}${suffix}`;
}

function freeName(base, taken) {
  let order = 1;
  while (taken.has(nameKey(derivedName(base, order)))) order += 1;
  return derivedName(base, order);
}

function plan(groups, existing, skipped) {
  const listed = new Set(existing.map(entry => nameKey(entry.name)));
  const taken = new Set(listed);
  const added = [];
  for (const group of groups) {
    if (listed.has(nameKey(group.name))) {
      noteOnce(skipped, group.name, '清单里已经有同名的一项，留着清单那项');
      continue;
    }
    const name = freeName(group.name, taken);
    if (existing.length + added.length >= MAX_ENTRIES) {
      noteOnce(skipped, name, '清单满了');
      continue;
    }
    const entry = { id: crypto.randomUUID(), name, enabled: true, workspaceIds: [...group.workspaceIds], ...group.entry };
    const problem = entryProblem(entry, [...existing, ...added.map(item => item.entry)]);
    if (problem) {
      noteOnce(skipped, group.name, problem);
      continue;
    }
    taken.add(nameKey(name));
    added.push({ group, entry });
  }
  return added;
}

function report(say, found, added) {
  for (const problem of found.problems) say('warn', `从 Claude Code 导入 MCP：${problem}`);
  for (const [name, reason] of found.skipped.values()) {
    say('warn', `从 Claude Code 导入 MCP 时跳过 ${label(name)}：${reason}`);
  }
  for (const { group, entry } of added) {
    for (const variable of group.missing) {
      say('warn', `从 Claude Code 导入的 MCP ${label(entry.name)} 里 \${${variable.slice(0, 40)}} 没有值，照原样存`);
    }
  }
  say('info', `从 Claude Code 导入 MCP：导进 ${added.length} 个，跳过 ${found.skipped.size} 个`);
}

function importClaudeCodeMcp({ store, windows = [], kimiCu = new KimiCu(), say = () => {} } = {}) {
  const snapshot = store.read();
  if (snapshot.error) {
    say('warn', '外部 MCP 清单文件读不了：这次不从 Claude Code 导入，下次起后台再试');
    return null;
  }
  if (snapshot.claudeCodeImport) return null;
  try {
    const found = collect(windows, kimiCu);
    const added = plan(found.groups, snapshot.entries, found.skipped);
    store.update(entries => [...entries, ...added.map(item => item.entry)], {
      claudeCodeImport: { count: added.length, seen: false },
    });
    report(say, found, added);
    return { count: added.length };
  } catch (error) {
    say('warn', `从 Claude Code 导入 MCP 没成（${error.code || error.name}）：下次起后台再试`);
    return null;
  }
}

module.exports = { importClaudeCodeMcp };
