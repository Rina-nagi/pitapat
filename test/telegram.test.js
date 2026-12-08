const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const DmAttachments = require('../src/lib/dm-attachments');
const TelegramConfig = require('../src/lib/telegram-config');
const TelegramBotBridge = require('../src/lib/telegram-bot-bridge');
const writeAppConfig = require('../desktop/main/writeAppConfig');
const assertPrivateFile = require('./assert-private-file');

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-telegram-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function response(result, ok = true) {
  return { ok, json: async () => ({ ok, result }) };
}

function binaryResponse(bytes, ok = true) {
  return { ok, arrayBuffer: async () => Buffer.from(bytes) };
}

function flush() {
  return new Promise(resolve => setImmediate(resolve));
}

function fakeTimers() {
  let now = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    setTimeoutImpl(fn, delay) {
      const id = nextId++;
      pending.set(id, { at: now + delay, fn });
      return id;
    },
    clearTimeoutImpl(id) { pending.delete(id); },
    advance(ms) {
      now += ms;
      for (;;) {
        const due = [...pending.entries()]
          .filter(([, timer]) => timer.at <= now)
          .sort((left, right) => left[1].at - right[1].at || left[0] - right[0]);
        if (!due.length) break;
        const [id, timer] = due[0];
        pending.delete(id);
        timer.fn();
      }
    },
    get size() { return pending.size; },
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function attachmentHarness(t, fileBodies = {}, { chatId = 42, downloadImpl = null } = {}) {
  const root = temp(t);
  const config = new TelegramConfig(path.join(root, 'telegram.json'));
  const token = '123456:album-secret-token';
  config.set('one', { token, username: 'album_bot', chatId, offset: null });
  const polls = [];
  const sent = [];
  const timers = fakeTimers();
  const fetchImpl = async (url, options) => {
    if (url.includes('/file/bot')) {
      const fileId = url.split('/').at(-1);
      if (downloadImpl) return binaryResponse(await downloadImpl(fileId));
      const value = fileBodies[fileId];
      if (value instanceof Error) throw value;
      return binaryResponse(value ?? Buffer.from(fileId));
    }
    const method = url.split('/').at(-1);
    if (method === 'getFile') {
      const { file_id: fileId } = JSON.parse(options.body);
      if (fileBodies[fileId] instanceof Error) throw fileBodies[fileId];
      return response({ file_path: `files/${fileId}` });
    }
    if (method === 'sendMessage') {
      sent.push(JSON.parse(options.body));
      return response({ message_id: sent.length });
    }
    if (method === 'getUpdates') {
      return new Promise((resolve) => {
        polls.push({ resolve, signal: options.signal });
        options.signal.addEventListener('abort', () => resolve(response([])), { once: true });
      });
    }
    throw new Error(`unexpected Telegram method ${method}`);
  };
  const bridge = new TelegramBotBridge({
    config, fetchImpl, isWindow: () => true, retryMs: 1,
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
  });
  t.after(() => bridge.destroy());
  bridge.start();
  async function deliver(updates) {
    while (!polls.length) await flush();
    polls.shift().resolve(response(updates));
    await flush();
    await flush();
  }
  return { bridge, config, polls, sent, timers, token, deliver };
}

function photo(updateId, fileId, mediaGroupId = undefined, caption = undefined, messageId = updateId) {
  return {
    update_id: updateId,
    message: {
      message_id: messageId,
      chat: { id: 42, type: 'private' },
      photo: [{ file_id: `${fileId}-small`, file_size: 1 }, { file_id: fileId, file_size: 9 }],
      ...(mediaGroupId === undefined ? {} : { media_group_id: mediaGroupId }),
      ...(caption === undefined ? {} : { caption }),
    },
  };
}

test('App config enables a sibling Telegram secret file while standalone stays disabled', (t) => {
  const root = temp(t);
  const configFile = path.join(root, 'config.json');
  const tokenFile = path.join(root, 'auth.json');
  const telegramFile = path.join(root, 'telegram.json');
  writeAppConfig({
    userData: root, configFile, tokenFile, telegramFile, port: 1234,
  });
  const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(config.telegramFile, telegramFile);
  assertPrivateFile(tokenFile, () => {
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
  });
  assert.equal(new TelegramConfig(null).available, false);
});

test('Telegram credentials, binding and offset persist atomically with owner-only permissions', (t) => {
  const file = path.join(temp(t), 'telegram.json');
  const config = new TelegramConfig(file);
  config.set('one', { token: 'secret-token', username: 'mouse_bot', chatId: 42, offset: 8 });
  assertPrivateFile(file, () => {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  });
  assert.deepEqual(new TelegramConfig(file).get('one'), {
    token: 'secret-token', username: 'mouse_bot', chatId: 42, offset: 8,
  });
  assert.equal(config.ownerOf('secret-token'), 'one');
  assert.equal(config.delete('one'), true);
  assert.equal(new TelegramConfig(file).get('one'), null);
});

test('Telegram bridge validates one bot per window, binds the first private chat and forwards text both ways', async (t) => {
  const config = new TelegramConfig(path.join(temp(t), 'telegram.json'));
  const polls = [];
  const sent = [];
  const fetchImpl = async (url, options) => {
    const method = url.split('/').at(-1);
    if (method === 'getMe') return response({ username: 'mouse_bot' });
    if (method === 'sendMessage') {
      sent.push(JSON.parse(options.body));
      return response({ message_id: sent.length });
    }
    if (method === 'getUpdates') {
      return new Promise((resolve) => {
        const poll = { body: JSON.parse(options.body), signal: options.signal, resolve };
        polls.push(poll);
        options.signal.addEventListener('abort', () => resolve(response([])), { once: true });
      });
    }
    throw new Error('unexpected request');
  };
  const bridge = new TelegramBotBridge({ config, fetchImpl, isWindow: () => true, retryMs: 1 });
  t.after(() => bridge.destroy());
  const incoming = [];
  bridge.on('message', message => incoming.push(message));

  const connected = await bridge.connect('one', 'secret-token');
  assert.deepEqual(connected, {
    available: true, state: 'connected', username: 'mouse_bot',
    url: 'https://t.me/mouse_bot', bound: false,
  });
  await assert.rejects(
    bridge.connect('two', 'secret-token'),
    error => error.code === 'telegram_bot_in_use' && !error.message.includes('secret-token'),
  );
  polls[0].resolve(response([
    { update_id: 1, message: { chat: { id: -10, type: 'group' }, text: 'group' } },
    { update_id: 2, message: { chat: { id: 42, type: 'private' }, text: 'hello' } },
    { update_id: 3, message: { chat: { id: 77, type: 'private' }, text: 'other user' } },
  ]));
  await flush();
  assert.deepEqual(incoming, [{ agent: 'one', text: 'hello', updateId: 2, chatId: 42 }]);
  assert.deepEqual(config.get('one'), {
    token: 'secret-token', username: 'mouse_bot', chatId: 42, offset: 4,
  });
  assert.equal(bridge.status('one').bound, true);

  assert.equal(await bridge.send('one', 'reply'), true);
  assert.deepEqual(sent, [{ chat_id: 42, text: 'reply' }]);
  assert.deepEqual(bridge.disconnect('one'), { available: true, state: 'disconnected' });
  assert.equal(polls.at(-1).signal.aborted, true);
  assert.equal(config.get('one'), null);
});

test('Telegram failures expose only stable errors and never the submitted token', async (t) => {
  const config = new TelegramConfig(path.join(temp(t), 'telegram.json'));
  const bridge = new TelegramBotBridge({
    config,
    fetchImpl: async () => response(null, false),
  });
  t.after(() => bridge.destroy());
  const token = '123456:top-secret-value';
  await assert.rejects(bridge.connect('one', token), error => (
    error.code === 'telegram_token_invalid' && !error.message.includes(token)
  ));
  assert.deepEqual(bridge.status('one'), { available: true, state: 'failed' });
  assert.equal(config.get('one'), null);
});

test('Telegram sends images as photos, files as documents, and one failure does not block the rest', async (t) => {
  const root = temp(t);
  const file = path.join(root, 'secret-picture.png');
  const bytes = Buffer.from('private-image-content');
  fs.writeFileSync(file, bytes);
  const document = path.join(root, 'report.pdf');
  fs.writeFileSync(document, '%PDF-1.7\nproof');
  const config = new TelegramConfig(path.join(root, 'telegram.json'));
  const token = '123456:photo-secret-token';
  config.set('one', { token, username: 'photo_bot', chatId: 42, offset: null });
  const calls = [];
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  const bridge = new TelegramBotBridge({
    config,
    fetchImpl: async (url, options) => {
      const method = url.split('/').at(-1);
      calls.push({ method, body: options.body });
      return response({ message_id: calls.length }, method !== 'sendPhoto');
    },
  });
  t.after(() => bridge.destroy());

  assert.equal(await bridge.send('one', 'still send this', [{
    name: 'secret-picture.png', type: 'image/png', size: bytes.length, path: file,
  }, {
    name: 'report.pdf', type: 'application/octet-stream', size: 14, path: document,
  }]), false);
  assert.deepEqual(calls.map(({ method }) => method), ['sendPhoto', 'sendDocument', 'sendMessage']);
  assert.equal(calls[0].body instanceof FormData, true);
  assert.equal(calls[0].body.get('chat_id'), '42');
  assert.equal(calls[1].body instanceof FormData, true);
  assert.equal(calls[1].body.get('document').name, 'report.pdf');
  assert.deepEqual(JSON.parse(calls[2].body), { chat_id: 42, text: 'still send this' });
  const output = logs.join('\n');
  assert.match(output, /sendPhoto/);
  for (const secret of [token, file, bytes.toString()]) assert.equal(output.includes(secret), false);
});

test('album c1: three photos in one poll wait and arrive as one message', async (t) => {
  const h = attachmentHarness(t);
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([
    photo(1, 'one', 'album', 'first', 11),
    photo(2, 'two', 'album', undefined, 12),
    photo(3, 'three', 'album', 'third', 13),
  ]);
  assert.deepEqual(incoming, []);
  h.timers.advance(999);
  assert.deepEqual(incoming, []);
  h.timers.advance(1);
  await flush();
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].text, 'first\nthird');
  assert.equal(incoming[0].attachments.length, 3);
});

