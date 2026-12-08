const runCommand = require('./run-command');
const { forceRefreshLogin } = require('./pi-login-recovery');
const { windowChildEnvironment } = require('./window-env');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const outboundRequest = require('./outbound-request');

const ENDPOINT = 'https://chatgpt.com/backend-api/codex/responses';
const MODEL = 'gpt-5.5';
const SIZES = new Set(['auto', '1024x1024', '1536x1024', '1024x1536']);
const PNG_MAGIC = Buffer.from('89504e470d0a1a0a', 'hex');
const LOGIN_MESSAGE = 'Image generation requires signing in to a ChatGPT / Codex subscription.';

function publicError(message, { status = null, code = null } = {}) {
  const error = new Error(message);
  error.publicMessage = message;
  error.publicStatus = status;
  error.publicCode = code;
  return error;
}

function redact(value, secrets) {
  let text = String(value || '');
  for (const secret of secrets) {
    if (secret) text = text.split(secret).join('[redacted]');
  }
  return text;
}

function responseError(text, status, secrets) {
  let detail = String(text || '').trim();
  try {
    const parsed = JSON.parse(detail);
    detail = parsed?.error?.message || parsed?.error || detail;
  } catch { /* plain provider response */ }
  detail = Array.from(redact(detail, secrets).trim()).slice(0, 500).join('');
  return publicError(
    `Image generation failed (status ${status}): ${detail || 'provider request failed'}`,
    { status, code: 'IMAGE_PROVIDER_ERROR' },
  );
}

function parseStream(text, secrets, status) {
  let image = null;
  let revisedPrompt = null;
  for (const block of text.replace(/\r\n/g, '\n').split(/\n\n+/)) {
    const data = block.split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.slice(5).trimStart())
      .join('\n');
    if (!data || data === '[DONE]') continue;
    let event;
    try { event = JSON.parse(data); } catch { continue; }
    if (event.type === 'response.output_item.done'
        && event.item?.type === 'image_generation_call') {
      image = event.item.result;
      revisedPrompt = typeof event.item.revised_prompt === 'string'
        ? event.item.revised_prompt
        : null;
    }
    if (event.type === 'response.failed' || event.type === 'error') {
      const message = event.error?.message || event.response?.error?.message || 'provider stream failed';
      throw publicError(`Image generation stream failed: ${redact(message, secrets)}`, {
        status, code: 'IMAGE_STREAM_FAILED',
      });
    }
  }
  if (typeof image !== 'string' || !image) {
    throw publicError('Image generation stream ended without an image.', {
      status, code: 'IMAGE_STREAM_MISSING',
    });
  }
  return { image, revisedPrompt };
}

function decodePng(encoded, status) {
  if (encoded.length % 4 !== 0
      || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw publicError('Image generation returned invalid base64 image data.', {
      status, code: 'IMAGE_BASE64_INVALID',
    });
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 24 || !bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
      || bytes.toString('ascii', 12, 16) !== 'IHDR') {
    throw publicError('Image generation returned invalid PNG data.', {
      status, code: 'IMAGE_PNG_INVALID',
    });
  }
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (!width || !height) {
    throw publicError('Image generation returned invalid PNG dimensions.', {
      status, code: 'IMAGE_PNG_DIMENSIONS_INVALID',
    });
  }
  return { bytes, width, height };
}

function shortName(prompt) {
  const name = prompt.normalize('NFKD').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '');
  return name || 'image';
}

class ImageGeneration {
  constructor({ manager, fetch, runCommand: run = runCommand, readCredential,
    now = () => new Date(), randomUUID = crypto.randomUUID, timeoutMs = 120_000 }) {
    this.manager = manager;
    this.fetch = fetch;
    this.runCommand = run;
    this.readCredential = readCredential;
    this.now = now;
    this.randomUUID = randomUUID;
    this.timeoutMs = timeoutMs;
  }

  _caller(agent) {
    const caller = this.manager.get(agent);
    if (!caller || caller.transport !== 'local' || !caller.workDir) {
      throw publicError('Image generation caller is not a configured local window.');
    }
    return caller;
  }

  _authContext() {
    return this.manager.list().find((agent) => (
      agent.transport === 'local'
      && agent.pi
      && Array.isArray(agent.pi.command)
      && agent.pi.command.length > 0
      && typeof agent.pi.env?.PI_CODING_AGENT_DIR === 'string'
      && agent.pi.env.PI_CODING_AGENT_DIR
    )) || null;
  }

  async _pi(context, args) {
    const [command, ...prefix] = context.pi.command;
    return this.runCommand(command, [...prefix, ...args], {
      cwd: context.workDir || process.cwd(),
      env: windowChildEnvironment(context, context.pi.env),
      encoding: 'utf8', timeout: 30_000, maxBuffer: 64 * 1024,
    });
  }

