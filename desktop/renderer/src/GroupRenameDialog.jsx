import React, { useRef, useState } from 'react';
import Dialog from './Dialog.jsx';
import Button from './Button.jsx';
import Field from './Field.jsx';
import { holdComposingEnter } from './imeComposition.js';
import { useSubmit } from './useSubmit.js';

export default function GroupRenameDialog({ group, name, onSave, onClose, returnFocusRef }) {
  const input = useRef(null), [value, setValue] = useState(name);
  const { pending: saving, error, setError, run } = useSubmit({ errorText: failure => failure?.message || '群名没有保存，请重试。' });
  const close = () => { if (!saving) onClose(); };
  const save = event => {
    event.preventDefault();
    if (saving) return;
    const next = value.trim();
    if (group === 'meeting' && !next) { setError('会议室名字还没有写好。'); input.current.focus(); return; }
    if (next === name) { onClose(); return; }
    return run(() => onSave(next), { onSuccess: onClose });
  };
  return <Dialog className="rename-dialog" title="重命名群聊" titleId="group-rename-title" closeLabel="关闭群聊改名" closeDisabled={saving} onCloseRequest={close} initialFocusRef={input} selectInitial returnFocusRef={returnFocusRef} onSubmit={save} actions={<><Button disabled={saving} onClick={close}>取消</Button><Button variant="primary" type="submit" disabled={saving}>{saving ? '正在保存…' : '保存名字'}</Button></>}>
    <p className="ui-dialog-description">{group === 'meeting' ? '只修改会议室名字，不改成员和聊天记录。' : '只修改这台 App 中显示的群名；留空恢复默认名字。'}</p>
    <Field ref={input} id="group-name" label="群名" value={value} disabled={saving} error={error} onChange={event => setValue(event.target.value)} onKeyDown={holdComposingEnter} />
  </Dialog>;
}
