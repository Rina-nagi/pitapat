const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TextDecoder } = require('node:util');
const { isInside, resolveInsideRoot, revalidateOpenedPath } = require('./path-boundary');
const isProtectedFilePath = require('./is-protected-file-path');
const mousecrewFileView = require('../../kit/core/wash-dirs/mousecrewFileView');
const { TEXT_MIME, BINARY_MIME, imageType, isText } = require('./file-content');
const UploadLocations = require('./upload-locations');
const fileLocation = require('./file-locations');
const { deviceKeysFile } = require('./device-keys');
const { directorySnapshot, LIST_LIMIT } = require('./directory-snapshot-run');

const READ_LIMIT = 256 * 1024;
const IMAGE_LIMIT = 20 * 1024 * 1024;
// HTML 预览的上限（线框会把图塞进页面，远超 READ_LIMIT）。值碰巧和图片上限一样大，语义各自独立。
const PREVIEW_LIMIT = 20 * 1024 * 1024;
const PROTECTED_DIRECTORY = '.mousecrew';
const MOUSECREW_VIEW = mousecrewFileView();

function fileError(message, code, statusCode) {
  const error = new Error(message);
  error.code = code;
  error.statusCode = statusCode;
  return error;
}

function pathSegments(value) {
  return value.split(/[\\/]/).filter(Boolean).map(segment => segment.toLowerCase());
}

// The one protected-path decision (kit mousecrewFileView): request segments
// only touch — release is the .native real target relative to the .native
// location root, so a symlink into the viewable trees opens while anything
// actually landing elsewhere in .mousecrew stays refused.
function isProtectedPath(boundary, protectedRoot, real) {
  const verdict = MOUSECREW_VIEW.decide({
    protectedRoot,
    requestSegs: boundary.requested.split('/').filter(Boolean),
    realSegs: real.segments,
    target: real.target,
    viewable: boundary.viewable,
    isDirectory: fs.statSync(boundary.target).isDirectory(),
  });
  return verdict === 'refused';
}

function readPrefix(file, authorize) {
  const pathStat = fs.statSync(file);
  if (!pathStat.isFile()) throw fileError('path is not a file', 'not_file', 400);
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(descriptor, { bigint: true });
    if (!stat.isFile()) throw fileError('path is not a file', 'not_file', 400);
    const boundary = authorize(stat);
    const bytes = Buffer.alloc(Math.min(Number(stat.size), READ_LIMIT));
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (!read) break;
      offset += read;
    }
    return { bytes: bytes.subarray(0, offset), stat, boundary };
  } finally {
    fs.closeSync(descriptor);
  }
}

function readWhole(file, authorize, limitBytes) {
  const pathStat = fs.statSync(file);
  if (!pathStat.isFile()) throw fileError('path is not a file', 'not_file', 400);
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(descriptor, { bigint: true });
    if (!stat.isFile()) throw fileError('path is not a file', 'not_file', 400);
    const boundary = authorize(stat);
    if (stat.size > limitBytes) {
      throw fileError(`file is ${stat.size} bytes, over the ${limitBytes}-byte limit`, 'too_large', 413);
    }
    // The bytes we send must come from this same verified open — never reopen by path.
    // An early EOF means the file shrank underneath us: fail, don't serve half a file.
    const bytes = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < bytes.length) {
      const read = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (!read) throw fileError('file changed while it was being read', 'file_changed', 409);
      offset += read;
    }
    return { bytes, stat, boundary };
  } finally {
    fs.closeSync(descriptor);
  }
}

function readWholeImage(file, authorize) {
  return readWhole(file, authorize, IMAGE_LIMIT);
}

function sanitizeFsError(error) {
  // Domain errors (fileError) already carry safe messages. Raw fs errors do not:
  // their message embeds the absolute server path — translate at the output boundary.
  if (error && error.statusCode) return error;
  switch (error && error.code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return fileError('path does not exist', 'path_not_found', 404);
    case 'EACCES':
    case 'EPERM':
      return fileError('permission denied reading the file', 'permission_denied', 403);
    default:
      return fileError('could not read the file', 'read_failed', 500);
  }
}

