// 附件位置：upload:<窗口 id> 与 upload:group。按需可用，不进 locations() 清单。
// 附件根的目录与算法归 dm-attachments（rootFor = 附件读取口认的同一目录、同一软链/存在性判定），
// 这里只调用，不另拼 `.mousecrew/uploads/<id>`。
// 数据目录整个在后台秘密单子上，群附件根在数据目录里：对秘密挡板的「开口」就是 upload 分支本身，
// 宽度固定为附件根——resolveInsideRoot 的 realpath 包容挡 .. 与软链逃逸，豁免不留可调宽度。
const fs = require('node:fs');
const path = require('node:path');
const { resolveInsideRoot } = require('./path-boundary');
const isProtectedFilePath = require('./is-protected-file-path');
const DmAttachments = require('./dm-attachments');

const PREFIX = 'upload:';

function uploadError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

class UploadLocations {
  constructor({ getAgentConfigs, groupUploadDir }) {
    if (typeof getAgentConfigs !== 'function') throw new TypeError('getAgentConfigs must be a function');
    this.getAgentConfigs = getAgentConfigs;
    this.groupUploadDir = groupUploadDir;
  }

  // 不是附件位置回 null；窗口不存在、非本机且未登记、无工作目录或附件根不可用 ⇒ 「位置不存在」。
  // （upload:group 指 App 自己的群的附件根，不与同名窗口共用。）
  match(locationId) {
    if (typeof locationId !== 'string' || !locationId.startsWith(PREFIX)) return null;
    const id = locationId.slice(PREFIX.length);
    if (!id) return null;
    let root;
    if (id === 'group') {
      root = DmAttachments.rootFor(this.groupUploadDir, 'group');
    } else {
      const cfg = this.getAgentConfigs().find(item => item && item.id === id);
      if (cfg?.bridged) {
        try {
          const workDir = DmAttachments.homeDirectory(this.groupUploadDir);
          const stat = fs.lstatSync(workDir);
          if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('attachment_directory_invalid');
          root = DmAttachments.rootFor(workDir, cfg.id);
        } catch {
          throw uploadError(`location "${locationId}" does not exist`, 'location_not_found', 404);
        }
      } else {
        if (!cfg || cfg.transport !== 'local' || !cfg.workDir) throw uploadError(`location "${locationId}" does not exist`, 'location_not_found', 404);
        try {
          root = DmAttachments.rootFor(cfg.workDir, cfg.id);
        } catch {
          throw uploadError(`location "${locationId}" does not exist`, 'location_not_found', 404);
        }
      }
    }
    if (!root) throw uploadError(`location "${locationId}" does not exist`, 'location_not_found', 404);
    return { id: locationId, root, upload: true };
  }

  // 界面手里只有附件记录存的绝对路径：在根里的换成相对路径；根外的一律拒，错误消息不带绝对路径。
  inputPath(root, input) {
    if (typeof input !== 'string' || !path.isAbsolute(input)) return input;
    const relative = path.relative(root, input);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw uploadError('path is outside the selected location', 'outside_root', 403);
    }
    return relative.split(path.sep).join('/');
  }

  resolve(location, relativePath) {
    const input = this.inputPath(location.root, relativePath);
    // 凭证文件名保护对所有位置照旧（开口只针对 .mousecrew/ 段与后台秘密单子）。
    if (typeof input === 'string' && isProtectedFilePath(input)) {
      throw uploadError('credential filenames are protected and cannot be viewed', 'protected_path', 403);
    }
    const boundary = resolveInsideRoot(location.root, input);
    if (isProtectedFilePath(boundary.relative)) {
      throw uploadError('credential filenames are protected and cannot be viewed', 'protected_path', 403);
    }
    // 附件根可能落在后台数据目录（秘密）里：revalidate 时跳过秘密检查，收口靠根包容。
    boundary.skipServerSecrets = true;
    return { location, boundary, protectedRoot: null };
  }
}

module.exports = UploadLocations;
