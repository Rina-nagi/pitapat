const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const renderHomeReplyHint = require('./home-reply-hint');

const INLINE_LIMIT = 600;

class HomeEnvelope {
  constructor({ directory, attachments, get, kind, dmReplyHint }) {
    this.directory = path.join(directory, 'home-inbox');
    this.attachments = attachments;
    this.get = get;
    this.kind = kind;
    this.dmReplyHint = dmReplyHint;
  }

  async render(batch) {
    const prepared = [];
    for (const item of batch) prepared.push({ ...item, attachments: await this.attachments.prefetch(item.attachments,
      item.kind === 'dm' ? item.receiptTarget || item.target : null) });
    if (prepared[0].kind === 'dm') return this._dm(prepared[0]);
    const last = new Map();
    const key = item => item.sender === 'system' && item.orderRef?.id && item.orderRef.revision && item.orderRef.kind
      ? JSON.stringify([item.orderRef.id, item.orderRef.revision, item.orderRef.kind]) : null;
    prepared.forEach((item, index) => { if (key(item)) last.set(key(item), index); });
    const shown = prepared.filter((item, index) => !key(item) || last.get(key(item)) === index);
    const body = shown.map((item, index) => {
      const failure = item.deliveryFailure
        ? `⚠️ 这条没送进 ${item.deliveryFailure.destination}：${item.deliveryFailure.reason}（试了 ${item.deliveryFailure.attempts} 次）\n`
        : '';
      return `── ${index + 1}/${shown.length} · ${item.sender || '?'} · ${item.queuedAt || '时刻未记录'} ──\n${failure}${item.content || ''}`
        + this.attachments.render(item.attachments);
    }).join('\n\n');
    const tag = this._room(prepared[0].room);
    const collapsed = prepared.length - shown.length;
    const heading = `[${tag}] 【idle 合批：${prepared.length} 条待投消息 → 1 次注入`
      + `${collapsed ? `；同单同 revision 同类机械通知收敛 ${collapsed} 条` : ''}】`;
    const snapshot = await this._snapshot(prepared);
    const full = `${heading}\n${body}\n\n${snapshot}`;
    if (body.length <= INLINE_LIMIT) return full;
    const file = this._persist(prepared[0], 'group-batch', tag, full);
    return `${heading}\n（正文 ${body.length} 字，下面只是前 ${INLINE_LIMIT} 字，`
      + `⚠️ 回复前必须先读全文：${file}）\n${body.slice(0, INLINE_LIMIT)}……\n\n${snapshot}`;
  }

  _dm(item) {
    const body = item.content;
    const file = body.length > INLINE_LIMIT ? this._persist(item, item.sender, '私聊', body) : null;
    const head = file ? `[私聊] ${item.sender}（全文 ${body.length} 字，下面只是前 ${INLINE_LIMIT} 字的摘要，⚠️ 回复前必须先读全文：${file}）`
      : `[私聊] ${item.sender}`;
    // 外面那种家的回话方式由 replyHints 给；不配就不提。
    // 发言身份取收件身份：副窗在家里的身份带后缀，家那头认不出。
    const reply = this.kind === 'mousecrew'
      ? '——回复：你这一轮最后的回复会自动回到家里这段私聊，不用另外发'
      : this.dmReplyHint ? `——回复：${renderHomeReplyHint(this.dmReplyHint,
        { name: item.target, as: item.receiptTarget || item.target })}` : null;
    return `${head}${reply ? `  ${reply}` : ''}\n──────── 以下是 ${item.sender} 说的话 ────────\n`
      + (file ? `${body.slice(0, INLINE_LIMIT)}……` : body) + this.attachments.render(item.attachments);
  }

  _persist(item, sender, tag, content) {
    const directory = path.join(this.directory, `window-${encodeURIComponent(item.windowId)}`);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(directory).isDirectory()) throw new Error('home_inbox_directory_invalid');
    const file = path.join(directory, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.txt`);
    fs.writeFileSync(file, `来自 ${sender}（${tag}）\n\n${content}\n`, { mode: 0o600 });
    return file;
  }

  _room(room) { return room === 'group-lounge' ? '闲聊群' : !room || room === 'group-dev' ? '工单群' : room; }

  async _snapshot(batch) {
    const ids = [...new Set(batch.flatMap(item => item.orderRef?.mentions || []))];
    const line = value => String(value == null ? '' : value).replace(/[\r\n]+/g, ' ').trim();
    const rows = await Promise.all(ids.map(async id => {
      let order;
      try { order = await this.get(`/api/orders/${id}`); }
      catch (error) { return `${id}：未取得（${error.code || '读取失败'}）`; }
      let audit = null, auditError = null;
      if (order && (order.audit_revision !== undefined || order.frozen !== undefined)) {
        try { audit = await this.get(`/api/orders/${id}/audit-state`); }
        catch (error) { auditError = error.code || '读取失败'; }
      }
      const parts = [id, line(order?.status || '状态未提供')];
      const updated = line(order?.updated_at || '');
      if (updated) parts.push(`updated ${updated}`);
      if (order?.frozen) {
        const revision = String(audit?.audit_revision ?? order.audit_revision ?? order.revision ?? '').trim();
        parts.push(/^[1-9]\d*$/.test(revision) ? `rev${revision}` : 'rev未形成');
        const head = audit?.snapshot?.commit_hash ?? audit?.snapshot?.head;
        parts.push(auditError ? `frozen_head未取得（${auditError}）` : head ? `frozen_head ${line(head)}` : 'frozen_head未提供');
      }
      return parts.join('｜');
    }));
    return `【flush 时 live 工单快照 · ${new Date().toISOString()}】\n${rows.length ? rows.join('\n') : '未引用可识别工单'}`;
  }
}

module.exports = HomeEnvelope;
