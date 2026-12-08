import React from 'react';
import Button from '../Button.jsx';
import ProjectFolderScanDialog from './ProjectFolderScanDialog.jsx';
import { useBoardReader } from './board-read-store.js';
import { emptyScan, scanProjectFolder } from './project-folder-read.js';

export default function ProjectDropZone({ api, active, isLocal, bridge, canCreate, canManage, showControls, onAdd, onNotice, children }) {
  const [{ busy, scan }, reader] = useBoardReader(emptyScan, [api, active, isLocal, bridge, canCreate, canManage, showControls]);
  const canPick = active && isLocal && canManage && showControls && !!bridge?.pickProjectDirectory;
  const canDrop = active && isLocal && canManage && showControls && !!bridge?.getProjectDropPath;
  const closeScan = () => {
    const store = reader.current;
    if (!scan || store?.snapshot().scan !== scan) return false;
    store.select(null, { reset: true });
    return true;
  };
  const directory = action => scanProjectFolder(reader.current, api, action, onAdd, onNotice);

  function drop(event) {
    event.preventDefault();
    if (!canDrop || reader.current.snapshot().busy) return;
    const files = event.dataTransfer.files;
    if (!files.length) return;
    if (files.length > 1) onNotice('一次加一个');
    directory(() => bridge.getProjectDropPath(files[0]));
  }

  return <div className="project-drop-surface" onDragOver={event => { event.preventDefault(); event.dataTransfer.dropEffect = canDrop ? 'copy' : 'none'; }} onDrop={drop}>
    {children}
    {active && isLocal && canManage && showControls && scan && <ProjectFolderScanDialog result={scan} onClose={closeScan} onAdd={candidate => {
      if (closeScan()) onAdd(candidate);
    }} />}
    {canCreate && showControls && <div className={canPick ? 'project-drop-zone' : 'project-create-actions'}>
      {canPick && <>把文件夹拖到这里，或者 <Button variant="link" size="compact" className="project-folder-pick" disabled={busy} onClick={() => directory(() => bridge.pickProjectDirectory())}>{busy ? '正在找…' : '从文件夹添加…'}</Button></>}
      <Button variant={canPick ? 'link' : 'secondary'} size="compact" className="project-empty-create" disabled={busy || !active} onClick={() => onAdd({ name: '' })}>新建一个空项目</Button>
    </div>}
  </div>;
}
