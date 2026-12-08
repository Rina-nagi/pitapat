'use strict';

const fs = require('node:fs');
const path = require('node:path');
const DmAttachments = require('./dm-attachments');

const PREFIX = 'home-attachment:';

function isHomeAttachment(file) {
  return typeof file === 'string' && file.startsWith(PREFIX);
}

function attachmentEndpoint(target, file) {
  return `/api/agent/${encodeURIComponent(target)}/attachment?${new URLSearchParams({ path: file })}`;
}

function attachmentTimeout(kind, endpoint, body, ordinary) {
  return kind === 'mousecrew' && /^\/api\/(?:agent\/[^/]+\/chat|dm\/[^/]+\/post|group\/chat)$/.test(endpoint)
    && Array.isArray(body?.attachments) && body.attachments.length ? 120000 : ordinary;
}

function projectHomeAttachments(metadata, target) {
  if (!metadata) return metadata;
  const value = JSON.parse(metadata);
  if (!Array.isArray(value.attachments)) return metadata;
  return JSON.stringify({ ...value, attachments: value.attachments.map(item => ({ ...item,
    path: PREFIX + Buffer.from(JSON.stringify([target, item.path])).toString('base64url'),
  })) });
}

async function readHomeAttachment(manager, homeBridge, id, file) {
  const cfg = manager.get(id);
  if (homeBridge?.config?.kind !== 'mousecrew' || !cfg?.homeIdentity?.id
      || !isHomeAttachment(file)) throw new Error('invalid_attachment');
  const encoded = file.slice(PREFIX.length);
  const bytes = Buffer.from(encoded, 'base64url');
  if (bytes.toString('base64url') !== encoded) throw new Error('invalid_attachment');
  const address = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(address) || address.length !== 2 || address[0] !== cfg.homeIdentity.id
      || typeof address[1] !== 'string' || !address[1]) throw new Error('invalid_attachment');
  const data = await homeBridge.requestData('download', attachmentEndpoint(address[0], address[1]));
  return { bytes: data, name: path.basename(address[1]) };
}

function readBytes(store, file) {
  const resolved = store.resolve(file);
  if (!resolved) throw new Error('attachment_not_found');
  const descriptor = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fs.fstatSync(descriptor);
    if (!stat.isFile() || stat.size < 1 || stat.size > DmAttachments.LIMITS.fileBytes) {
      throw new Error('attachment_unreadable');
    }
    const bytes = fs.readFileSync(descriptor);
    if (bytes.length !== stat.size) throw new Error('attachment_incomplete');
    return bytes;
  } finally { fs.closeSync(descriptor); }
}

function encodeReplyAttachments(cfg, records) {
  if (!records?.length) return [];
  const store = new DmAttachments(cfg.workDir, cfg.id);
  return records.map(item => ({ name: item.name, type: item.type,
    data: readBytes(store, item.path).toString('base64') }));
}

function createHomeDmAttachments({ directory, manager, homeBridge, mayRead, setHeaders, postDm, notePresence, say }) {
  const homeDirectory = DmAttachments.homeDirectory(directory);

  function storeFor(cfg, create) {
    if (create) fs.mkdirSync(homeDirectory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(homeDirectory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('attachment_directory_invalid');
    return new DmAttachments(homeDirectory, cfg.id);
  }

  function storageFailure(res, error, store, saved) {
    if (saved?.batchDirectory) {
      try { store.removeBatch(saved.batchDirectory); }
      catch { say('warn', `附件清理失败，遗留批目录：${saved.batchDirectory}`); }
    } else if (error.path) {
      say('warn', `附件写盘失败，检查可能遗留的文件：${error.path}`);
    }
    const badInput = error.statusCode === 400;
    return res.status(badInput ? 400 : 500).json({ error: badInput
      ? error.message : '附件保存失败，这条消息没有收下。' });
  }

  function offer(req, res, cfg, pending) {
    let store, saved;
    try {
      const { message = '', attachments, clientMessageId, source } = req.body || {};
      const prior = pending.find(cfg.id, clientMessageId);
      if (prior) return res.json({ ok: true, dmId: prior });
      if (attachments !== undefined) {
        store = storeFor(cfg, true);
        saved = store.save(attachments);
      }
      const metadata = { dm: true, ...(source ? { source } : {}),
        ...(saved?.records.length ? { attachments: saved.records } : {}) };
      if (req.mousecrewAuth?.kind === 'device' && manager.deps.identity.relay?.enabled(cfg.workspaceIdentity.id)) {
        notePresence(cfg.id);
      }
      const { dmId } = pending.offer({ id: cfg.id, message, metadata, clientMessageId,
        ts: new Date().toISOString() });
      return res.json({ ok: true, dmId });
    } catch (error) { return storageFailure(res, error, store, saved); }
  }

  function post(req, res) {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (!mayRead(req)) return res.status(403).json({ error: 'forbidden' });
    const { content, replyPairId, attachments } = req.body || {};
    if (!content && !(cfg.bridged && Array.isArray(attachments) && attachments.length)) {
      return res.status(400).json({ error: 'content required' });
    }
    let store, saved;
    try {
      if (cfg.bridged && attachments !== undefined) {
        store = storeFor(cfg, true);
        saved = store.save(attachments);
      }
      postDm(cfg.id, content || '', replyPairId, saved?.records || []);
      return res.json({ ok: true });
    } catch (error) { return storageFailure(res, error, store, saved); }
  }

  async function read(req, res) {
    const cfg = manager.get(req.params.id);
    if (!cfg) return res.status(404).json({ error: 'unknown agent' });
    if (!mayRead(req)) return res.status(403).json({ error: 'forbidden' });
    const file = req.query.path;
    try {
      if (homeBridge?.config?.kind === 'mousecrew' && cfg.homeIdentity?.id
          && isHomeAttachment(file)) {
        const { bytes } = await readHomeAttachment(manager, homeBridge, cfg.id, file);
        setHeaders(res);
        return res.send(bytes);
      }
      if (cfg.bridged) {
        const bytes = readBytes(storeFor(cfg, false), file);
        setHeaders(res);
        return res.send(bytes);
      }
      if (cfg.transport !== 'local' || !cfg.workDir) {
        return res.status(409).json({ error: 'only local windows have attachment storage' });
      }
      const target = new DmAttachments(cfg.workDir, cfg.id).resolve(file);
      if (!target) return res.status(404).json({ error: 'attachment not found' });
      setHeaders(res);
      return res.sendFile(target);
    } catch (error) {
      const missing = cfg.bridged || isHomeAttachment(file);
      if (missing) return res.status(404).json({ error: '附件现在读不到，请稍后再试。' });
      if (error.statusCode === 400) return res.status(400).json({ error: error.message });
      return res.status(500).json({ error: '附件现在读不到，请稍后再试。' });
    }
  }

  return { offer, post, read };
}

module.exports = { createHomeDmAttachments, attachmentEndpoint, attachmentTimeout,
  projectHomeAttachments, encodeReplyAttachments, readHomeAttachment, isHomeAttachment };
