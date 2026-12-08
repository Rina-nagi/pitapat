const { createReadStream } = require('node:fs');
const { Writable } = require('node:stream');
const { pipeline } = require('node:stream/promises');

const COMMAND_MS = 20_000;
const IDLE_MS = 60_000;
const OUTPUT_LIMIT = 128 * 1024;
const LOCK_READY = 'installer-lock=held';
const LOCK_BUSY = 79;
const RECEIVE_READY = 'installer-receive=ready';
const BULK_OPTIONS = ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-o', 'ControlMaster=no', '-o', 'ControlPath=none'];

function collect(stream, overflow, onText) {
  let chunks = [];
  let size = 0;
  stream.on('data', (value) => {
    if (!chunks) return;
    const chunk = Buffer.from(value);
    size += chunk.length;
    if (size > OUTPUT_LIMIT) {
      chunks = null;
      overflow();
      return;
    }
    chunks.push(chunk);
    onText?.(chunk);
  });
  return () => chunks ? Buffer.concat(chunks).toString('utf8') : '';
}

function waitForLine(line) {
  let seen;
  const accepted = new Promise(resolve => { seen = resolve; });
  let text = '';
  const onText = (chunk) => {
    text += chunk.toString('utf8');
    const lines = text.split('\n');
    lines.pop();
    if (lines.includes(line)) seen(true);
  };
  return { accepted, onText };
}

function observe(child, stop, onText) {
  let failure;
  let finished = false;
  const interrupt = (reason) => {
    if (finished || failure) return;
    failure = reason;
    stop();
  };
  const overflow = () => interrupt(new Error('远处命令的输出太长。'));
  const stdout = collect(child.stdout, overflow, onText);
  const stderr = collect(child.stderr, overflow);
  child.stdin?.on('error', () => {});
  const done = new Promise(resolve => {
    const finish = result => {
      finished = true;
      resolve(result);
    };
    child.once('error', () => finish({ code: null, error: failure ?? new Error('远处命令没有启动。') }));
    child.once('close', code => finish({ code, stdout: stdout(), stderr: stderr(), error: failure }));
  });
  return { done, interrupt, finished: () => finished };
}

function installResult(result) {
  if (result.error) throw result.error;
  return result;
}

class SshInstallSession {
  static lockReady = LOCK_READY;
  static lockBusy = LOCK_BUSY;
  static receiveReady = RECEIVE_READY;

  constructor(transport, signal, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
    this.transport = transport;
    this.signal = signal;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
  }

  _start(command, input, onText, args = this.transport.args) {
    this.signal.throwIfAborted();
    const { executable, environmentPath, spawn, terminate } = this.transport;
    const child = spawn(executable, [...args, command], {
      env: { ...process.env, PATH: environmentPath },
      shell: false,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const operation = observe(child, () => { void terminate(child); }, onText);
    const abort = () => operation.interrupt(this.signal.reason);
    this.signal.addEventListener('abort', abort, { once: true });
    if (this.signal.aborted) abort();
    const done = operation.done.finally(() => this.signal.removeEventListener('abort', abort));
    return { child, done, interrupt: operation.interrupt, finished: operation.finished };
  }

  _deadline(operation, ms, text) {
    const timer = this.setTimer(() => operation.interrupt(new Error(text)), ms);
    return () => this.clearTimer(timer);
  }

  async run(command, timeoutMs = COMMAND_MS) {
    const operation = this._start(command, false);
    const clear = this._deadline(operation, timeoutMs, '远处命令等太久没有完成。');
    try {
      return installResult(await operation.done);
    } finally {
      clear();
    }
  }

  async lock(command, onLost) {
    const ready = waitForLine(LOCK_READY);
    const operation = this._start(command, true, ready.onText);
    const clear = this._deadline(operation, COMMAND_MS, '没等到远处机器确认安装锁。');
    try {
      const held = await Promise.race([ready.accepted, operation.done.then(() => false)]);
      if (!held || operation.finished()) {
        const result = installResult(await operation.done);
        if (result.code === LOCK_BUSY) return null;
        throw new Error('远处机器没能打开安装锁。');
      }
      let releasing = false;
      void operation.done.then(() => { if (!releasing && !this.signal.aborted) onLost(); });
      return {
        release: async () => {
          releasing = true;
          operation.child.stdin.end();
          const stop = this._deadline(operation, COMMAND_MS, '远处机器未确认释放安装锁。');
          try { await operation.done; } finally { stop(); }
        },
      };
    } finally {
      clear();
    }
  }

  async send(command, file, onBytes) {
    const ready = waitForLine(RECEIVE_READY);
    const operation = this._start(command, true, ready.onText, [...BULK_OPTIONS, '--', this.transport.target]);
    let transferred = 0;
    let clear = this._deadline(operation, IDLE_MS, '向远处送包超过 60 秒没有进度。');
    const stdin = operation.child.stdin;
    const output = new Writable({
      write: (chunk, _encoding, next) => {
        stdin.write(chunk, (error) => {
          if (error) return next(error);
          clear();
          clear = this._deadline(operation, IDLE_MS, '向远处送包超过 60 秒没有进度。');
          transferred += chunk.length;
          onBytes(transferred);
          next();
        });
      },
      final: next => stdin.end(next),
    });
    void operation.done.then(() => { if (!output.writableFinished) output.destroy(); });
    try {
      try {
        if (!await Promise.race([ready.accepted, operation.done.then(() => false)])) throw new Error('远处没有开始接收。');
        await pipeline(createReadStream(file), output);
      } catch {
        operation.interrupt(new Error('送包中断，远处的安装没有继续。'));
        const result = installResult(await operation.done);
        if (result.code === 0) throw new Error('包还没有送完。');
      }
      return installResult(await operation.done);
    } finally {
      clear();
    }
  }
}

module.exports = SshInstallSession;
