const fs = require('node:fs');
const path = require('node:path');
const judgeMousecrewWritePath = require('../../kit/core/mousecrew-write/judgeMousecrewWritePath');
const describeMousecrewWriteRefusal = require('../../kit/core/mousecrew-write/describeMousecrewWriteRefusal');

// The workspace's .mousecrew/ holds sessions, handoffs, uploads and system prompts.
// A `*` .gitignore inside it makes git ignore the whole directory, so a workspace that
// is a git repository never commits it — without touching the user's own .gitignore.
// A .mousecrew that is a link, not a directory, or reads back elsewhere is not written
// into at all: that would land our .gitignore in somebody else's directory. An existing
// file is left byte-for-byte as is (exclusive create); failures only warn.
function ensureMousecrewIgnore(workDir, fsImpl = fs) {
  if (!workDir) return {};
  const directory = path.join(path.resolve(workDir), '.mousecrew');
  const file = path.join(directory, '.gitignore');
  const verdict = judgeMousecrewWritePath(workDir, { fs: fsImpl });
  if (!verdict.ok) {
    const why = describeMousecrewWriteRefusal(verdict);
    return { warning: `.mousecrew/.gitignore not written (${file}): the workspace's ${verdict.at} ${why}` };
  }
  try {
    fsImpl.mkdirSync(directory, { recursive: true, mode: 0o700 });
    fsImpl.writeFileSync(file, '*\n', { flag: 'wx' });
    return { created: file };
  } catch (error) {
    if (error.code === 'EEXIST' && fsImpl.existsSync(file)) return {};
    return { warning: `.mousecrew/.gitignore not written (${file}): ${error.message}` };
  }
}

module.exports = ensureMousecrewIgnore;