// 后台自己存秘密的路径（令牌、手机钥匙、数据目录）。只记 resolve 后的原路径；
// realpath 不预存——秘密的生命周期会动（还没生成 → 生成、软链中途换目标），
// 快照只在构造那一刻成立，判定时要现算才对齐「当前有效的秘密位置」。
function protectedEntry(rawPath) {
  return { resolved: path.resolve(rawPath) };
}

function formatFile({ location, requested, name, bytes, size, modifiedAt, extension }) {
  const prefix = bytes.subarray(0, READ_LIMIT);
  const mimeType = imageType(prefix);
  const truncated = prefix.length < size;
  const base = { location, path: requested, name, size: Number(size), modifiedAt };
  if (mimeType) {
    return { ...base, type: 'image', mimeType, encoding: 'base64', content: prefix.toString('base64'),
      returnedBytes: prefix.length, truncated };
  }
  if (isText(prefix, extension, truncated)) {
    const content = new TextDecoder('utf-8').decode(prefix, { stream: truncated });
    return { ...base, type: 'text', mimeType: TEXT_MIME.get(extension) || 'text/plain',
      encoding: 'utf8', content, returnedBytes: Buffer.byteLength(content), truncated };
  }
  return { ...base, type: 'binary', mimeType: BINARY_MIME.get(extension) || 'application/octet-stream',
    returnedBytes: 0, truncated: size > 0 };
}

class FileBrowser {
  constructor({ getWorkspaces, projectsDir, homeDir, protectedPaths = [], uploads = null }) {
    if (typeof getWorkspaces !== 'function') throw new TypeError('getWorkspaces must be a function');
    this.getWorkspaces = getWorkspaces;
    this.projectsDir = path.resolve(projectsDir);
    this.homeDir = homeDir || os.homedir();
    this.protectedSecrets = protectedPaths.map(protectedEntry);
    this.uploads = uploads;
  }

  // 装配归 file-browser 自己（从 config 起）：窗口的工作目录、群附件的根、秘密路径单子都在这。
  // 那张秘密路径单子 ⛔ 少一项——整盘可读以后，读到它们就等于拿到桌面令牌。
  static fromConfig(config, getAgentConfigs) {
    const dataDir = path.dirname(config.dbPath);
    return new FileBrowser({
      getWorkspaces: () => config.workspaces || [],
      projectsDir: path.resolve(config.projectsDir || path.join(os.homedir(), 'mousecrew', 'projects')),
      protectedPaths: [
        config.tokenFile,
        config.phonesFile,
        config.tokenFile && deviceKeysFile(config.tokenFile),
        config.homeBridge?.tokenFile,
        dataDir,
      ].filter(Boolean),
      uploads: new UploadLocations({ getAgentConfigs, groupUploadDir: dataDir }),
    });
  }

  // target 是 realpath 过的：命中秘密文件本身、或落进秘密目录里，都算秘密（isInside 覆盖「等于」）。
  // 秘密侧的 realpath 在这里现算（每次判定四个路径各一次 syscall，相对一次文件读写可忽略）：
  // 判定那一刻软链指向谁，就保护谁。
  isSecretTarget(target) {
    return this.protectedSecrets.some(({ resolved }) => {
      if (isInside(resolved, target)) return true;
      let real = null;
      try { real = fs.realpathSync(resolved); } catch { /* 还不存在的按原路径挡 */ }
      return real !== null && isInside(real, target);
    });
  }

  locations() {
    const workspaces = this.getWorkspaces();
    return [
      ...workspaces.map(workspace => ({
        id: `workspace:${workspace.id}`,
        kind: 'workspace',
        workspaceId: workspace.id,
        name: workspace.displayName,
      })),
      { id: 'projects', kind: 'projects', name: 'Projects' },
    ];
  }

