const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const DmAttachments = require('./dm-attachments');
const { createSay } = require('./logbook');

const API_ROOT = 'https://api.telegram.org';
const FILE_API_ROOT = `${API_ROOT}/file`;
const ALBUM_WAIT_MS = 1_000;
const RECEIVE_FAILURE = Object.freeze({
  download: '没有收下这条消息：附件下载失败。',
  too_large: '没有收下这条消息：附件超过了大小上限。',
  unsupported: '没有收下这条消息：这一版还不支持这种 Telegram 消息。',
});

function receiveError(reason) {
  return Object.assign(new Error(reason), { receiveReason: reason });
}

function privateChatId(message) {
  if (message?.chat?.type !== 'private') return null;
  const chatId = message.chat.id;
  if ((typeof chatId === 'number' && Number.isSafeInteger(chatId))
      || (typeof chatId === 'string' && /^-?\d+$/.test(chatId))) {
    return chatId;
  }
  return null;
}

class TelegramBotBridge extends EventEmitter {
  constructor({
    config, fetchImpl = globalThis.fetch, isWindow = () => true, retryMs = 1_000,
    setTimeoutImpl = setTimeout, clearTimeoutImpl = clearTimeout, albumWaitMs = ALBUM_WAIT_MS,
    logbook = null,
  }) {
    super();
    this._say = createSay({ logbook, kind: 'telegram' });
    this.config = config;
    this.fetch = fetchImpl;
    this.isWindow = isWindow;
    this.retryMs = retryMs;
    this.setTimeout = setTimeoutImpl;
    this.clearTimeout = clearTimeoutImpl;
    this.albumWaitMs = albumWaitMs;
    this.pollers = new Map();
    this.albums = new Map();
    this.states = new Map();
    this.revisions = new Map();
    this.destroyed = false;
  }

  get available() { return this.config.available; }

  start() {
    if (!this.available || this.destroyed) return;
    for (const [id, entry] of this.config.entries()) {
      if (this.isWindow(id)) this._startPolling(id, entry, this._revision(id));
      else this.disconnect(id);
    }
  }

  status(id) {
    if (!this.available) return { available: false, state: 'unavailable' };
    const saved = this.config.get(id);
    const state = this.states.get(id);
    if (!saved) return { available: true, state: state?.state || 'disconnected' };
    return {
      available: true,
      state: state?.state || 'connected',
      username: saved.username,
      url: `https://t.me/${saved.username}`,
      bound: saved.chatId !== null,
    };
  }

  boundChat(id) {
    return this.config.get(id)?.chatId ?? null;
  }

  async connect(id, token) {
    if (!this.available) throw this._error('telegram_unavailable', 'Telegram integration is unavailable.');
    if (typeof token !== 'string' || !token.trim() || token.length > 512) {
      throw this._error('telegram_token_invalid', '请输入有效的 Telegram Bot Token。');
    }
    const clean = token.trim();
    if (this.config.ownerOf(clean, id)) {
      throw this._error('telegram_bot_in_use', '这个 Bot 已配对到另一个窗口。');
    }
    const revision = this._bump(id);
    this._stopPolling(id);
    this.states.set(id, { state: 'connecting' });
    let me;
    try {
      me = await this._call(clean, 'getMe');
    } catch {
      if (!this._isAttemptCurrent(id, revision)) {
        throw this._error('telegram_connection_replaced', '连接请求已被新的操作替代。');
      }
      this._resumeSaved(id, revision);
      throw this._error('telegram_token_invalid', 'Telegram Bot Token 验证失败。');
    }
    if (!this._isAttemptCurrent(id, revision)) {
      throw this._error('telegram_connection_replaced', '连接请求已被新的操作替代。');
    }
    if (!me || typeof me.username !== 'string' || !/^[A-Za-z0-9_]{5,32}$/.test(me.username)) {
      this._resumeSaved(id, revision);
      throw this._error('telegram_token_invalid', 'Telegram Bot Token 验证失败。');
    }
    if (this.config.ownerOf(clean, id)) {
      this._resumeSaved(id, revision);
      throw this._error('telegram_bot_in_use', '这个 Bot 已配对到另一个窗口。');
    }
    const entry = { token: clean, username: me.username, chatId: null, offset: null };
    try { this.config.set(id, entry); }
    catch (error) {
      this._resumeSaved(id, revision);
      throw error;
    }
    this.states.set(id, { state: 'connected' });
    this._startPolling(id, entry, revision);
    return this.status(id);
  }

