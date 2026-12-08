import React, { useState } from 'react';
import Button from './Button.jsx';
import { PathText } from './MessageMarkdown.jsx';
import { quotedMessagePathSegments, resolveMessagePath } from './messagePath.js';
import { terminalPathSegments } from './terminalPathLinks.js';

export function linkedText(text, pathMode, fileContext, onOpenFile) {
  if (!pathMode || !fileContext || !onOpenFile) return text;
  const segments = pathMode === 'quoted'
    ? quotedMessagePathSegments(text, fileContext)
    : terminalPathSegments(text, (path, line) => resolveMessagePath(path, fileContext, line));
  return PathText({ segments, onOpenFile });
}

export default function BoardOutput({ text = '', running = false, expansion, pathMode, fileContext, onOpenFile }) {
  const [local, setLocal] = useState(null);
  const lines = String(text).split(/\r\n?|\n/);
  const expanded = local?.revision === expansion.revision ? local.expanded : expansion.expanded;
  const folded = lines.length > 3;
  const visible = running ? lines.slice(-6) : folded && !expanded ? lines.slice(0, 3) : lines;
  const output = visible.join('\n') || (running ? '等待输出…' : '');
  return <div className="board-output"><pre><span aria-hidden="true">⎿  </span>{linkedText(output, pathMode, fileContext, onOpenFile)}</pre>{!running && folded && <Button variant="ghost" size="compact" type="button" className="board-more" aria-expanded={expanded} onClick={() => setLocal({ revision: expansion.revision, expanded: !expanded })}><span aria-hidden="true" className="board-more-indent">   </span>{expanded ? '… (click or ctrl+o to collapse)' : `… +${lines.length - 3} lines (click or ctrl+o to expand)`}</Button>}</div>;
}
