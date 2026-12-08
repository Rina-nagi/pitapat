import { pathToFileURL } from 'node:url';

const FLAG = 'mousecrew-external-memory';
// 生产由后台给 5000；单测给几十毫秒。
const DEFAULT_TIMEOUT = 5000;
const TIMEOUT = Symbol('timeout');

// 工作区里那份外部记忆库扩展的边界：只交给它 pi.on('before_agent_start', …)（别的接口都不给，
// pi 给的事件和 ctx 原样转交），只收回 message（systemPrompt 丢掉）。载入失败、或某一句没在
// 限时内回来，都只是这一轮不塞、照常聊、记一行——⛔ 不让它拖住窗口起来。
// 限时只管等它这一轮的回包：它自己要是在同步算东西卡住，这扇窗照样卡住。
export default function externalMemory(pi) {
  pi.registerFlag(FLAG, {
    description: 'JSON with the workspace extension file and the per-round timeout',
    type: 'string',
  });

  let handler = null;
  let failure = null;
  let started = null;
  let timeoutMs = DEFAULT_TIMEOUT;

  function options() {
    const raw = pi.getFlag(FLAG);
    if (typeof raw !== 'string') throw new Error(`--${FLAG} is required`);
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      value = null;
    }
    return value && typeof value === 'object' ? value : {};
  }

  function start() {
    started ??= (async () => {
      let value;
      try {
        value = options();
      } catch (error) {
        failure = '没有收到工作区扩展的路径';
        return;
      }
      if (Number.isFinite(value.timeoutMs) && value.timeoutMs > 0) timeoutMs = value.timeoutMs;
      if (typeof value.file !== 'string' || !value.file) {
        failure = typeof value.reason === 'string' && value.reason ? value.reason : '没有给 pi-extension.mjs 的路径';
        return;
      }
      // 先登记到一个临时的筐里，初始化整套跑完才换正式那只手：工作区那份先挂事件、
      // 后面再抛错，也什么都不留（生死表：失败不注册、不注入）。
      // 初始化要 await 它，跟每一轮同一个限时；超时或 reject 之后晚来的 on 一律不认。
      let candidate = null;
      let done = false;
      const register = (name, callback) => {
        if (done) return;
        if (name === 'before_agent_start' && typeof callback === 'function') candidate = callback;
      };
      let timer;
      try {
        const workspace = await import(pathToFileURL(value.file).href);
        if (typeof workspace.default !== 'function') {
          failure = '工作区的 pi-extension.mjs 没导出函数';
          done = true;
          return;
        }
        const expiry = new Promise((resolve) => {
          timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
        });
        let settled;
        try {
          settled = await Promise.race([Promise.resolve().then(() => workspace.default({ on: register })), expiry]);
        } finally {
          clearTimeout(timer);
          done = true;
        }
        if (settled === TIMEOUT) {
          failure = '工作区的 pi-extension.mjs 初始化没在限时内回来';
          return;
        }
        if (!candidate) {
          failure = '工作区的 pi-extension.mjs 没挂 before_agent_start';
          return;
        }
        handler = candidate;
      } catch {
        done = true;
        failure = '工作区的 pi-extension.mjs 载入失败';
      }
    })();
    return started;
  }

  pi.on('session_start', (_event, ctx) => start().then(() => {
    if (failure) ctx.ui.notify(`外部记忆库：${failure}，这一轮照常聊。`, 'warning');
  }));

  pi.on('before_agent_start', async (event, ctx) => {
    await start();
    if (!handler) return undefined;
    let timer;
    const expiry = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), timeoutMs);
    });
    const call = Promise.resolve().then(() => handler(event, ctx)).catch(() => TIMEOUT);
    let result;
    try {
      result = await Promise.race([call, expiry]);
    } finally {
      clearTimeout(timer);
    }
    if (result === TIMEOUT) {
      ctx.ui.notify('外部记忆库：这一轮没在限时内回来，跳过了，照常聊。', 'warning');
      return undefined;
    }
    const message = result && typeof result === 'object' ? result.message : null;
    return message ? { message } : undefined;
  });
}