test('album c2: photos split across polls reset the one-second wait', async (t) => {
  const h = attachmentHarness(t);
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([photo(1, 'one', 'album', undefined, 11)]);
  h.timers.advance(700);
  await h.deliver([
    photo(2, 'two', 'album', undefined, 12),
    photo(3, 'three', 'album', undefined, 13),
  ]);
  h.timers.advance(999);
  assert.deepEqual(incoming, []);
  h.timers.advance(1);
  await flush();
  assert.equal(incoming.length, 1);
  assert.equal(incoming[0].attachments.length, 3);
});

test('album c3: interleaved albums remain separate and ordered', async (t) => {
  const h = attachmentHarness(t);
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([
    photo(1, 'a1', 'album-a', 'A1', 11),
    photo(2, 'b1', 'album-b', 'B1', 21),
    photo(3, 'a2', 'album-a', 'A2', 12),
    photo(4, 'b2', 'album-b', 'B2', 22),
  ]);
  h.timers.advance(1_000);
  await flush();
  assert.equal(incoming.length, 2);
  assert.deepEqual(incoming.map(message => message.text).sort(), ['A1\nA2', 'B1\nB2']);
  assert.deepEqual(incoming.map(message => message.attachments.length), [2, 2]);
});

test('album c4: one photo and plain text deliver without album timers', async (t) => {
  const h = attachmentHarness(t);
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([
    photo(1, 'single', undefined, 'caption', 11),
    { update_id: 2, message: { message_id: 12, chat: { id: 42, type: 'private' }, text: 'plain' } },
  ]);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(incoming.map(message => message.text), ['caption', 'plain']);
  assert.equal(incoming[0].attachments.length, 1);
});

