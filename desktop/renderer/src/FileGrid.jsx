import React from 'react';
import { DesktopIcon } from '@phosphor-icons/react/dist/csr/Desktop';
import { LaptopIcon } from '@phosphor-icons/react/dist/csr/Laptop';
import { FolderIcon } from '@phosphor-icons/react/dist/csr/Folder';
import { FileTextIcon } from '@phosphor-icons/react/dist/csr/FileText';
import { FileImageIcon } from '@phosphor-icons/react/dist/csr/FileImage';
import { FileCodeIcon } from '@phosphor-icons/react/dist/csr/FileCode';
import { FileIcon } from '@phosphor-icons/react/dist/csr/File';
import { LockSimpleIcon } from '@phosphor-icons/react/dist/csr/LockSimple';
import { PlusIcon } from '@phosphor-icons/react/dist/csr/Plus';
import { isImage, projectDate, sortEntries } from './fileFormat.js';
import { byteSize } from './byteSize.js';
import Button from './Button.jsx';
import { Thumbnail } from './FileThumbnail.jsx';
import Tooltip from './Tooltip.jsx';

function entryIcon(entry) {
  if (entry.kind === 'device') return entry.local ? LaptopIcon : DesktopIcon;
  if (entry.kind === 'directory') return FolderIcon;
  if (/\.(png|jpe?g|gif|webp)$/i.test(entry.name)) return FileImageIcon;
  if (/\.(js|jsx|ts|tsx|py|css|html?|svg|sh|json|toml|ya?ml|xml)$/i.test(entry.name)) return FileCodeIcon;
  if (/\.(md|txt|log|csv)$/i.test(entry.name)) return FileTextIcon;
  return FileIcon;
}
export default function FileGrid({ entries, summaries = [], onOpen, onCreate, files, address, images = false }) {
  return <div className="file-grid" aria-label="文件图标">{(entries.some(entry => entry.kind === 'device') ? entries : sortEntries(entries)).map(entry => {
    const Glyph = entryIcon(entry), summary = summaries.find(item => item.name === entry.name);
    return <Tooltip key={entry.id || entry.name} text={entry.name}><Button variant="ghost" type="button" className={`file-tile ${entry.kind}`} disabled={entry.restricted || entry.unavailable} aria-label={`${entry.name}${entry.restricted ? '，不能查看' : entry.unavailable ? '，连不上' : ''}`} onClick={() => { if (!entry.restricted && !entry.unavailable) onOpen(entry); }}>
      <span className="file-glyph">{entry.kind === 'file' && isImage(entry.name) ? <Thumbnail entry={entry} files={files} address={address} enabled={images} /> : <Glyph size={44} weight="light" />}{entry.restricted && <LockSimpleIcon className="file-lock" size={17} weight="light" />}</span>
      <span className="file-name">{entry.name}</span>
      {entry.restricted ? <small>不能查看</small> : entry.description ? <small>{entry.description}</small> : summary ? <><small>{summary.hasFeatureMap ? '有功能地图' : '还没有功能地图'}</small><time>{projectDate(summary.modifiedAt)}</time></> : entry.kind === 'file' && /\.(bin|pdf|zip|gz|tar|wasm)$/i.test(entry.name) ? <small>看不了 · {byteSize(entry.size)}</small> : null}
    </Button></Tooltip>;
  })}{onCreate && <Button variant="ghost" type="button" className="file-tile file-create-tile" onClick={onCreate}><span className="file-glyph"><PlusIcon size={40} weight="light" /></span><span className="file-name">新建项目</span></Button>}</div>;
}
