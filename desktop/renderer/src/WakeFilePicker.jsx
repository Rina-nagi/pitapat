import React, { useEffect, useRef, useState } from 'react';
import { ErrorState, LoadingState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import FileGrid from './FileGrid.jsx';
import { breadcrumbs } from './fileAddress.js';
import { fileError } from './fileErrors.js';
import { createWakeLocationsReader, createWakeDirectoryReader } from './wakeFilePickerReader.js';
import { absoluteWakePath } from './wakeFiles.js';
import './files.css';
import './workspace-docs.css';

export default function WakeFilePicker({ client, workspaceId, onSelect, onClose }) {
  const [listing, setListing] = useState(null), [directory, setDirectory] = useState(null);
  const [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const liveListing = useRef(null);
  const address = listing?.client === client && listing.workspaceId === workspaceId ? listing.address : null;
  const device = client.device(), connected = device?.state === 'ready' && device.enabled !== false;
  const showListing = value => { liveListing.current = value; setListing(value); };
  useEffect(() => {
    showListing(null); setError('');
    const reader = createWakeLocationsReader(client, workspaceId);
    reader.subscribe(({ data, error }) => {
      if (error) { showListing(null); setError(fileError(error)); }
      else if (data) showListing({ ...data, client, workspaceId });
    });
    void reader.read();
    return () => { liveListing.current = null; reader.dispose(); };
  }, [client, workspaceId, connected, retry]);
  useEffect(() => {
    setDirectory(null);
    if (!address?.location || !connected) return;
    const reader = createWakeDirectoryReader(client, address);
    reader.subscribe(({ data, error }) => {
      if (error) setError(fileError(error));
      if (data) setDirectory(data);
    });
    void reader.read(); return reader.dispose;
  }, [client, address, connected]);
  const locations = address && listing.workspaces.map(workspace => ({ id: `workspace:${workspace.id}`, name: workspace.displayName || workspace.id, root: workspace.workDir }));
  if (locations?.some(location => location.root?.startsWith('/'))) locations.push({ id: 'disk', name: '整盘', root: '/' });
  const navigate = next => {
    if (!address || liveListing.current !== listing) return;
    setError(''); setDirectory(null); showListing({ ...listing, address: next });
  };
  const open = entry => {
    if (!connected || !address || liveListing.current !== listing || entry.restricted || entry.unavailable) return;
    if (!address.location) navigate({ ...address, location: { id: entry.id, name: entry.name } });
    else if (entry.kind === 'directory') navigate({ ...address, path: [address.path, entry.name].filter(Boolean).join('/') });
    else {
      try { onSelect({ name: entry.name, mode: 'file', path: absoluteWakePath(locations.find(location => location.id === address.location.id)?.root, [address.path, entry.name].filter(Boolean).join('/')), maxBytes: 9000 }); }
      catch (error) { setError(error.message); }
    }
  };
  return <Dialog className="workspace-doc-picker" title="选择开窗文件" titleId="wake-file-picker-title" closeLabel="关闭文件选择" onCloseRequest={onClose} actions={<Button onClick={onClose}>取消</Button>}>
    <p>只选{device?.name || '这台设备'}上的文件，不拷走原文件。每项最多带上 9,000 字节。</p>
    <nav className="workspace-doc-picker-path" aria-label="开窗文件路径">{address && breadcrumbs(address).map((crumb, index) => <Button variant="ghost" size="compact" key={index} onClick={() => navigate(crumb.address)}>{crumb.label}</Button>)}</nav>
    {!connected ? <ErrorState>这台设备没连上，请连上后再选。</ErrorState> : !address || (address.location && !directory && !error) ? !error && <LoadingState>正在读取…</LoadingState> : <div className="file-directory"><FileGrid entries={address.location ? directory?.entries || [] : locations.map(location => ({ ...location, kind: 'directory' }))} files={client.fileService} address={address} onOpen={open} />{directory?.truncated && <p>这里只显示前 {directory.returned} 项，共 {directory.total} 项。</p>}</div>}
    {error && <ErrorState>{error}</ErrorState>}
    <Button variant="ghost" onClick={() => { showListing(null); setError(''); setRetry(value => value + 1); }}>重新读取</Button>
  </Dialog>;
}