test('album c5: disconnect clears a waiting album and its timer', async (t) => {
  const h = attachmentHarness(t);
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([photo(1, 'one', 'album', undefined, 11)]);
  assert.equal(h.timers.size, 1);
  h.bridge.disconnect('one');
  assert.equal(h.timers.size, 0);
  h.timers.advance(1_000);
  await flush();
  assert.deepEqual(incoming, []);
});

test('album c6: one unsupported item rejects the whole album once', async (t) => {
  const h = attachmentHarness(t);
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([
    photo(1, 'one', 'album', undefined, 11),
    {
      update_id: 2,
      message: {
        message_id: 12, chat: { id: 42, type: 'private' }, media_group_id: 'album',
        sticker: { file_id: 'sticker' },
      },
    },
    photo(3, 'three', 'album', undefined, 13),
  ]);
  h.timers.advance(1_000);
  await flush();
  assert.deepEqual(incoming, []);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /没有收下/);
});

for (const slowFile of ['one', 'two']) {
  for (const fail of [false, true]) {
    test(`an album waits for slow ${slowFile} before ${fail ? 'rejecting' : 'delivering'} the group`, async (t) => {
      const slow = deferred();
      let slowStarted = false;
      const h = attachmentHarness(t, {}, {
        downloadImpl: async (fileId) => {
          if (fileId !== slowFile) return Buffer.from(fileId);
          slowStarted = true;
          return slow.promise;
        },
      });
      const incoming = [];
      h.bridge.on('message', message => incoming.push(message));
      await h.deliver([
        photo(1, 'one', 'album', undefined, 11),
        photo(2, 'two', 'album', undefined, 12),
      ]);
      while (!slowStarted) await flush();

      h.timers.advance(1_000);
      assert.deepEqual(incoming, []);
      assert.equal(h.sent.length, 0);

      if (fail) slow.reject(new Error('slow download failed'));
      else slow.resolve(Buffer.from(slowFile));
      await flush();
      await flush();

      assert.equal(incoming.length, fail ? 0 : 1);
      if (!fail) assert.equal(incoming[0].attachments.length, 2);
      assert.equal(h.sent.length, fail ? 1 : 0);
      assert.equal(h.config.get('one').offset, 3);
    });
  }
}

