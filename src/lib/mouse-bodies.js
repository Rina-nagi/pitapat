'use strict';

const fs = require('node:fs');
const { atomicWrite } = require('./atomic-file');
const { pageLimit, encodeCursor, decodeCursor } = require('./list-page');
const conversationScope = require('../../kit/core/conversationArchive/conversationScope');

class MouseBodies {
  constructor({ file, workspaces, bindings, writeBinding, say }) {
    this.file = file;
    this.workspaces = workspaces;
    this.bindings = bindings;
    this.writeBinding = writeBinding;
    this.say = say;
    this.records = new Map();
    this.listeners = new Set();
    this.changeListeners = new Set();
    this.pendingOrigins = new Set();
    this.invalid = false;
    this.load();
  }

  static validMouse(value) {
    return typeof value === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(value);
  }

  static validDevice(value) {
    return typeof value === 'string' && !!value.trim() && value.length <= 128 && !/[\0\r\n]/.test(value);
  }

  static validRecord(record) {
    const origin = record?.origin;
    return record && Object.keys(record).filter(key => key !== 'crossDeviceRelay').sort().join(',') === 'devices,mouse,origin'
      && (record.crossDeviceRelay === undefined || typeof record.crossDeviceRelay === 'boolean')
      && MouseBodies.validMouse(record.mouse) && origin
      && Object.keys(origin).sort().join(',') === 'device,workspaceId'
      && typeof origin.workspaceId === 'string' && !!origin.workspaceId
      && (origin.device === null || MouseBodies.validDevice(origin.device))
      && Array.isArray(record.devices) && record.devices.every(body => body
        && Object.keys(body).sort().join(',') === 'device,keyId'
        && MouseBodies.validDevice(body.device) && MouseBodies.validDevice(body.keyId))
      && new Set(record.devices.map(body => body.device)).size === record.devices.length
      && !record.devices.some(body => body.device === origin.device);
  }

