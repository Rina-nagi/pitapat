import React from 'react';
import { CodeIcon } from '@phosphor-icons/react/dist/csr/Code';
import IconButton from './IconButton.jsx';
import Tooltip from './Tooltip.jsx';

export default function FilePreviewMode({ raw, previewLabel, disabled, onToggle }) {
  const current = raw ? '原样' : previewLabel, next = raw ? previewLabel : '原样';
  return <Tooltip text={disabled ? `当前：${current}；不能切换到${next}` : `当前：${current}；切换到${next}`}><IconButton className="file-preview-mode" size="compact" aria-label={`原样（与${previewLabel}切换）`} aria-pressed={raw} disabled={disabled} onClick={onToggle}>
    <CodeIcon size={16} weight={raw ? 'bold' : 'regular'} aria-hidden="true" />
  </IconButton></Tooltip>;
}