test('the first unsupported private message binds before its failure reply', async (t) => {
  const h = attachmentHarness(t, {}, { chatId: null });
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([
    { update_id: 1, message: { message_id: 11, chat: { id: 42, type: 'private' }, sticker: {} } },
    { update_id: 2, message: { message_id: 12, chat: { id: 42, type: 'private' }, text: 'after' } },
  ]);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(incoming.map(message => message.text), ['after']);
  assert.equal(h.config.get('one').chatId, 42);
  assert.equal(h.config.get('one').offset, 3);
});

test('the first failed download binds before its failure reply', async (t) => {
  const h = attachmentHarness(t, { broken: new Error('download failed') }, { chatId: null });
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([
    photo(1, 'broken', undefined, undefined, 11),
    { update_id: 2, message: { message_id: 12, chat: { id: 42, type: 'private' }, text: 'after' } },
  ]);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(incoming.map(message => message.text), ['after']);
  assert.equal(h.config.get('one').chatId, 42);
  assert.equal(h.config.get('one').offset, 3);
});

test('single photos choose the largest allowed rendition and documents deliver immediately', async (t) => {
  const selectedPhoto = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
  const document = Buffer.from('%PDF-1.7\nproof');
  const h = attachmentHarness(t, { allowed: selectedPhoto, report: document });
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([
    {
      update_id: 1,
      message: {
        message_id: 11, chat: { id: 42, type: 'private' }, caption: 'photo',
        photo: [
          { file_id: 'small', file_size: 10 },
          { file_id: 'allowed', file_size: DmAttachments.LIMITS.fileBytes },
          { file_id: 'too-large', file_size: DmAttachments.LIMITS.fileBytes + 1 },
        ],
      },
    },
    {
      update_id: 2,
      message: {
        message_id: 12, chat: { id: 42, type: 'private' }, caption: 'document',
        document: {
          file_id: 'report', file_name: '../report.pdf', mime_type: 'application/pdf',
          file_size: document.length,
        },
      },
    },
  ]);
  assert.equal(h.timers.size, 0);
  assert.deepEqual(incoming.map(message => message.text), ['photo', 'document']);
  assert.equal(incoming[0].attachments[0].data, selectedPhoto.toString('base64'));
  assert.deepEqual(incoming[1].attachments[0], {
    name: '../report.pdf', type: 'application/pdf', data: document.toString('base64'),
  });
});

