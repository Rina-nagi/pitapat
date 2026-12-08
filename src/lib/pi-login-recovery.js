'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { APP_PI_ENV, packageDirectoryForCommand } = require('./PiPackage');
const expandTilde = require('./expand-tilde');
const { windowChildEnvironment, windowEnvironmentValue } = require('./window-env');

const APP_RELOGIN = '登录失效了，请到电脑端这台设备的「模型登录」页重新登录 ChatGPT / Codex。';

const PROVIDERS = Object.freeze({
  'openai-codex': Object.freeze({
    matches(message) {
      return /^Your authentication token has expired\. Please try refreshing it\.?$/i
        .test(String(message || '').trim());
    },
    reloginMessage(cfg) {
      const directory = loginDirectory(cfg);
      if (usesAppLogin(cfg, directory)) return APP_RELOGIN;
      const command = commandFor(cfg).join(' ');
      return `登录失效了，请在这台电脑的终端里用这扇窗口的 pi 命令重新登录 ChatGPT / Codex（登录目录：${directory}；命令：${command}）。`;
    },
    forceArgs(expires, now) {
      const validity = Math.max(1, Math.ceil(expires - now + 1));
      return [
        'auth', 'print-bearer-token', '--provider', 'openai-codex',
        '--min-expiry', `${validity}ms`,
      ];
    },
  }),
});

const refreshing = new Map();
const piModules = new Map();

function appLoginDirectory() {
  const configured = process.env[APP_PI_ENV.authDir];
  if (typeof configured !== 'string' || !configured.trim()) return null;
  return path.resolve(configured);
}

function usesAppLogin(cfg, directory) {
  const appDirectory = appLoginDirectory();
  if (appDirectory) {
    return process.platform === 'win32'
      ? directory.toLowerCase() === appDirectory.toLowerCase()
      : directory === appDirectory;
  }
  const env = cfg?.pi?.env || {};
  return windowEnvironmentValue(env, 'ELECTRON_RUN_AS_NODE') === '1'
    && !!windowEnvironmentValue(env, 'PI_CODING_AGENT_DIR');
}

function descriptorFor(provider) {
  return PROVIDERS[provider] || null;
}

function supports(cfg) {
  return cfg?.runner === 'pi' && !!descriptorFor(cfg.pi?.provider);
}

function windowEnv(cfg) {
  return windowChildEnvironment(cfg, cfg?.pi?.env);
}

function windowCwd(cfg) {
  return cfg?.workDir || process.cwd();
}

function loginDirectory(cfg) {
  const env = windowEnv(cfg);
  const home = windowEnvironmentValue(env, 'HOME') || os.homedir();
  const configured = windowEnvironmentValue(env, 'PI_CODING_AGENT_DIR');
  if (typeof configured === 'string' && configured.trim()) {
    return path.resolve(windowCwd(cfg), expandTilde(configured, home));
  }
  return path.resolve(windowCwd(cfg), home, '.pi', 'agent');
}

function commandFor(cfg) {
  const configured = cfg?.pi?.command;
  if (Array.isArray(configured) && configured.length) return configured;
  return ['pi'];
}

async function runPi(cfg, args, runCommand) {
  const [command, ...prefix] = commandFor(cfg);
  return runCommand(command, [...prefix, ...args], {
    cwd: windowCwd(cfg),
    env: windowEnv(cfg),
    timeout: 30_000,
    maxBuffer: 64 * 1024,
  });
}

async function loadPi(cfg) {
  const env = windowEnv(cfg);
  const directory = packageDirectoryForCommand(
    commandFor(cfg), windowEnvironmentValue(env, 'PATH'), fs, windowCwd(cfg),
  );
  if (!directory) return null;
  const entry = path.join(directory, 'dist', 'index.js');
  let loaded = piModules.get(entry);
  if (!loaded) {
    loaded = import(pathToFileURL(entry).href).catch(error => {
      piModules.delete(entry);
      throw error;
    });
    piModules.set(entry, loaded);
  }
  return loaded;
}

async function readStoredCredential(cfg, provider) {
  const pi = await loadPi(cfg);
  if (typeof pi?.readStoredCredential !== 'function') return null;
  const credential = pi.readStoredCredential(provider, path.join(loginDirectory(cfg), 'auth.json'));
  return credential?.type === 'oauth' ? credential : null;
}

async function refresh(provider, descriptor, cfg, runCommand, readCredential) {
  let before;
  try {
    before = await readCredential(cfg, provider);
  } catch {
    return false;
  }
  if (!before || !Number.isFinite(before.expires)) return false;
  const args = descriptor.forceArgs(before.expires, Date.now());
  try {
    await runPi(cfg, args, runCommand);
  } catch {
    return false;
  }
  let after;
  try {
    after = await readCredential(cfg, provider);
  } catch {
    return false;
  }
  return !!after && (after.expires !== before.expires || after.access !== before.access);
}

function refreshOnce(key, task) {
  const pending = refreshing.get(key);
  if (pending) return pending;
  const run = (async () => {
    try {
      return await task();
    } finally {
      refreshing.delete(key);
    }
  })();
  refreshing.set(key, run);
  return run;
}

function handlerFor(cfg, runCommand, readCredential = readStoredCredential) {
  if (!supports(cfg)) return null;
  const descriptor = descriptorFor(cfg.pi.provider);
  const key = `${cfg.pi.provider}\u0000${loginDirectory(cfg)}`;
  return ({ message }) => {
    if (!descriptor.matches(message)) return null;
    const reloginMessage = descriptor.reloginMessage(cfg);
    return {
      message: reloginMessage,
      done: refreshOnce(key, () => refresh(
        cfg.pi.provider, descriptor, cfg, runCommand, readCredential,
      )).then(ok => ({ ok, message: reloginMessage })),
    };
  };
}

function matches(cfg, message) {
  const descriptor = supports(cfg) ? descriptorFor(cfg.pi.provider) : null;
  return !!descriptor && descriptor.matches(message);
}

async function forceRefreshLogin({
  cfg, provider, runCommand, readCredential = readStoredCredential,
}) {
  const descriptor = descriptorFor(provider);
  if (!descriptor) return { ok: false, message: null };
  const key = `${provider}\u0000${loginDirectory(cfg)}`;
  const ok = await refreshOnce(key, () => refresh(
    provider, descriptor, cfg, runCommand, readCredential,
  ));
  return { ok, message: descriptor.reloginMessage(cfg) };
}

module.exports = {
  PROVIDERS,
  descriptorFor,
  forceRefreshLogin,
  handlerFor,
  loginDirectory,
  matches,
  supports,
};