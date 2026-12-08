import React, { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Field from './Field.jsx';
import Button from './Button.jsx';
import FileGrid from './FileGrid.jsx';
import { addressKey, breadcrumbs, deviceFileRoot } from './fileAddress.js';
import { deviceStateText } from './deviceConnection.js';
import { createWorkspaceDocPickerReader } from './workspaceDocPickerReader.js';
import './files.css';

const home = deviceId => ({ ...deviceFileRoot(deviceId), location: { id: 'home', name: '家目录' } });
export default function WorkspaceDocPicker({ client, devices, deviceClient, part, disabled, onSelect, onError, onClose }) {
  const [address, setAddress] = useState(() => home(client.device().id)), [data, setData] = useState(null);
  const [selected, setSelected] = useState(null), [loading, setLoading] = useState(true), [reading, setReading] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const scope = useRef(null), callbacks = useRef(null);
  callbacks.current = { onSelect, onError, device: devices.find(value => value.id === address.deviceId) };
  const device = devices.find(value => value.id === address.deviceId);
  const source = address.deviceId === client.device().id ? client : deviceClient(address.deviceId);
  const connected = device?.state === 'ready' && device.enabled !== false;
  const key = addressKey(address), files = source?.fileService;
  useEffect(() => {
    const reader = createWorkspaceDocPickerReader(source, address, connected);
    scope.current = reader;
    setReading(false); setData(null); setSelected(null); setLoading(true); setError('');
    reader.subscribeDirectory(({ data, error, loading }) => { setData(data); setError(error); setLoading(loading); });
    let copied, rejected;
    reader.subscribeFile(({ data, error, reading }) => {
      setReading(reading); setError(error);
      const { onSelect, onError, device } = callbacks.current;
      if (data && data !== copied) onSelect(data.content, `${device.kind === 'local' ? '这台电脑' : device.name}的 ${data.name} 拷来`);
      if (error && error !== rejected) onError(error);
      copied = data; rejected = error;
    });
    void reader.browse();
    return () => { scope.current = null; reader.dispose(); };
  }, [key, source, connected, retry]);
  const navigate = next => {
    if (reading || disabled) return;
    if (addressKey(next) !== key) { scope.current?.dispose(); scope.current = null; }
    setSelected(null); setAddress(next);
  };
  const open = entry => {
    if (disabled || reading || !connected || entry.restricted || entry.unavailable) return;
    setError('');
    if (!address.location) navigate({ ...deviceFileRoot(address.deviceId), location: entry.location });
    else if (entry.kind === 'directory') navigate({ ...address, path: [address.path, entry.name].filter(Boolean).join('/') });
    else setSelected(entry);
  };
  const useFile = () => { if (selected && !disabled && connected) return scope.current?.copy(selected); };
  const locations = data?.locations && [{ id: 'home', name: '家目录' }, ...data.locations.filter(value => value.kind === 'workspace')].map(location => ({ id: location.id, location, name: location.name, kind: 'directory' }));
  const entries = locations || data?.directory?.entries;
  return <Dialog className="workspace-doc-picker" title={`选择：${part.editor}`} titleId="workspace-doc-picker-title" closeLabel="关闭文件选择" onCloseRequest={onClose} actions={<><Button onClick={onClose}>取消</Button><Button variant="primary" disabled={disabled || !selected || !connected || loading} busy={reading} onClick={useFile}>用这份</Button></>}>
    <p className="settings-note">选已有文件，不搬走、不覆盖原文件。只拷一次，不跟原文件联动。</p>
    <div className="workspace-doc-picker-layout"><aside><Field as="select" label="设备" id="workspace-doc-source-device" value={address.deviceId} disabled={disabled || reading} onChange={event => navigate(home(event.target.value))}>{devices.map(value => <option key={value.id} value={value.id} disabled={value.state !== 'ready' || value.enabled === false}>{value.kind === 'local' ? '这台电脑' : value.name}{value.state !== 'ready' || value.enabled === false ? ` · ${deviceStateText(value)}` : ''}</option>)}</Field><Button variant="ghost" disabled={disabled || reading} onClick={() => navigate(deviceFileRoot(address.deviceId))}>家目录与工作区</Button></aside>
      <div className="workspace-doc-picker-content"><nav className="workspace-doc-picker-path" aria-label="说明书文件路径">{breadcrumbs(address).map((crumb, index) => <Button key={index} size="compact" variant="ghost" disabled={disabled || reading} onClick={() => navigate(crumb.address)}>{crumb.label}</Button>)}</nav>
        {loading && <LoadingState>正在读取…</LoadingState>}
        {entries && <div className="file-directory"><FileGrid entries={entries} files={files} address={address} onOpen={open} />{!entries.length && <EmptyState>这个文件夹是空的。</EmptyState>}{data.directory?.truncated && <p className="settings-note">一共 {data.directory.total} 项，这里只显示前 {data.directory.returned} 项。</p>}</div>}
        {selected && <p role="status">已选：{selected.name}</p>}
        {error && <ErrorState>{error}</ErrorState>}
        {!loading && <Button variant="ghost" disabled={disabled || reading} onClick={() => { scope.current?.dispose(); scope.current = null; setRetry(value => value + 1); }}>刷新文件夹</Button>}
      </div>
    </div>
  </Dialog>;
}