test('an oversized photo is rejected once while the following text still delivers', async (t) => {
  const h = attachmentHarness(t);
  const incoming = [];
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([
    {
      update_id: 1,
      message: {
        message_id: 11, chat: { id: 42, type: 'private' },
        photo: [{ file_id: 'too-large', file_size: DmAttachments.LIMITS.fileBytes + 1 }],
      },
    },
    { update_id: 2, message: { message_id: 12, chat: { id: 42, type: 'private' }, text: 'after' } },
  ]);
  assert.deepEqual(incoming.map(message => message.text), ['after']);
  assert.equal(h.sent.length, 1);
  assert.match(h.sent[0].text, /大小上限/);
  assert.equal(h.config.get('one').offset, 3);
});

test('unsupported and failed downloads are visible, advance offset, and never expose the token', async (t) => {
  const failure = new Error('download failed at a secret URL');
  const h = attachmentHarness(t, { broken: failure });
  const incoming = [];
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  h.bridge.on('message', message => incoming.push(message));
  await h.deliver([
    photo(1, 'broken', undefined, undefined, 11),
    { update_id: 2, message: { message_id: 12, chat: { id: 42, type: 'private' }, voice: {} } },
    { update_id: 3, message: { message_id: 13, chat: { id: 42, type: 'private' }, text: 'after' } },
  ]);
  assert.deepEqual(incoming.map(message => message.text), ['after']);
  assert.equal(h.sent.length, 2);
  assert.equal(h.config.get('one').offset, 4);
  const exposed = JSON.stringify({ incoming, sent: h.sent, logs });
  assert.equal(exposed.includes(h.token), false);
  assert.equal(exposed.includes('secret URL'), false);
});

test('Telegram can send an image-only reply', async (t) => {
  const root = temp(t);
  const file = path.join(root, 'only.webp');
  fs.writeFileSync(file, 'webp-bytes');
  const config = new TelegramConfig(path.join(root, 'telegram.json'));
  config.set('one', { token: 'photo-token', username: 'photo_bot', chatId: 42, offset: null });
  const methods = [];
  const bridge = new TelegramBotBridge({
    config,
    fetchImpl: async (url) => {
      methods.push(url.split('/').at(-1));
      return response({ message_id: 1 });
    },
  });
  t.after(() => bridge.destroy());
  assert.equal(await bridge.send('one', '', [{
    name: 'only.webp', type: 'image/webp', size: 10, path: file,
  }]), true);
  assert.deepEqual(methods, ['sendPhoto']);
});

test('attachments stay local when the window has no Telegram connection', async (t) => {
  const root = temp(t);
  const file = path.join(root, 'report.pdf');
  fs.writeFileSync(file, '%PDF-1.7\nproof');
  const config = new TelegramConfig(path.join(root, 'telegram.json'));
  let requests = 0;
  const bridge = new TelegramBotBridge({
    config,
    fetchImpl: async () => {
      requests += 1;
      return response(null, false);
    },
  });
  t.after(() => bridge.destroy());
  assert.equal(await bridge.send('one', 'local reply', [{
    name: 'report.pdf', type: 'application/octet-stream', size: 14, path: file,
  }]), false);
  assert.equal(requests, 0);
});

test('a fresh bridge resumes every saved bot from its persisted update offset', async (t) => {
  const config = new TelegramConfig(path.join(temp(t), 'telegram.json'));
  config.set('one', { token: 'saved-token', username: 'saved_bot', chatId: 42, offset: 19 });
  let request;
  const bridge = new TelegramBotBridge({
    config,
    isWindow: id => id === 'one',
    fetchImpl: async (url, options) => new Promise((resolve) => {
      request = { url, body: JSON.parse(options.body) };
      options.signal.addEventListener('abort', () => resolve(response([])), { once: true });
    }),
  });
  bridge.start();
  await flush();
  assert.match(request.url, /\/botsaved-token\/getUpdates$/);
  assert.deepEqual(request.body, { timeout: 25, allowed_updates: ['message'], offset: 19 });
  assert.deepEqual(bridge.status('one'), {
    available: true, state: 'connected', username: 'saved_bot',
    url: 'https://t.me/saved_bot', bound: true,
  });
  bridge.destroy();
});