  disconnect(id) {
    if (!this.available) throw this._error('telegram_unavailable', 'Telegram integration is unavailable.');
    this.config.delete(id);
    this._bump(id);
    this._stopPolling(id);
    this.states.delete(id);
    return this.status(id);
  }

  async send(id, text, attachments = []) {
    const entry = this.config.get(id);
    const hasText = typeof text === 'string' && !!text;
    const files = Array.isArray(attachments) ? attachments : [];
    if (!entry || entry.chatId === null || (!hasText && !files.length)) return false;
    const revision = this._revision(id);
    let sentAll = true;
    for (const [index, attachment] of files.entries()) {
      if (!this._isConnectionCurrent(id, revision, entry.token)) return false;
      const [method, field] = DmAttachments.IMAGE_TYPES.has(attachment.type)
        ? ['sendPhoto', 'photo'] : ['sendDocument', 'document'];
      try {
        const form = new FormData();
        form.append('chat_id', String(entry.chatId));
        form.append(
          field,
          new Blob([fs.readFileSync(attachment.path)], { type: attachment.type }),
          attachment.name,
        );
        await this._callMultipart(entry.token, method, form);
        if (!this._isConnectionCurrent(id, revision, entry.token)) return false;
      } catch {
        sentAll = false;
        this._say('error', `${method} failed for reply attachment ${index + 1}`);
      }
    }
    if (!hasText) return sentAll;
    try {
      const characters = Array.from(text);
      for (let at = 0; at < characters.length; at += 4_096) {
        if (!this._isConnectionCurrent(id, revision, entry.token)) return false;
        await this._call(entry.token, 'sendMessage', {
          chat_id: entry.chatId,
          text: characters.slice(at, at + 4_096).join(''),
        });
        if (!this._isConnectionCurrent(id, revision, entry.token)) return false;
      }
      return sentAll;
    } catch {
      return false;
    }
  }

  destroy() {
    this.destroyed = true;
    for (const id of this.pollers.keys()) this._stopPolling(id);
    this._clearAlbums();
    this.removeAllListeners();
  }

  _startPolling(id, entry, revision) {
    this._stopPolling(id);
    if (!this._isConnectionCurrent(id, revision, entry.token)) return;
    const controller = new AbortController();
    this.pollers.set(id, controller);
    this.states.set(id, { state: 'connected' });
    void this._poll(id, entry, controller, revision);
  }

  _stopPolling(id) {
    const controller = this.pollers.get(id);
    if (controller) controller.abort();
    this.pollers.delete(id);
    this._clearAlbums(id);
  }

