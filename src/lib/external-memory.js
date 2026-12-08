'use strict';

// 外部记忆库这一手的两头：她发来一句话时判「接入完成」（两份文件里任何一份到了就关内置召回），
// 以及起 Pi 窗口那一刻算 `--mousecrew-external-memory` 的 JSON。两处都只问 external-memory-files
// 那一个门，不碰别的路径判断。
const fs = require('node:fs');
const path = require('node:path');
const { anyReady } = require('./external-memory-files');
const judgeMousecrewWritePath = require('../../kit/core/mousecrew-write/judgeMousecrewWritePath');
const { createSay } = require('./logbook');

const EXTENSION_FILE = 'pi-extension.mjs';
// 每轮限时：生产 5 秒；单测给几十毫秒。
const TIMEOUT_MS = 5000;
const REASONS = {
  missing: '工作区里没有 pi-extension.mjs',
  refused: '工作区里的 pi-extension.mjs 不是普通文件，或 .mousecrew / external-memory 是链接',
  unreadable: '工作区里的 pi-extension.mjs 读不了',
};

// 起 pi 那刻问一次：文件在不在、过不过门、能不能给。过了才给绝对路径，否则只说原因。
// 「能不能给」判在打开的那一刻：lstat 过了、真打开又拿到同一个对象的 fstat 才算，
// 打不开（EACCES 这类）或中间被换掉都不给。
function extensionAt(workDir) {
  const gate = judgeMousecrewWritePath(workDir, { levels: ['external-memory'] });
  if (!gate.ok) return { file: null, reason: gate.why === 'unreadable' ? REASONS.unreadable : REASONS.refused };
  const file = path.join(workDir, '.mousecrew', 'external-memory', EXTENSION_FILE);
  let fd;
  try {
    const before = fs.lstatSync(file);
    if (!before.isFile()) return { file: null, reason: REASONS.refused };
    fd = fs.openSync(file, 'r');
    const opened = fs.fstatSync(fd);
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) {
      return { file: null, reason: REASONS.refused };
    }
    return { file, reason: null };
  } catch (error) {
    return { file: null, reason: error.code === 'ENOENT' ? REASONS.missing : REASONS.unreadable };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function createExternalMemory({ switches, manager }) {
  const say = createSay({ logbook: manager.deps?.logbook || null, kind: 'external-memory' });

  // 走到召回之前判一次：只 lstat 两份看大小，⛔ 每句话读整份。
  // 写了名册当场换了这个工作区每扇窗的配置，紧接着的 prepare → scopeOf 读到的就是 recall false。
  function connect(runtime) {
    try {
      const cfg = runtime?.cfg;
      const external = cfg?.memory?.external;
      if (!external?.workDir || external.connectedAt || cfg.transport !== 'local') return;
      if (!anyReady(external.workDir)) return;
      const result = switches.write(cfg.workspace, {
        recall: false, external: { connectedAt: new Date().toISOString() },
      });
      if (!result.ok) {
        say('warn', `外部记忆库接通了，内置召回没关上（${result.error}）`);
        return;
      }
      say('info', '外部记忆库接到这个工作区了，内置召回从这一句起关掉。');
    } catch (error) {
      say('warn', `外部记忆库接通判定失败（${error?.code || 'error'}）`);
    }
  }

  return { connect };
}

// 起 Pi 窗口的参数：点过接入才给；文件在不在只在这一刻判。
function externalMemoryArgs(cfg) {
  const external = cfg?.memory?.external;
  if (!external?.workDir) return null;
  return JSON.stringify({ ...extensionAt(external.workDir), timeoutMs: TIMEOUT_MS });
}

module.exports = { createExternalMemory, externalMemoryArgs };