const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const avatarPngError = require('../../kit/avatarPng');
const readProfile = require('../../kit/profile');

class ProfileService {
  constructor(userData) {
    this.directory = userData;
    this.sidebarFile = path.join(userData, 'sidebar-profile.json');
  }

  getProfile() {
    return readProfile(this.directory);
  }

  setProfileName(name) {
    readProfile.writeProfileName(this.directory, name);
    return this.getProfile();
  }

  setProfileAvatar(pngBytes) {
    const bytes = Buffer.isBuffer(pngBytes) ? pngBytes : Buffer.from(pngBytes || []);
    readProfile.writeProfileAvatar(this.directory, bytes);
    return this.getProfile();
  }

  clearProfileAvatar() {
    readProfile.clearProfileAvatar(this.directory);
    return this.getProfile();
  }

  readSidebarProfile() {
    let saved;
    try {
      saved = JSON.parse(fs.readFileSync(this.sidebarFile, 'utf8'));
      if (!saved || typeof saved.synced !== 'boolean') throw new TypeError('invalid sync setting');
      if (!saved.synced) {
        readProfile.profileName(saved.name);
        if (saved.avatar !== null) {
          if (typeof saved.avatar !== 'string' || !saved.avatar.startsWith('data:image/png;base64,')) throw new TypeError('invalid avatar');
          const error = avatarPngError(Buffer.from(saved.avatar.slice(22), 'base64'));
          if (error) throw new TypeError(error);
        }
      }
    } catch (error) {
      const profile = this.getProfile();
      return { profile: { name: profile.name, avatar: profile.avatar }, synced: true,
        error: error.code === 'ENOENT' ? null : { code: 'sidebar_profile_unreadable', message: '侧栏资料或同步设置读不出来，暂时显示我的资料；原文件没有改动。请重新设置同步。' } };
    }
    const profile = saved.synced ? this.getProfile() : saved;
    return { profile: { name: profile.name, avatar: profile.avatar }, synced: saved.synced, error: null };
  }

  sidebarReply(action, code, message) {
    try {
      action?.();
      return { ok: true, value: this.readSidebarProfile() };
    } catch {
      return { ok: false, error: { code, message } };
    }
  }

  writeSidebarProfile(value) {
    fs.mkdirSync(this.directory, { recursive: true });
    const temp = `${this.sidebarFile}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
      fs.renameSync(temp, this.sidebarFile);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* absent */ }
      throw error;
    }
  }

  getSidebarProfile() {
    return this.sidebarReply(null, 'sidebar_profile_read_failed', '侧栏资料暂时读不到，请再试一次。');
  }

  setProfileSync(synced) {
    return this.sidebarReply(() => {
      if (typeof synced !== 'boolean') throw new TypeError('synced must be a boolean');
      const current = this.readSidebarProfile();
      if (current.synced === synced && !current.error) return;
      if (synced) this.getProfile();
      this.writeSidebarProfile(synced ? { synced: true } : { synced: false, ...current.profile });
    }, 'profile_sync_failed', '同步设置没有保存成功，仍保留原来的资料和同步设置，请再试一次。');
  }

  setSidebarName(name) {
    return this.sidebarReply(() => {
      const value = readProfile.profileName(name), current = this.readSidebarProfile();
      if (current.synced) this.setProfileName(value);
      else this.writeSidebarProfile({ synced: false, ...current.profile, name: value });
    }, 'sidebar_profile_write_failed', '侧栏名字没有保存成功，请再试一次。');
  }

  setSidebarAvatar(pngBytes) {
    return this.sidebarReply(() => {
      const bytes = Buffer.isBuffer(pngBytes) ? pngBytes : Buffer.from(pngBytes || []);
      const error = avatarPngError(bytes);
      if (error) throw new TypeError(error);
      const current = this.readSidebarProfile();
      if (current.synced) this.setProfileAvatar(bytes);
      else this.writeSidebarProfile({ synced: false, ...current.profile, avatar: `data:image/png;base64,${bytes.toString('base64')}` });
    }, 'sidebar_profile_write_failed', '侧栏头像没有保存成功，请再试一次。');
  }

  clearSidebarAvatar() {
    return this.sidebarReply(() => {
      const current = this.readSidebarProfile();
      if (current.synced) this.clearProfileAvatar();
      else this.writeSidebarProfile({ synced: false, ...current.profile, avatar: null });
    }, 'sidebar_profile_write_failed', '侧栏头像没有清除成功，请再试一次。');
  }
}

module.exports = ProfileService;