  location(locationId) {
    return fileLocation(locationId, {
      projectsDir: this.projectsDir, homeDir: this.homeDir,
      getWorkspaces: () => this.getWorkspaces(),
    });
  }

  resolve(locationId, relativePath) {
    const upload = this.uploads ? this.uploads.match(locationId) : null;
    if (upload) return this.uploads.resolve(upload, relativePath);
    const location = this.location(locationId);
    // Only a workspace root's own .mousecrew may open its two directories;
    // projects/disk/home locations and nested .mousecrew trees stay locked.
    const viewable = locationId.startsWith('workspace:');
    if (typeof relativePath === 'string') {
      const requested = pathSegments(relativePath);
      // Spelling gate before resolution: a request naming .mousecrew that is
      // not the released shape is refused by spelling alone — it never
      // matters whether the path exists (missing ones would only 404).
      if (requested.includes(PROTECTED_DIRECTORY) && !MOUSECREW_VIEW.request(requested)) {
        throw fileError(`${PROTECTED_DIRECTORY}/ is protected and cannot be viewed`, 'protected_path', 403);
      }
    }
    if (typeof relativePath === 'string' && isProtectedFilePath(relativePath)) {
      throw fileError('credential filenames are protected and cannot be viewed', 'protected_path', 403);
    }
    const boundary = resolveInsideRoot(location.root, relativePath);
    // Credential names refuse on the request spelling or on the real target
    // name (.native + folded — a real credentialſ.json still names it).
    const real = MOUSECREW_VIEW.real(boundary.root, boundary.target);
    if (isProtectedFilePath.real(real.relative)) {
      throw fileError('credential filenames are protected and cannot be viewed', 'protected_path', 403);
    }
    const protectedRoot = MOUSECREW_VIEW.protectedRoot(real.root);
    boundary.viewable = viewable;
    if (isProtectedPath(boundary, protectedRoot, real)) {
      throw fileError(`${PROTECTED_DIRECTORY}/ is protected and cannot be viewed`, 'protected_path', 403);
    }
    if (this.isSecretTarget(boundary.target) || this.isSecretTarget(real.target)) {
      throw fileError('the server\'s own credential and data files are protected and cannot be viewed', 'protected_path', 403);
    }
    return { location, boundary, protectedRoot };
  }

  revalidate(boundary, openedStat) {
    const refreshed = revalidateOpenedPath(boundary, openedStat);
    refreshed.viewable = boundary.viewable;
    const real = MOUSECREW_VIEW.real(refreshed.root, refreshed.target);
    if (isProtectedFilePath(refreshed.requested) || isProtectedFilePath.real(real.relative)) {
      throw fileError('credential filenames are protected and cannot be viewed', 'protected_path', 403);
    }
    // upload: 位置的附件根可能在秘密单子里的数据目录下（skipServerSecrets 标记由 upload-locations 打上）；
    // 那条分支的根收口在附件根，豁免宽度固定为根。
    if (!boundary.skipServerSecrets && (this.isSecretTarget(refreshed.target) || this.isSecretTarget(real.target))) {
      throw fileError('the server\'s own credential and data files are protected and cannot be viewed', 'protected_path', 403);
    }
    const protectedRoot = MOUSECREW_VIEW.protectedRoot(real.root);
    if (isProtectedPath(refreshed, protectedRoot, real)) {
      throw fileError(`${PROTECTED_DIRECTORY}/ is protected and cannot be viewed`, 'protected_path', 403);
    }
    return { boundary: refreshed, protectedRoot };
  }