  load() {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data?.version !== 1 || !Array.isArray(data.mice) || !data.mice.every(MouseBodies.validRecord)
        || new Set(data.mice.map(record => record.mouse)).size !== data.mice.length) throw new Error();
      this.records = new Map(data.mice.map(record => [record.mouse, record]));
    } catch (error) {
      if (error.code === 'ENOENT') {
        try { fs.lstatSync(this.file); } catch (missing) { if (missing.code === 'ENOENT') return; }
      }
      this.invalid = true;
      this.say('warn', '鼠的身体登记读不了，按没有身体启动；原文件保留，请修复后重启后台。');
    }
  }

  static publicRecord(record) {
    return structuredClone({ mouse: record.mouse, origin: record.origin, devices: record.devices.map(body => body.device) });
  }

  list(query) {
    const cursor = query.cursor === undefined ? null : decodeCursor(query.cursor);
    if (Object.keys(query).some(key => !['limit', 'cursor'].includes(key))
      || (query.cursor !== undefined && (!cursor || Object.keys(cursor).join(',') !== 'mouse' || !MouseBodies.validMouse(cursor.mouse)))) {
      throw Object.assign(new Error('身体登记的翻页位置不对，请从第一页重新读取。'), { statusCode: 400 });
    }
    const limit = pageLimit(query.limit);
    const mice = [...this.records.values()].sort((left, right) => left.mouse < right.mouse ? -1 : 1)
      .filter(record => cursor === null || record.mouse > cursor.mouse).slice(0, limit + 1);
    return { mice: mice.slice(0, limit).map(MouseBodies.publicRecord),
      nextCursor: mice.length > limit ? encodeCursor({ mouse: mice[limit - 1].mouse }) : null };
  }

  save(records) {
    if (this.invalid) throw Object.assign(new Error('鼠的身体登记读不了，未修改登记，请修复后重启后台。'), { statusCode: 500 });
    try {
      atomicWrite(fs, this.file, JSON.stringify({ version: 1, mice: [...records.values()] }) + '\n');
    } catch {
      throw Object.assign(new Error('鼠的身体登记保存失败，这次修改没有生效。'), { statusCode: 500 });
    }
    this.records = records;
  }

  isRegistered(mouse) {
    return this.records.has(mouse);
  }

  localOriginMouse(workspaceId) {
    return [...this.records.values()].find(record => record.origin.device === null
      && record.origin.workspaceId === workspaceId)?.mouse ?? null;
  }

  originalFor(mouse, bindings) {
    const local = this.workspaces().find(workspace => workspace.homeIdentity?.id === mouse);
    if (local) return { workspaceId: local.id, device: null };
    const member = bindings.find(record => record.binding?.entries.some(entry => entry.mouse === mouse));
    if (member) return { workspaceId: mouse, device: member.binding.device };
    throw Object.assign(new Error('这只鼠还没有住在家里的工作区或任何成员设备上。'), { statusCode: 409 });
  }

  registration(mouse) {
    return this.records.has(mouse) ? structuredClone(this.records.get(mouse)) : null;
  }

  setRelay(mouse, enabled) {
    this.assertMutable(mouse);
    const previous = this.records.get(mouse);
    if (!previous) throw Object.assign(new Error('要先把这个工作区复制到另一台设备，才能打开。'), { statusCode: 409 });
    this.save(new Map(this.records).set(mouse, { ...previous, crossDeviceRelay: enabled }));
    this.announce(mouse);
    return MouseBodies.publicRecord(this.records.get(mouse));
  }

  assertMutable(mouse) {
    if (this.pendingOrigins.has(mouse)) throw Object.assign(new Error('这只鼠的原身还在迁移，请先重试换原身。'), { statusCode: 409 });
    if (this.invalid) throw Object.assign(new Error('鼠的身体登记读不了，请修复后重启后台。'), { statusCode: 500 });
  }

  originMember(mouse, workspaceId, device) {
    const workspace = this.workspaces().find(held => held.id === workspaceId);
    if (!workspace || workspace.homeIdentity?.id !== mouse)
      throw Object.assign(new Error('目标必须是家本机已认领这只鼠身份的工作区。'), { statusCode: 409 });
    const member = this.bindings().find(held => held.binding?.device === device);
    if (!member) throw Object.assign(new Error('来源台还不是这个家的成员。'), { statusCode: 409 });
    return member;
  }

  planOrigin(mouse, workspaceId, device) {
    this.assertMutable(mouse);
    const member = this.originMember(mouse, workspaceId, device);
    const previous = this.registration(mouse);
    if (previous?.devices.some(body => body.device === device))
      throw Object.assign(new Error('来源台已是这只鼠登记的身体，不能再拿它那份换原身。'), { statusCode: 409 });
    if (previous?.origin.device === null && previous.origin.workspaceId !== workspaceId)
      throw Object.assign(new Error('这只鼠已有另一个家本机工作区当原身。'), { statusCode: 409 });
    return { previous, record: { ...(previous || {}), mouse, origin: { workspaceId, device: null },
      devices: [...(previous?.devices || []), { device, keyId: member.id }] } };
  }

  holdOrigin(mouse, previous) {
    this.pendingOrigins.add(mouse);
    const records = new Map(this.records);
    if (previous) records.set(mouse, previous);
    else records.delete(mouse);
    this.records = records;
  }

  commitOrigin({ record, previous, device }, action) {
    let result;
    try {
      const member = this.originMember(record.mouse, record.origin.workspaceId, device);
      if (!record.devices.some(body => body.device === device && body.keyId === member.id))
        throw Object.assign(new Error('来源台的设备绑定已改变，未迁移数据，请先检查这笔未完成的迁移。'), { statusCode: 409 });
      this.save(new Map(this.records).set(record.mouse, record));
      result = action();
    } catch (error) {
      this.holdOrigin(record.mouse, previous);
      throw error;
    }
    this.pendingOrigins.delete(record.mouse);
    this.announce(record.mouse);
    return result;
  }

  restoreOrigin({ mouse, previous }, discard) {
    const records = new Map(this.records);
    if (previous) records.set(mouse, previous);
    else records.delete(mouse);
    this.save(records);
    discard();
    this.pendingOrigins.delete(mouse);
  }

  onChanged(listener) {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  announce(mouse) {
    for (const listener of this.changeListeners) listener(mouse);
  }

  registerOrigin(mouse, device) {
    this.assertMutable(mouse);
    if (!this.bindings().some(held => held.binding?.device === device)) {
      throw Object.assign(new Error('来源台还不是这个家的成员。'), { statusCode: 409 });
    }
    const previous = this.registration(mouse);
    if (previous) {
      if (previous.origin.device !== device) throw Object.assign(new Error('这只鼠的原身已在别处。'), { statusCode: 409 });
      return MouseBodies.publicRecord(previous);
    }
    const record = { mouse, origin: { workspaceId: mouse, device }, devices: [] };
    this.save(new Map(this.records).set(mouse, record));
    this.announce(mouse);
    return MouseBodies.publicRecord(record);
  }

  add(mouse, device) {
    this.assertMutable(mouse);
    const bindings = this.bindings();
    const member = bindings.find(record => record.binding?.device === device);
    if (!member) {
      throw Object.assign(new Error('这台设备还不是这个家的成员，请先绑定设备钥匙和台号。'), { statusCode: 409 });
    }
    const previous = this.records.get(mouse);
    const origin = previous?.origin || this.originalFor(mouse, bindings);
    if (origin.device === device) throw Object.assign(new Error('这台就是这只鼠原来住的设备，不能再加成身体。'), { statusCode: 409 });
    const registered = previous?.devices.find(body => body.device === device);
    if (registered?.keyId === member.id) {
      this.announce(mouse);
      return MouseBodies.publicRecord(previous);
    }
    const body = { device, keyId: member.id };
    const devices = previous?.devices.map(held => held.device === device ? body : held) || [];
    if (!registered) devices.push(body);
    const record = { ...previous, mouse, origin, devices };
    const records = new Map(this.records).set(mouse, record);
    this.save(records);
    this.announce(mouse);
    return MouseBodies.publicRecord(record);
  }

  remove(mouse, device) {
    this.assertMutable(mouse);
    const previous = this.records.get(mouse);
    const body = previous?.devices.find(held => held.device === device);
    if (!body) return false;
    let grantRemoved = false;
    let active;
    try {
      active = this.view().contains(mouse, device);
      const held = active ? this.bindings().find(record => record.id === body.keyId) : null;
      if (held?.binding.entries.some(entry => entry.mouse === mouse)) {
        this.writeBinding(held.id, { device, entries: held.binding.entries.filter(entry => entry.mouse !== mouse) });
        grantRemoved = true;
      }
    } catch {
      throw Object.assign(new Error('身体授权收回失败，登记和窗口没有修改。'), { statusCode: 500 });
    }
    const record = { ...previous, devices: previous.devices.filter(held => held.device !== device) };
    try {
      this.save(new Map(this.records).set(mouse, record));
    } catch (error) {
      if (!grantRemoved) throw error;
      throw Object.assign(new Error('身体授权已收回，但登记没有保存；请重试删除，原身体仍可重新推名册。'), { statusCode: 500 });
    }
    if (active) for (const listener of this.listeners) listener(mouse, device);
    return true;
  }

  onRemoved(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  view() {
    const records = this.records;
    let keys;
    const contains = (mouse, device) => {
      const record = records.get(mouse);
      if (!record) return false;
      if (record.origin.device === device) return true;
      const body = record.devices.find(held => held.device === device);
      if (!body) return false;
      keys ||= new Map(this.bindings().filter(held => held.binding).map(held => [held.binding.device, held.id]));
      return keys.get(device) === body.keyId;
    };
    return {
      contains,
      sameBodies: (mouse, device, otherMouse, otherDevice) => mouse === otherMouse && device !== otherDevice
        && contains(mouse, device) && contains(mouse, otherDevice),
      scopeFor: (mouse, device) => {
        if (!contains(mouse, device)) return null;
        const { origin } = records.get(mouse);
        return conversationScope({ workspace: origin.workspaceId, workspaceIdentity: { id: origin.workspaceId },
          bridged: origin.device !== null, bridgedDevice: origin.device });
      },
      localWorkspaceFor: window => {
        const mouse = window.workspaceIdentity?.id;
        const record = records.get(mouse);
        return window.bridged && record?.origin.device === null && contains(mouse, window.bridgedDevice)
          ? record.origin.workspaceId : null;
      },
    };
  }

  static sameName(left, right) {
    return String(left).trim().toLowerCase() === String(right).trim().toLowerCase();
  }

  static mouseOf(window) {
    return window.mouse || window.workspaceIdentity?.id || window.homeIdentity?.id;
  }

  static aliasClashes(bodies, name, entry, device, held, otherDevice, names) {
    return !bodies?.sameBodies(entry.mouse, device, MouseBodies.mouseOf(held), otherDevice)
      && names.some(other => MouseBodies.sameName(name, other));
  }

  static bindingClash(bodies, entry, device, held, otherDevice) {
    return MouseBodies.clash(bodies, entry, device, held, otherDevice, [held.id, held.name], false)
      ?? (!bodies?.sameBodies(entry.mouse, device, held.mouse, otherDevice)
        && MouseBodies.sameName(entry.mouse, held.mouse) ? held.id : null);
  }

  static clash(bodies, entry, device, held, otherDevice, names, checkMouse) {
    if (MouseBodies.sameName(entry.id, held.id)) return entry.id;
    if (bodies?.sameBodies(entry.mouse, device, MouseBodies.mouseOf(held), otherDevice)) return null;
    return [entry.id, entry.name, ...(checkMouse ? [entry.mouse] : [])]
      .find(name => names.some(other => MouseBodies.sameName(name, other))) ?? null;
  }
}

module.exports = MouseBodies;
