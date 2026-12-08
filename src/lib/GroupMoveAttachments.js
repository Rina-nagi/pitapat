'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const DmAttachments = require('./dm-attachments');

const CHUNK_BYTES = 192 * 1024;
const fail = code => { throw Object.assign(new Error(code), { code }); };

class GroupMoveAttachments {
  constructor(store, directory) {
    this.store = store;
    this.files = new DmAttachments(directory, 'group');
    store.db.exec(`CREATE TABLE IF NOT EXISTS group_move_files (
      device TEXT NOT NULL, source INTEGER NOT NULL, attachment INTEGER NOT NULL,
      digest TEXT NOT NULL, offset INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY(device, source, attachment, digest, offset))`);
  }

  read({ source, attachment, offset }) {
    if (!Number.isSafeInteger(source) || source < 1 || !Number.isSafeInteger(attachment) || attachment < 0
      || attachment >= DmAttachments.LIMITS.count || !Number.isSafeInteger(offset) || offset < 0
      || offset > DmAttachments.LIMITS.fileBytes) fail('invalid_request');
    const row = this.store.db.prepare("SELECT metadata FROM messages WHERE id = ? AND channel = 'group'").get(source);
    if (!row) fail('source_changed');
    const record = JSON.parse(row.metadata ?? '{}').attachments?.[attachment];
    if (!record) fail('invalid_request');
    const file = this.files.resolve(record.path);
    if (!file) return { missing: true };
    let data;
    try { data = fs.readFileSync(file); }
    catch (error) { if (error.code === 'ENOENT') return { missing: true }; throw error; }
    if (data.length > DmAttachments.LIMITS.fileBytes) fail('row_too_large');
    return { digest: createHash('sha256').update(data).digest('hex'), size: data.length,
      offset, data: data.subarray(offset, offset + CHUNK_BYTES).toString('base64'), done: offset + CHUNK_BYTES >= data.length };
  }

  stage(body) {
    const { device, source, attachment, digest, offset, data } = body;
    if (!Number.isSafeInteger(source) || source < 1 || !Number.isSafeInteger(attachment) || attachment < 0
      || attachment >= DmAttachments.LIMITS.count || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)
      || !Number.isSafeInteger(offset) || offset < 0 || offset > DmAttachments.LIMITS.fileBytes
      || typeof data !== 'string' || Buffer.byteLength(data) > CHUNK_BYTES * 2
      || Buffer.from(data, 'base64').toString('base64') !== data) fail('invalid_request');
    this.store.db.prepare('INSERT OR REPLACE INTO group_move_files VALUES (?, ?, ?, ?, ?, ?)')
      .run(device, source, attachment, digest, offset, data);
    return { imported: 1, duplicate: 0 };
  }

  save(device, source, records, transfers, batches) {
    if (!Array.isArray(records) || !Array.isArray(transfers) || records.length > DmAttachments.LIMITS.count || records.length !== transfers.length) fail('invalid_request');
    return records.map((record, attachment) => {
      const transfer = transfers[attachment];
      if (transfer?.missing === true) return { ...record, path: path.join(this.files.root, `missing-${device.replace(/[^a-z0-9]/gi, '')}-${source}-${attachment}`) };
      if (!transfer || typeof transfer.digest !== 'string' || !/^[a-f0-9]{64}$/.test(transfer.digest)
        || !Number.isSafeInteger(transfer.size) || transfer.size < 0 || transfer.size > DmAttachments.LIMITS.fileBytes) fail('invalid_request');
      const chunks = this.store.db.prepare(`SELECT offset, data FROM group_move_files
        WHERE device = ? AND source = ? AND attachment = ? AND digest = ? ORDER BY offset`)
        .all(device, source, attachment, transfer.digest);
      const buffers = [];
      let size = 0;
      for (const chunk of chunks) {
        if (chunk.offset !== size) fail('count_mismatch');
        const buffer = Buffer.from(chunk.data, 'base64');
        size += buffer.length;
        if (size > DmAttachments.LIMITS.fileBytes) fail('row_too_large');
        buffers.push(buffer);
      }
      const bytes = Buffer.concat(buffers);
      if (size !== transfer.size || createHash('sha256').update(bytes).digest('hex') !== transfer.digest) fail('count_mismatch');
      const saved = this.files.save([{ name: record.name, type: record.type, data: bytes.toString('base64') }]);
      batches.push(saved.batchDirectory);
      return { ...record, path: saved.records[0].path };
    });
  }
}

GroupMoveAttachments.CHUNK_BYTES = CHUNK_BYTES;
module.exports = GroupMoveAttachments;