  list(locationId, relativePath = '') {
    try {
      const { boundary, protectedRoot } = this.resolve(locationId, relativePath);
      const directoryStat = fs.statSync(boundary.target);
      if (!directoryStat.isDirectory()) throw fileError('path is not a directory', 'not_directory', 400);
      const snapshot = directorySnapshot(
        boundary.target, boundary.root, protectedRoot,
        boundary.requested, boundary.viewable,
      );
      this.revalidate(boundary, snapshot.identity);
      const returned = snapshot.entries;
      return {
        location: locationId,
        path: boundary.requested,
        entries: returned,
        total: snapshot.total,
        returned: returned.length,
        truncated: returned.length < snapshot.total,
      };
    } catch (error) {
      throw sanitizeFsError(error);
    }
  }

  read(locationId, relativePath) {
    // 原生 fs 错误（realpath 撞父目录无权限、打开前被删、chmod 000）的消息带服务器绝对路径——
    // resolve/打开/重核全过程都在 try 里，过一遍翻译再出门
    try {
      const { boundary } = this.resolve(locationId, relativePath);
      const opened = readPrefix(boundary.target, stat => this.revalidate(boundary, stat).boundary);
      return formatFile({ location: locationId, requested: boundary.requested,
        name: boundary.requested.split('/').at(-1) || path.basename(boundary.target),
        bytes: opened.bytes, size: opened.stat.size, modifiedAt: opened.stat.mtime.toISOString(),
        extension: path.extname(opened.boundary.target).toLowerCase() });
    } catch (error) {
      throw sanitizeFsError(error);
    }
  }
  readImage(locationId, relativePath) {
    try {
      const { boundary } = this.resolve(locationId, relativePath);
      const { bytes, stat } = readWholeImage(boundary.target, openedStat => this.revalidate(boundary, openedStat).boundary);
      const mimeType = imageType(bytes);
      if (!mimeType) {
        throw fileError('file is not a supported image (png/jpeg/gif/webp)', 'not_image', 415);
      }
      return { bytes, mimeType, size: Number(stat.size) };
    } catch (error) {
      throw sanitizeFsError(error);
    }
  }
  readWholeHtml(locationId, relativePath) {
    try {
      const { boundary } = this.resolve(locationId, relativePath);
      const extension = path.extname(boundary.target).toLowerCase();
      if (extension !== '.html' && extension !== '.htm') {
        throw fileError('previews are only issued for .html/.htm files', 'not_html', 415);
      }
      const { bytes, stat } = readWhole(boundary.target, openedStat => this.revalidate(boundary, openedStat).boundary, PREVIEW_LIMIT);
      return { bytes, size: Number(stat.size) };
    } catch (error) {
      throw sanitizeFsError(error);
    }
  }

  // 发预览地址前的核：能不能读、是不是 html、超不超限——不读字节，核完就发。
  // 「能不能读」必须真打开一次（stat 不看 mode 位，chmod 000 也 stat 得出）：
  // open + fstat + revalidate 绑定同一次已核的打开，finally 关掉，原生错误走安全翻译。
  checkHtml(locationId, relativePath) {
    try {
      const { boundary } = this.resolve(locationId, relativePath);
      const extension = path.extname(boundary.target).toLowerCase();
      if (extension !== '.html' && extension !== '.htm') {
        throw fileError('previews are only issued for .html/.htm files', 'not_html', 415);
      }
      const descriptor = fs.openSync(boundary.target, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(descriptor, { bigint: true });
        if (!stat.isFile()) throw fileError('path is not a file', 'not_file', 400);
        this.revalidate(boundary, stat);
        if (stat.size > PREVIEW_LIMIT) {
          throw fileError(`file is ${stat.size} bytes, over the ${PREVIEW_LIMIT}-byte limit`, 'too_large', 413);
        }
        return { size: Number(stat.size) };
      } finally {
        fs.closeSync(descriptor);
      }
    } catch (error) {
      throw sanitizeFsError(error);
    }
  }
}

FileBrowser.LIMITS = Object.freeze({ listEntries: LIST_LIMIT, readBytes: READ_LIMIT, imageBytes: IMAGE_LIMIT, previewBytes: PREVIEW_LIMIT });

FileBrowser.formatFile = formatFile;
module.exports = FileBrowser;
