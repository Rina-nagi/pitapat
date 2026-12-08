const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { attachmentEndpoint } = require('./home-dm-attachments');
const groupAttachments = require('./home-group-attachments');

class HomeAttachments {
  constructor(directory, download, kind) {
    this.directory = path.join(directory, 'home-attachments');
    this.download = download;
    this.kind = kind;
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(this.directory).isDirectory()) throw new Error('home_attachments_directory_invalid');
  }

  async prefetch(raw, target) {
    this.prune();
    const result = [];
    for (const value of Array.isArray(raw) ? raw : []) {
      const native = this.kind === 'mousecrew';
      const url = native && typeof value?.path === 'string'
        ? (target ? attachmentEndpoint(target, value.path) : groupAttachments.attachmentEndpoint(value.path)) : String(value?.url || '');
      let rejected = null;
      if (!value || typeof value !== 'object') rejected = 'bad-shape';
      else if (native ? (typeof value.path !== 'string' || !value.path
          || !Number.isSafeInteger(value.size) || value.size < 1)
        : (!/^\/uploads\/[\w.-]+$/.test(url) || url.includes('..'))) {
        rejected = /^https?:\/\//i.test(url) ? 'external-url' : url.includes('..') ? 'path-traversal' : 'bad-url';
      }
      if (rejected) {
        result.push({ rejected, name: rejected === 'bad-shape' ? '（坏形状）' : String(value.name || url || '（无名）').slice(0, 120) });
        continue;
      }
      const item = { url, name: String(value.name || url.split('/').pop() || '附件').slice(0, 120),
        mime: (native ? value.type : value.mime) ? String(native ? value.type : value.mime).slice(0, 100) : null,
        size: value.size != null && Number.isFinite(Number(value.size)) && Number(value.size) > 0 ? Number(value.size) : null };
      const sanitized = item.name.replace(/[^\w.-]+/g, '_');
      const extension = path.extname(sanitized);
      const urlExtension = native ? extension.toLowerCase() : path.extname(url).toLowerCase();
      const stem = sanitized.slice(0, sanitized.length - extension.length).replace(/^[.\-_]+/, '').replace(/[.\-_]+$/, '').slice(0, 80)
        || (native ? 'file' : path.basename(url, urlExtension) || 'file');
      const name = `${createHash('sha1').update(url).digest('hex').slice(0, 10)}-${stem}${urlExtension || extension.toLowerCase()}`;
      const destination = path.join(this.directory, name);
      const temporary = `${destination}.${randomUUID()}.part`;
      try {
        let exists = false;
        try {
          const stat = fs.lstatSync(destination);
          if (!stat.isFile()) throw new Error('invalid_attachment_file');
          if (native) {
            if (!stat.size || stat.size !== item.size) throw new Error('invalid_attachment_size');
            const descriptor = fs.openSync(destination, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
            try {
              if (fs.readFileSync(descriptor).length !== item.size) throw new Error('invalid_attachment_size');
            } finally { fs.closeSync(descriptor); }
          }
          exists = true;
        } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (!exists) {
          const bytes = await this.download(url);
          if (native && bytes.length !== item.size) throw new Error('invalid_attachment_size');
          fs.writeFileSync(temporary, bytes, { mode: 0o600, flag: 'wx' });
          fs.renameSync(temporary, destination);
        }
        result.push({ ...item, localPath: destination });
      } catch (error) {
        try { fs.unlinkSync(temporary); } catch {}
        result.push({ ...item, error: error.code?.startsWith('http_') ? `HTTP ${error.code.slice(5)}` : '取件失败' });
      }
    }
    this.prune();
    return result;
  }

  prune() {
    const now = Date.now();
    const files = fs.readdirSync(this.directory).map(name => {
      const file = path.join(this.directory, name), stat = fs.lstatSync(file);
      return stat.isFile() ? { file, time: stat.mtimeMs } : null;
    }).filter(Boolean).sort((a, b) => b.time - a.time);
    for (const [index, file] of files.entries()) {
      if (index >= 200 || now - file.time > 7 * 24 * 60 * 60 * 1000) fs.unlinkSync(file.file);
    }
  }

  render(list) {
    const items = Array.isArray(list) ? list.filter(Boolean) : [];
    if (!items.length) return '';
    const lines = items.map(a => {
      if (a.rejected) return `  📎 ${a.name} → ⛔ 附件被拒绝（${a.rejected}：不是本站 /uploads/ 下的文件），未提供。她发了东西但这边拿不到，⛔ 别装作看过。`;
      const meta = [a.mime, Number.isFinite(a.size) ? `${Math.max(1, Math.round(a.size / 1024))}KB` : null].filter(Boolean).join('，');
      const label = `📎 ${a.name}${meta ? `（${meta}）` : ''}`;
      if (a.localPath) return `  ${label} → 本地 ${a.localPath}（用 Read 工具读它）`;
      if (this.kind === 'mousecrew') return `  📎 ${a.name} → ⚠️ 取件失败`;
      return `  ${label} → ⚠️ 取件失败（${a.error || '未预取'}）：服务器路径 ${a.url}。图没拿到，⛔ 别装作看过。`;
    });
    return `\n\n【附件 ${items.length} 个 —— 她发了图，已由 sidecar 取到本地；本地副本超过 7 天由 sidecar 每小时清一次】\n${lines.join('\n')}`;
  }
}

module.exports = HomeAttachments;