  async _poll(id, initial, controller, revision) {
    let entry = initial;
    while (this._isPollCurrent(id, revision, entry.token, controller)) {
      try {
        const updates = await this._call(entry.token, 'getUpdates', {
          timeout: 25,
          allowed_updates: ['message'],
          ...(entry.offset === null ? {} : { offset: entry.offset }),
        }, controller.signal);
        if (!this._isPollCurrent(id, revision, entry.token, controller)) return;
        if (!Array.isArray(updates)) throw new Error('invalid Telegram response');
        this.states.set(id, { state: 'connected' });
        if (entry.chatId === null) {
          const firstPrivate = updates.find((update) => (
            Number.isSafeInteger(update?.update_id) && update.update_id >= 0
            && privateChatId(update.message) !== null
          ));
          if (firstPrivate) {
            entry = { ...entry, chatId: privateChatId(firstPrivate.message) };
            if (!this._isPollCurrent(id, revision, entry.token, controller)) return;
            this.config.set(id, entry);
            if (!this._isPollCurrent(id, revision, entry.token, controller)) return;
          }
        }
        const albumItems = new Map();
        if (entry.chatId !== null) {
          for (const update of updates) {
            if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) continue;
            const chatId = privateChatId(update.message);
            const mediaGroupId = update.message?.media_group_id;
            if (chatId !== null && String(chatId) === String(entry.chatId)
                && typeof mediaGroupId === 'string' && mediaGroupId) {
              albumItems.set(
                update,
                this._beginAlbumItem(id, entry.token, revision, mediaGroupId, entry.chatId),
              );
            }
          }
        }
        for (const update of updates) {
          if (!this._isPollCurrent(id, revision, entry.token, controller)) return;
          if (!Number.isSafeInteger(update?.update_id) || update.update_id < 0) continue;
          const nextOffset = update.update_id + 1;
          const message = update.message;
          const chatId = privateChatId(message);
          if (chatId !== null) {
            if (String(entry.chatId) === String(chatId)) {
              await this._receive(
                id, entry, message, update.update_id, controller, revision,
                albumItems.get(update) || null,
              );
              if (!this._isPollCurrent(id, revision, entry.token, controller)) return;
            }
          }
          entry = { ...entry, offset: nextOffset };
          if (!this._isPollCurrent(id, revision, entry.token, controller)) return;
          this.config.set(id, entry);
        }
      } catch {
        if (!this._isPollCurrent(id, revision, entry.token, controller)) return;
        this.states.set(id, { state: 'failed' });
        await this._delay(controller.signal);
      }
    }
  }

  async _receive(id, entry, message, updateId, controller, revision, registeredAlbumItem = null) {
    const mediaGroupId = typeof message.media_group_id === 'string' && message.media_group_id
      ? message.media_group_id
      : null;
    const albumItem = registeredAlbumItem || (mediaGroupId
      ? this._beginAlbumItem(id, entry.token, revision, mediaGroupId, entry.chatId)
      : null);
    let item;
    try {
      item = await this._incomingItem(entry.token, message, updateId, controller.signal);
    } catch (error) {
      item = {
        messageId: Number.isSafeInteger(message.message_id) ? message.message_id : updateId,
        updateId,
        error: error.receiveReason || 'download',
      };
    }
    if (!this._isPollCurrent(id, revision, entry.token, controller)) return;
    if (albumItem) {
      this._completeAlbumItem(albumItem, item);
      return;
    }
    if (item.error) {
      this._notifyReceiveFailure(id, item.error);
      return;
    }
    this.emit('message', {
      agent: id, text: item.text, updateId, chatId: entry.chatId,
      ...(item.attachments.length ? { attachments: item.attachments } : {}),
    });
  }

  async _incomingItem(token, message, updateId, signal) {
    const messageId = Number.isSafeInteger(message.message_id) ? message.message_id : updateId;
    const text = typeof message.caption === 'string'
      ? message.caption
      : (typeof message.text === 'string' ? message.text : '');
    if (Array.isArray(message.photo) && message.photo.length) {
      const candidates = message.photo.filter((photo) => (
        photo && typeof photo.file_id === 'string' && photo.file_id
        && (!Number.isFinite(photo.file_size)
          || photo.file_size <= DmAttachments.LIMITS.fileBytes)
      ));
      if (!candidates.length) throw receiveError('too_large');
      candidates.sort((left, right) => {
        const leftSize = Number.isFinite(left.file_size)
          ? left.file_size : (left.width || 0) * (left.height || 0);
        const rightSize = Number.isFinite(right.file_size)
          ? right.file_size : (right.width || 0) * (right.height || 0);
        return leftSize - rightSize;
      });
      const attachment = await this._download(
        token, candidates.at(-1).file_id, `telegram-photo-${messageId}.jpg`, 'image/jpeg', signal,
      );
      return { messageId, updateId, text, attachments: [attachment] };
    }
    if (message.document && typeof message.document.file_id === 'string'
        && message.document.file_id) {
      if (Number.isFinite(message.document.file_size)
          && message.document.file_size > DmAttachments.LIMITS.fileBytes) {
        throw receiveError('too_large');
      }
      const attachment = await this._download(
        token,
        message.document.file_id,
        typeof message.document.file_name === 'string' && message.document.file_name
          ? message.document.file_name
          : `telegram-document-${messageId}`,
        typeof message.document.mime_type === 'string' && message.document.mime_type
          ? message.document.mime_type
          : 'application/octet-stream',
        signal,
      );
      return { messageId, updateId, text, attachments: [attachment] };
    }
    if (typeof message.text === 'string' && message.text) {
      return { messageId, updateId, text: message.text, attachments: [] };
    }
    throw receiveError('unsupported');
  }

  async _download(token, fileId, name, type, signal) {
    let file;
    try {
      file = await this._call(token, 'getFile', { file_id: fileId }, signal);
    } catch {
      throw receiveError('download');
    }
    if (!file || typeof file.file_path !== 'string' || !file.file_path) {
      throw receiveError('download');
    }
    try {
      const response = await this.fetch(
        `${FILE_API_ROOT}/bot${token}/${file.file_path.replace(/^\/+/, '')}`,
        { signal },
      );
      if (!response.ok) throw new Error('download failed');
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length > DmAttachments.LIMITS.fileBytes) throw receiveError('too_large');
      return { name, type, data: bytes.toString('base64') };
    } catch (error) {
      if (error.receiveReason) throw error;
      throw receiveError('download');
    }
  }

  _beginAlbumItem(id, token, revision, mediaGroupId, chatId = null) {
    const key = `${id}\u0000${mediaGroupId}`;
    let album = this.albums.get(key);
    if (!album || album.token !== token || album.revision !== revision) {
      if (album) this.clearTimeout(album.timer);
      album = {
        id, token, revision, chatId, items: [], pending: 0, quiet: false, timer: null,
      };
      this.albums.set(key, album);
    }
    album.pending += 1;
    album.quiet = false;
    if (album.timer !== null) this.clearTimeout(album.timer);
    album.timer = this.setTimeout(() => {
      if (this.albums.get(key) !== album) return;
      album.timer = null;
      album.quiet = true;
      this._flushAlbum(key, album);
    }, this.albumWaitMs);
    return { key, album };
  }

  _completeAlbumItem({ key, album }, item) {
    if (this.albums.get(key) !== album) return;
    album.items.push(item);
    album.pending -= 1;
    this._flushAlbum(key, album);
  }

  _flushAlbum(key, expected) {
    const album = this.albums.get(key);
    if (!album || album !== expected || !album.quiet || album.pending !== 0) return;
    this.albums.delete(key);
    if (!this._isConnectionCurrent(album.id, album.revision, album.token)) return;
    const items = [...album.items].sort((left, right) => (
      left.messageId - right.messageId || left.updateId - right.updateId
    ));
    const failed = items.find((item) => item.error);
    if (failed) {
      this._notifyReceiveFailure(album.id, failed.error);
      return;
    }
    const text = items.map((item) => item.text).filter(Boolean).join('\n');
    const attachments = items.flatMap((item) => item.attachments);
    this.emit('message', {
      agent: album.id,
      text,
      updateId: Math.max(...items.map((item) => item.updateId)), chatId: album.chatId,
      ...(attachments.length ? { attachments } : {}),
    });
  }

  _clearAlbums(id = null) {
    for (const [key, album] of this.albums) {
      if (id !== null && album.id !== id) continue;
      if (album.timer !== null) this.clearTimeout(album.timer);
      this.albums.delete(key);
    }
  }

  _notifyReceiveFailure(id, reason) {
    void this.send(id, RECEIVE_FAILURE[reason] || RECEIVE_FAILURE.download);
  }

  async _call(token, method, body = undefined, signal = undefined) {
    const response = await this.fetch(`${API_ROOT}/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
    const payload = await response.json();
    if (!response.ok || !payload?.ok) throw new Error('Telegram request failed');
    return payload.result;
  }

  async _callMultipart(token, method, body) {
    const response = await this.fetch(`${API_ROOT}/bot${token}/${method}`, {
      method: 'POST', body,
    });
    const payload = await response.json();
    if (!response.ok || !payload?.ok) throw new Error('Telegram request failed');
    return payload.result;
  }

  _delay(signal) {
    return new Promise((resolve) => {
      const timer = setTimeout(done, this.retryMs);
      const abort = () => done();
      function done() {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        resolve();
      }
      signal.addEventListener('abort', abort, { once: true });
    });
  }

  _bump(id) {
    const revision = this._revision(id) + 1;
    this.revisions.set(id, revision);
    return revision;
  }

  _revision(id) {
    return this.revisions.get(id) || 0;
  }

  _isAttemptCurrent(id, revision) {
    return !this.destroyed && this._revision(id) === revision;
  }

  _isConnectionCurrent(id, revision, token) {
    return this._isAttemptCurrent(id, revision) && this.config.get(id)?.token === token;
  }

  _isPollCurrent(id, revision, token, controller) {
    return !controller.signal.aborted && this.pollers.get(id) === controller
      && this._isConnectionCurrent(id, revision, token);
  }

  _resumeSaved(id, revision) {
    if (!this._isAttemptCurrent(id, revision)) return;
    const saved = this.config.get(id);
    if (saved) this._startPolling(id, saved, revision);
    else this.states.set(id, { state: 'failed' });
  }

  _error(code, message) {
    return Object.assign(new Error(message), { code });
  }
}

module.exports = TelegramBotBridge;
