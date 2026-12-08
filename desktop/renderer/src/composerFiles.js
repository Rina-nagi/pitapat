import { useRef, useState } from 'react';

const hasFiles = event => Array.from(event.dataTransfer?.types || []).includes('Files') || event.dataTransfer?.files?.length > 0;

export default function useComposerFiles({ locked, commandMode, attachmentsAllowed, onAddFiles, field, value, onChange }) {
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false), [notice, setNotice] = useState('');
  const canAttach = attachmentsAllowed && !locked && !commandMode;
  const addFiles = files => {
    const added = Array.from(files || []);
    if (!added.length || locked) return;
    if (commandMode) { setNotice('命令不带附件'); return; }
    if (!attachmentsAllowed) { setNotice('群里暂不支持附件'); return; }
    setNotice(onAddFiles(added));
  };
  const paste = event => {
    if (!event.clipboardData.files.length) return;
    event.preventDefault();
    addFiles(event.clipboardData.files);
    if (locked || commandMode) return;
    const text = event.clipboardData.getData('text/plain');
    if (text) {
      const { selectionStart: start, selectionEnd: end } = field.current;
      onChange(value.slice(0, start) + text + value.slice(end));
    }
  };
  const dragHandlers = {
    onDragEnter(event) {
      if (!hasFiles(event)) return;
      event.preventDefault(); dragDepth.current++; setDragging(true);
    },
    onDragOver(event) {
      if (!hasFiles(event)) return;
      event.preventDefault(); event.dataTransfer.dropEffect = locked ? 'none' : 'copy';
    },
    onDragLeave(event) {
      event.preventDefault(); dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setDragging(false);
    },
    onDrop(event) {
      dragDepth.current = 0; setDragging(false);
      if (!hasFiles(event)) return;
      event.preventDefault(); addFiles(event.dataTransfer.files);
    },
  };
  return { canAttach, dragging: dragging && canAttach, notice, setNotice, addFiles, paste, dragHandlers };
}