  async _token(context) {
    try {
      const result = await this._pi(context, [
        'auth', 'print-bearer-token', '--provider', 'openai-codex', '--min-expiry', '5m',
      ]);
      const token = String(result.stdout || '').trim();
      const parts = token.split('.');
      if (parts.length !== 3) throw new Error('invalid token');
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
      const accountId = payload?.['https://api.openai.com/auth']?.chatgpt_account_id;
      if (typeof accountId !== 'string' || !accountId) throw new Error('missing account id');
      return { token, accountId };
    } catch {
      throw publicError(LOGIN_MESSAGE);
    }
  }

  async _refresh(context) {
    try {
      const refreshed = await forceRefreshLogin({
        cfg: context,
        provider: 'openai-codex',
        runCommand: this.runCommand,
        readCredential: this.readCredential,
      });
      if (!refreshed.ok) throw new Error('refresh failed');
      return await this._token(context);
    } catch {
      throw publicError('Image generation failed (status 401): Please sign in to ChatGPT / Codex again.');
    }
  }

  _body(prompt, size) {
    return {
      model: MODEL,
      store: false,
      stream: true,
      instructions: 'Generate exactly one image for the user.',
      input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }],
      tools: [{ type: 'image_generation', quality: 'low', size, output_format: 'png' }],
      tool_choice: 'required',
      parallel_tool_calls: false,
    };
  }

  async _request(credentials, body) {
    let reply;
    try {
      reply = await outboundRequest({
        fetch: this.fetch,
        url: ENDPOINT,
        method: 'POST',
        headers: {
          Authorization: `Bearer ${credentials.token}`,
          'chatgpt-account-id': credentials.accountId,
          originator: 'pi',
          'User-Agent': `pi (${os.platform()} ${os.release()}; ${os.arch()})`,
          'OpenAI-Beta': 'responses=experimental',
          accept: 'text/event-stream',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
        timeoutMs: this.timeoutMs,
      });
      return { status: reply.status, ok: reply.ok, headers: reply.headers, text: await reply.text() };
    } catch (error) {
      if (error.code === 'timeout') {
        throw publicError(`Image generation timed out after ${Math.round(this.timeoutMs / 1000)} seconds.`);
      }
      throw publicError(`Image generation request failed: ${redact(error.cause?.message || error.message, [credentials.token])}`);
    } finally {
      await reply?.close();
    }
  }

  _write(caller, prompt, bytes) {
    let workspace;
    try { workspace = fs.realpathSync(caller.workDir); } catch {
      throw publicError('Image generation workspace is unavailable.');
    }
    const directory = path.join(workspace, 'generated-images');
    try {
      let stat;
      try { stat = fs.lstatSync(directory); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) {
        throw new Error('generated-images must be a plain directory inside the workspace');
      }
      if (!stat) fs.mkdirSync(directory, { mode: 0o700 });
      if (fs.realpathSync(directory) !== directory) {
        throw new Error('generated-images must stay inside the workspace');
      }
      const stamp = this.now().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
      const target = path.join(
        directory, `${shortName(prompt)}-${stamp}-${this.randomUUID().slice(0, 8)}.png`,
      );
      fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
      return target;
    } catch (error) {
      throw publicError(`Image generation could not save the PNG: ${error.message}`);
    }
  }

  async generate(agent, { prompt, size = '1024x1024' } = {}) {
    const caller = this._caller(agent);
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 12_000) {
      throw publicError('Image prompt must be a non-empty string of at most 12000 characters.');
    }
    if (!SIZES.has(size)) {
      throw publicError('Image size must be auto, 1024x1024, 1536x1024, or 1024x1536.');
    }
    const context = this._authContext();
    if (!context) throw publicError(LOGIN_MESSAGE);

    const body = this._body(prompt.trim(), size);
    let credentials = await this._token(context);
    let result = await this._request(credentials, body);
    const secrets = [credentials.token];
    if (result.status === 401) {
      credentials = await this._refresh(context);
      secrets.push(credentials.token);
      result = await this._request(credentials, body);
    }
    if (result.status === 401) {
      throw publicError('Image generation failed (status 401): Please sign in to ChatGPT / Codex again.');
    }
    if (!result.ok) {
      throw responseError(result.text, result.status, secrets);
    }

    const parsed = parseStream(result.text, secrets, result.status);
    const png = decodePng(parsed.image, result.status);
    return {
      path: this._write(caller, prompt, png.bytes),
      revised_prompt: parsed.revisedPrompt === null
        ? null
        : redact(parsed.revisedPrompt, secrets),
      size: `${png.width}x${png.height}`,
      quotaUsedPercent: result.headers.get('x-codex-primary-used-percent'),
    };
  }
}

module.exports = ImageGeneration;
