export const phoneDevicePrefix = 'mousecrew.phone.device:';

export function phoneDeviceAddress(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('设备地址不是 HTTPS 根地址。');
  return url.origin;
}

export function phoneDeviceKey(id) {
  return phoneDevicePrefix + encodeURIComponent(id);
}

export function readPhoneDevices(storage, home) {
  const devices = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (!key?.startsWith(phoneDevicePrefix)) continue;
    try {
      const row = JSON.parse(storage.getItem(key));
      const baseUrl = phoneDeviceAddress(row.baseUrl);
      if (baseUrl === home || row.id !== baseUrl || key !== phoneDeviceKey(row.id) || typeof row.name !== 'string' || !row.name.trim() || typeof row.token !== 'string' || !row.token) continue;
      if (row.residenceDevice !== undefined && typeof row.residenceDevice !== 'string') continue;
      devices.push({ id: row.id, name: row.name, baseUrl, token: row.token, residenceDevice: row.residenceDevice || '' });
    } catch {}
  }
  return devices;
}

export function writePhoneDevice(storage, row) {
  const key = phoneDeviceKey(row.id), value = JSON.stringify(row);
  storage.setItem(key, value);
  if (storage.getItem(key) !== value) throw new Error('手机存不住这台设备，请允许网站存储后在电脑上重新连接。');
}

export function clearPhoneDevices(storage) {
  const keys = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(phoneDevicePrefix)) keys.push(key);
  }
  for (const key of keys) storage.removeItem(key);
}