test('disconnect, replacement and destroy stop a pending multipart send from starting another request', async (t) => {
  for (const interruption of ['disconnect', 'replacement', 'destroy']) {
    const config = new TelegramConfig(path.join(temp(t), 'telegram.json'));
    config.set('one', { token: 'old-token', username: 'old_bot', chatId: 42, offset: null });
    let releaseFirst;
    const sent = [];
    const bridge = new TelegramBotBridge({
      config,
      fetchImpl: async (url, options) => {
        const method = url.split('/').at(-1);
        if (method === 'getMe') return response({ username: 'new_bot' });
        if (method === 'getUpdates') {
          return new Promise(resolve => options.signal.addEventListener(
            'abort', () => resolve(response([])), { once: true },
          ));
        }
        sent.push(JSON.parse(options.body).text.length);
        if (sent.length === 1) await new Promise(resolve => { releaseFirst = resolve; });
        return response({ message_id: sent.length });
      },
    });

    const pending = bridge.send('one', 'x'.repeat(5_000));
    await flush();
    if (interruption === 'disconnect') bridge.disconnect('one');
    if (interruption === 'replacement') await bridge.connect('one', 'new-token');
    if (interruption === 'destroy') bridge.destroy();
    releaseFirst();

    assert.equal(await pending, false, interruption);
    assert.deepEqual(sent, [4_096], interruption);
    bridge.destroy();
  }
});

test('a successful poll result that arrives after disconnect cannot emit or restore credentials', async (t) => {
  const config = new TelegramConfig(path.join(temp(t), 'telegram.json'));
  let releasePoll;
  const bridge = new TelegramBotBridge({
    config,
    fetchImpl: async url => {
      if (url.endsWith('/getMe')) return response({ username: 'mouse_bot' });
      return new Promise(resolve => { releasePoll = resolve; });
    },
  });
  t.after(() => bridge.destroy());
  const incoming = [];
  bridge.on('message', message => incoming.push(message));

  await bridge.connect('one', 'secret-token');
  bridge.disconnect('one');
  releasePoll(response([{
    update_id: 7, message: { chat: { id: 42, type: 'private' }, text: 'late' },
  }]));
  await flush();

  assert.deepEqual(incoming, []);
  assert.equal(config.get('one'), null);
  assert.deepEqual(bridge.status('one'), { available: true, state: 'disconnected' });
});

test('an old poll result cannot overwrite a replacement connection', async (t) => {
  const config = new TelegramConfig(path.join(temp(t), 'telegram.json'));
  const polls = [];
  const bridge = new TelegramBotBridge({
    config,
    fetchImpl: async (url) => {
      if (url.endsWith('/getMe')) {
        return response({ username: url.includes('old-token') ? 'old_bot' : 'new_bot' });
      }
      return new Promise(resolve => polls.push({ url, resolve }));
    },
  });
  t.after(() => bridge.destroy());
  const incoming = [];
  bridge.on('message', message => incoming.push(message));

  await bridge.connect('one', 'old-token');
  await bridge.connect('one', 'new-token');
  polls[0].resolve(response([{
    update_id: 9, message: { chat: { id: 42, type: 'private' }, text: 'stale' },
  }]));
  await flush();

  assert.deepEqual(incoming, []);
  assert.deepEqual(config.get('one'), {
    token: 'new-token', username: 'new_bot', chatId: null, offset: null,
  });
});

test('startup removes saved credentials for windows that no longer exist', async (t) => {
  const config = new TelegramConfig(path.join(temp(t), 'telegram.json'));
  config.set('gone', { token: 'gone-token', username: 'gone_bot', chatId: 42, offset: 4 });
  config.set('kept', { token: 'kept-token', username: 'kept_bot', chatId: 43, offset: 5 });
  const requests = [];
  const bridge = new TelegramBotBridge({
    config,
    isWindow: id => id === 'kept',
    fetchImpl: async (url, options) => new Promise(resolve => {
      requests.push(url);
      options.signal.addEventListener('abort', () => resolve(response([])), { once: true });
    }),
  });
  t.after(() => bridge.destroy());

  bridge.start();
  await flush();

  assert.equal(config.get('gone'), null);
  assert.equal(config.get('kept').token, 'kept-token');
  assert.equal(requests.length, 1);
  assert.match(requests[0], /\/botkept-token\/getUpdates$/);
});
