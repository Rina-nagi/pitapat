const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const avatarPngError = require('./avatarPng');

const DEFAULT_NAME = require('./default-profile-name.json');

function profilePaths(userData) {
  if (typeof userData !== 'string' || !userData) throw new TypeError('userData is required');
  return {
    profileFile: path.join(userData, 'profile.json'),
    avatarFile: path.join(userData, 'avatar.png'),
  };
}

function profileName(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError('name must be a non-empty string');
  }
  return value.trim();
}

function avatarRevision(bytes) {
  if (bytes === null) return null;
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function readAvatarFile(file) {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

function readAvatarRevision(file) {
  return avatarRevision(readAvatarFile(file));
}

function avatarRevisionReader() {
  const seen = new Map();
  return (file) => {
    if (!seen.has(file)) seen.set(file, readAvatarRevision(file));
    return seen.get(file);
  };
}

function readProfile(userData, options = {}) {
  const { profileFile, avatarFile } = profilePaths(userData);
  const includeAvatar = options.includeAvatar !== false;
  const includeRevision = options.includeRevision === true;
  let name = DEFAULT_NAME;
  try {
    const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    name = profileName(profile.name);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const avatarBytes = readAvatarFile(avatarFile);
  const revision = avatarRevision(avatarBytes);
  const version = crypto.createHash('sha256')
    .update(JSON.stringify({ name, avatarRevision: revision }))
    .digest('hex');
  const result = { name };
  if (includeAvatar) {
    result.avatar = avatarBytes === null
      ? null
      : `data:image/png;base64,${avatarBytes.toString('base64')}`;
  }
  result.version = version;
  if (includeRevision) result.avatarRevision = revision;
  return result;
}

// 写出去的形状就是读回来的形状（includeAvatar: false, includeRevision: true）：
// 后台写口直接把它回给调用方，写的人拿它跟自己手上的核对。
const apiShape = { includeAvatar: false, includeRevision: true };

function writeAtomically(file, bytes, directory) {
  fs.mkdirSync(directory, { recursive: true });
  const temp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, bytes);
    fs.renameSync(temp, file);
  } catch (error) {
    try { fs.unlinkSync(temp); } catch { /* absent */ }
    throw error;
  }
}

function writeProfileName(userData, name) {
  const value = profileName(name);
  const { profileFile } = profilePaths(userData);
  writeAtomically(profileFile, `${JSON.stringify({ name: value }, null, 2)}\n`, userData);
  return readProfile(userData, apiShape);
}

function writeProfileAvatar(userData, pngBytes) {
  const bytes = Buffer.isBuffer(pngBytes) ? pngBytes : Buffer.from(pngBytes || []);
  const error = avatarPngError(bytes);
  if (error) throw new TypeError(error);
  const { avatarFile } = profilePaths(userData);
  writeAtomically(avatarFile, bytes, userData);
  return readProfile(userData, apiShape);
}

function clearProfileAvatar(userData) {
  const { avatarFile } = profilePaths(userData);
  fs.rmSync(avatarFile, { force: true });
  return readProfile(userData, apiShape);
}

readProfile.profilePaths = profilePaths;
readProfile.profileName = profileName;
readProfile.readAvatarRevision = readAvatarRevision;
readProfile.avatarRevisionReader = avatarRevisionReader;
readProfile.readAvatar = (userData) => readAvatarFile(profilePaths(userData).avatarFile);
readProfile.writeProfileName = writeProfileName;
readProfile.writeProfileAvatar = writeProfileAvatar;
readProfile.clearProfileAvatar = clearProfileAvatar;

module.exports = readProfile;
