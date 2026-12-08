const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

class AvatarImageConverter {
  constructor({ platform = process.platform, temporaryRoot = os.tmpdir(), executable = '/usr/bin/sips', timeoutMs = 30_000 } = {}) {
    this.platform = platform;
    this.temporaryRoot = temporaryRoot;
    this.executable = executable;
    this.timeoutMs = timeoutMs;
  }

  async convert(bytes, maxEdge) {
    if (!(bytes instanceof Uint8Array || bytes instanceof ArrayBuffer) || !bytes.byteLength || bytes.byteLength > 50 * 1024 * 1024
        || !Number.isInteger(maxEdge) || maxEdge < 1 || maxEdge > 8192) {
      return { ok: false, error: { code: 'avatar_invalid_input', message: '图片数据不符合要求，请换一张试试。' } };
    }
    if (this.platform !== 'darwin') {
      return { ok: false, error: { code: 'avatar_format_unsupported', message: '这台电脑读不了这种图片，先转成 JPG 或 PNG 再试。' } };
    }
    try {
      return { ok: true, value: await this.convertBytes(bytes, maxEdge) };
    } catch {
      return { ok: false, error: { code: 'avatar_unreadable', message: '这张图片读不了，换一张试试。' } };
    }
  }

  async convertBytes(bytes, maxEdge) {
    const controller = new AbortController(), { signal } = controller;
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let directory;
    try {
      directory = await fs.mkdtemp(path.join(this.temporaryRoot, 'mousecrew-avatar-'));
      signal.throwIfAborted();
      const input = path.join(directory, 'input'), output = path.join(directory, 'image.png');
      await fs.writeFile(input, new Uint8Array(bytes), { signal });
      // Resampling corrupt HEIC directly can succeed with an all-black image; validate by full PNG conversion first.
      await this.run(['-s', 'format', 'png', input, '--out', output], signal);
      let png = await fs.readFile(output, { signal });
      if (Math.max(png.readUInt32BE(16), png.readUInt32BE(20)) > maxEdge) {
        await this.run(['-Z', String(maxEdge), output, '--out', output], signal);
        png = await fs.readFile(output, { signal });
      }
      signal.throwIfAborted();
      return png;
    } finally {
      clearTimeout(timer);
      if (directory) await fs.rm(directory, { recursive: true, force: true });
    }
  }

  run(args, signal) {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
      const child = spawn(this.executable, args, { stdio: 'ignore' });
      const abort = () => child.kill('SIGKILL');
      signal.addEventListener('abort', abort, { once: true });
      let failure;
      child.once('error', error => { failure = error; });
      child.once('close', code => {
        signal.removeEventListener('abort', abort);
        if (failure || signal.aborted || code !== 0) reject(new Error('image conversion failed'));
        else resolve();
      });
    });
  }
}

module.exports = AvatarImageConverter;
