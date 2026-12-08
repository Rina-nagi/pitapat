const fileRoot = Object.freeze({ location: null, path: '', kind: 'directory' });
export const addressKey = address => JSON.stringify([address.devices, address.deviceId, address.location?.id, address.path, address.kind]);
export const deviceFileRoot = deviceId => ({ ...fileRoot, deviceId });
export const devicesFileRoot = Object.freeze({ ...fileRoot, devices: true });
export const projectDocument = address => {
  const parts = address.path.split('/');
  return address.location?.id === 'projects' && address.kind === 'file' && parts.length === 2 && parts[1].endsWith('.md') ? { project: parts[0], file: parts[1] } : null;
};
export function breadcrumbs(address, devices) {
  const multiple = devices?.length > 1;
  const crumbs = [{ label: '文件', address: multiple ? devicesFileRoot : deviceFileRoot(address.deviceId) }];
  if (multiple && !address.devices) {
    const device = devices.find(value => value.id === address.deviceId);
    crumbs.push({ label: device?.kind === 'local' ? '这台电脑' : device?.name || '设备已不在清单里', address: deviceFileRoot(address.deviceId) });
  }
  if (!address.location) return crumbs;
  crumbs.push({ label: address.location.id === 'projects' ? '项目' : address.location.name, address: { ...address, path: '', kind: 'directory' } });
  address.path.split('/').filter(Boolean).forEach((part, index, parts) => crumbs.push({
    label: part, address: { ...address, path: parts.slice(0, index + 1).join('/'), kind: index === parts.length - 1 ? address.kind : 'directory' },
  }));
  return crumbs;
}
export function navigateHistory(history, address) {
  if (addressKey(history.entries[history.index]) === addressKey(address)) return history;
  const entries = [...history.entries.slice(0, history.index + 1), address];
  return { entries, index: entries.length - 1 };
}
