import React from 'react';
import Dialog from '../Dialog.jsx';
import Button from '../Button.jsx';
import ProjectCandidateCard from './ProjectCandidateCard.jsx';

export default function ProjectFolderScanDialog({ result, onClose, onAdd }) {
  const { candidates, attachedCount, truncated, unreadableCount } = result;
  return <Dialog className="project-dialog project-folder-scan-dialog" title="查找仓库" titleId="project-folder-scan-title" closeLabel="关闭查找结果" onCloseRequest={onClose}
    actions={<Button onClick={onClose}>关闭</Button>}>
    <p>{candidates.length ? `这个文件夹下面找到 ${candidates.length} 个仓库` : attachedCount > 0 ? '都加过了' : '往下三层没找到仓库'}</p>
    {truncated && <p>文件夹太多，只看了一部分</p>}
    {unreadableCount > 0 && <p>有几个文件夹读不了</p>}
    {candidates.length > 0 && <div className="project-folder-scan-grid">
      {candidates.map(candidate => <ProjectCandidateCard key={candidate.repo} candidate={candidate} onAdd={onAdd} />)}
    </div>}
  </Dialog>;
}
