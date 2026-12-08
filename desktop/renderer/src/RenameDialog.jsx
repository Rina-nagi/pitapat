import React, { useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { holdComposingEnter } from './imeComposition.js';
import { useSubmit } from './useSubmit.js';

export default function RenameDialog({ name, onSave, onClose, returnFocusRef, errorText }) {
  const input = useRef(null);
  const [value, setValue] = useState(name);
  const { pending: saving, error, setError, run } = useSubmit({ errorText });
  const close = () => { if (!saving) onClose(); };
  const save = event => {
    event.preventDefault();
    if (saving) return;
    const next = value.trim();
    if (!next) { setError('名字还没有写好。'); input.current.focus(); return; }
    if (next === name) { onClose(); return; }
    return run(() => onSave(next), { onSuccess: onClose });
  };
  return <Dialog className="rename-dialog" title="重命名" titleId="rename-title" closeLabel="关闭重命名" closeDisabled={saving} onCloseRequest={close} initialFocusRef={input} selectInitial returnFocusRef={returnFocusRef} onSubmit={save} actions={<><Button disabled={saving} onClick={close}>取消</Button><Button variant="primary" type="submit" disabled={saving}>{saving ? '正在保存…' : '保存名字'}</Button></>}>
    <p className="ui-dialog-description">名字和群里的 @ 名称会一起修改。</p>
    <label>名字<Field ref={input} value={value} disabled={saving} onChange={event => setValue(event.target.value)} onKeyDown={holdComposingEnter} /></label>
    <ErrorState>{error}</ErrorState>
  </Dialog>;
}
