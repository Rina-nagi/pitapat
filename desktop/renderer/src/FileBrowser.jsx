import React, { useEffect, useRef, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from './StatusMessage.jsx';
import { CaretLeftIcon } from '@phosphor-icons/react/dist/csr/CaretLeft';
import { CaretRightIcon } from '@phosphor-icons/react/dist/csr/CaretRight';
import { ArrowClockwiseIcon } from '@phosphor-icons/react/dist/csr/ArrowClockwise';
import FileGrid from './FileGrid.jsx';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import FilePreview from './FilePreview.jsx';
import ProjectCreate from './ProjectCreate.jsx';
import DocumentConfirmation from './DocumentConfirmation.jsx';
import { addressKey, breadcrumbs, deviceFileRoot, devicesFileRoot, navigateHistory, projectDocument } from './fileAddress.js';
import { isImage } from './fileFormat.js';
import { byteSize } from './byteSize.js';
import { fileError } from './fileErrors.js';
import { readAddress } from './fileAddressReader.js';
import { deviceStateText } from './deviceConnection.js';
import { createFileReadSelection } from './fileReadSelection.js';
import Tooltip from './Tooltip.jsx';
import './files.css';

export default function FileBrowser({ deviceId, files: ownFiles, projects: ownProjects, revision = 0, connected: ownConnected, projectsReady: ownProjectsReady, devices, deviceClient, active = true, readOnly = false }) {
  const root = devices?.length > 1 ? devicesFileRoot : deviceFileRoot(devices?.[0]?.id ?? deviceId);
  const [history, setHistory] = useState({ entries: [root], index: 0 }), historyRef = useRef(history);
  const [loaded, setLoaded] = useState(null), [retry, setRetry] = useState(0), [creating, setCreating] = useState(false);
  const directoryRead = useRef(null);
  const stored = history.entries[history.index];
  const address = (stored.devices && devices?.length <= 1) || (!stored.devices && devices && !devices.some(value => value.id === stored.deviceId)) ? root : stored;
  const key = addressKey(address), client = address.devices ? null : deviceClient?.(address.deviceId);
  const device = devices?.find(value => value.id === address.deviceId);
  const files = client?.fileService ?? (address.deviceId === deviceId ? ownFiles : null);
  const projects = client?.projectService ?? (address.deviceId === deviceId ? ownProjects : null);
  const connected = devices ? device?.state === 'ready' && device?.enabled !== false : ownConnected;
  const projectsReady = address.deviceId === deviceId ? ownProjectsReady : connected;
  const images = Boolean(device?.capabilities?.includes('files-image'));
  const version = `${address.deviceId === deviceId ? revision : ''}:${client?.revision()}:${retry}:${connected}:${images}:${active}:${address.devices ? JSON.stringify(devices) : ''}`;
  const navigate = next => {
    const nextHistory = navigateHistory(historyRef.current, next);
    if (nextHistory === historyRef.current) return;
    directoryRead.current?.dispose();
    historyRef.current = nextHistory;
    setHistory(historyRef.current); setCreating(false);
  };
  const travel = delta => {
    const current = historyRef.current, index = current.index + delta;
    if (index < 0 || index >= current.entries.length) return;
    directoryRead.current?.dispose(); historyRef.current = { ...current, index }; setHistory(historyRef.current); setCreating(false);
  };
  const refresh = () => { directoryRead.current?.dispose(); setRetry(value => value + 1); };
  useEffect(() => {
    const read = createFileReadSelection({ key, version }, { loading: true, error: '' }, active ? signal => {
      if (!address.devices && (!connected || !files || !projects)) throw new Error('Disconnected');
      return address.devices ? { devices: [...devices.filter(value => value.kind === 'local'), ...devices.filter(value => value.kind !== 'local')].map(value => ({ id: value.id, deviceId: value.id, name: value.kind === 'local' ? '这台电脑' : value.name, kind: 'device', local: value.kind === 'local', unavailable: value.state !== 'ready' || value.enabled === false, description: value.state === 'ready' ? '' : deviceStateText(value) })) } : readAddress(address, files, projects, { images, signal });
    } : null, { formatError: error => fileError(error, address.size) });
    directoryRead.current = read;
    void read.start(next => setLoaded(previous => ({ ...next, data: next.data ?? (active && previous?.key === key && !previous.data?.file?.blob ? previous.data : null) })));
    return read.dispose;
  }, [key, version, files, projects]);
  const current = loaded?.key === key ? loaded : null, data = current?.data;
  const loading = !current || current.version !== version || current.loading;
  const crumbs = breadcrumbs(address, devices), directDocument = projectDocument(address);
  const projectRoot = address.location?.id === 'projects' && !address.path;
  const open = entry => {
    if (entry.restricted || entry.unavailable) return;
    if (address.devices) {
      const target = devices.find(value => value.id === entry.deviceId);
      if (target?.state === 'ready' && target.enabled !== false) navigate(deviceFileRoot(target.id));
      return;
    }
    if (!connected) return;
    navigate(!address.location ? { ...deviceFileRoot(address.deviceId), location: entry.location } : { ...address, path: [address.path, entry.name].filter(Boolean).join('/'), kind: entry.kind, size: entry.size });
  };
  const locations = data?.locations?.map(location => ({ id: location.id, location, name: location.id === 'projects' ? '项目' : location.name, kind: 'directory', description: location.id === 'projects' ? '功能地图、架构图' : '工位' }));
  const entries = data?.devices || locations || data?.directory?.entries;
  return <section className="files-page" aria-label="文件浏览">
    <header className="file-toolbar">
      <div className="file-history"><Tooltip><IconButton size="compact" className="file-history-back" aria-label="后退" disabled={history.index === 0} onClick={() => travel(-1)}><CaretLeftIcon size={16} weight="light" /></IconButton></Tooltip><Tooltip><IconButton size="compact" className="file-history-forward" aria-label="前进" disabled={history.index === history.entries.length - 1} onClick={() => travel(1)}><CaretRightIcon size={16} weight="light" /></IconButton></Tooltip></div>
      <nav className="file-breadcrumbs" aria-label="文件路径">{crumbs.map((crumb, index) => <React.Fragment key={index}>{index > 0 && <CaretRightIcon size={12} weight="light" aria-hidden="true" />}<Button variant="ghost" size="compact" className="file-breadcrumb" aria-current={index === crumbs.length - 1 ? 'page' : undefined} onClick={() => index === crumbs.length - 1 ? refresh() : navigate(crumb.address)}>{crumb.label}</Button></React.Fragment>)}</nav>
      {address.kind === 'file' && <span className="file-readonly">只读</span>}<Tooltip><IconButton size="compact" className="file-refresh" aria-label="刷新" onClick={refresh}><ArrowClockwiseIcon size={16} weight="light" /></IconButton></Tooltip>
    </header>
    {loading && <LoadingState>{images && address.kind === 'file' && isImage(address.path) ? `正在取图…（${Number.isFinite(address.size) ? byteSize(address.size) : '大小未知'}）` : '正在读取…'}</LoadingState>}
    {current?.error && <div className="file-read-feedback"><ErrorState as="span">{current.error}</ErrorState><Button variant="secondary" size="compact" className="file-read-retry" type="button" onClick={refresh}>重试</Button>{crumbs.length > 1 && <Button variant="secondary" size="compact" className="file-read-back" type="button" onClick={() => navigate(crumbs[crumbs.length - 2].address)}>返回上一层</Button>}</div>}
    {entries && <div className="file-directory">
      {!readOnly && creating && projectRoot && <ProjectCreate service={projects} connected={connected && projectsReady} onCancel={() => setCreating(false)} onOpen={name => navigate({ ...address, path: name, kind: 'directory' })} />}
      {data.directory?.truncated && <p className="file-notice" role="status">一共 {data.directory.total} 项，这里只显示前 {data.directory.returned} 项。</p>}
      <FileGrid key={`${key}:${version}`} entries={entries} summaries={data.summaries} files={files} address={address} images={active && connected && images} onOpen={open} onCreate={!readOnly && projectRoot ? () => setCreating(true) : undefined} />
      {!entries.length && !loading && !current.error && <EmptyState>{projectRoot && !readOnly ? '还没有项目，点“新建项目”给它起个名字吧。' : '这个文件夹是空的。'}</EmptyState>}
    </div>}
    {(data?.file || data?.document) && <div className="file-content">
      {data.document && !readOnly && <DocumentConfirmation key={`${key}:confirmation`} document={data.document} disabled={!connected || !projectsReady || loading || Boolean(current.error)} onConfirm={(file, hash) => projects.confirm(directDocument.project, file, hash)} onRefresh={refresh} />}
      <FilePreview key={key} file={data.file} document={data.document} />
    </div>}
  </section>;
}
