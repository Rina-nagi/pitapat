import React, { useEffect, useRef, useState } from 'react';
import { ErrorState } from './StatusMessage.jsx';
import { PencilSimpleIcon } from '@phosphor-icons/react/dist/csr/PencilSimple';
import AvatarEditor from './AvatarEditor.jsx';
import Button from './Button.jsx';
import IconButton from './IconButton.jsx';
import { profileError } from './profileActions.js';
import { isComposing, holdComposingEnter } from './imeComposition.js';
import { useSubmit } from './useSubmit.js';

export { default as defaultProfileName } from '../../../kit/default-profile-name.json';

export function EditableAvatar({ src, name, onSave, small = false, disabled = false }) {
  const [editing, setEditing] = useState(false);
  return <><Button variant="ghost" type="button" className={`editable-avatar ${small ? 'small' : ''}`} onClick={event => { event.stopPropagation(); setEditing(true); }} disabled={disabled || !onSave} aria-label={`更换${name}的头像`}>
    <img className="avatar-image" src={src} alt="" /><span className="avatar-pencil"><PencilSimpleIcon size={10} weight="light" aria-hidden="true" /></span>
  </Button>{editing && <AvatarEditor src={src} name={name} onSave={onSave} onClose={() => setEditing(false)} />}</>;
}

export function EditableName({ name, displayName, onSave, heading = false, editRequest = 0, disabled = false }) {
  const [editing, setEditing] = useState(false), [value, setValue] = useState(name);
  const { pending: saving, error, setError, run } = useSubmit({ errorText: profileError });
  const input = useRef(null), container = useRef(null);
  const begin = () => { setValue(name); setError(''); setEditing(true); };
  useEffect(() => { if (editRequest) begin(); }, [editRequest]);
  useEffect(() => { if (!editing) setValue(name); }, [name, editing]);
  useEffect(() => { if (editing) { input.current?.focus(); input.current?.select(); } }, [editing]);
  const finish = () => { setEditing(false); container.current?.focus({ preventScroll: true }); };
  const cancel = () => { if (!saving) { setValue(name); setError(''); finish(); } };
  const submit = event => {
    event.preventDefault();
    if (saving) return;
    const next = value.trim();
    if (!next) { setError('名字还没有写好。'); input.current?.focus(); return; }
    if (next === name) { cancel(); return; }
    return run(() => onSave(next), { onSuccess: finish });
  };
  const Tag = heading ? 'h1' : 'span';
  const label = <Tag className={heading ? undefined : 'window-name'} title={heading ? name : undefined}>{heading ? name : displayName}</Tag>;
  return <div ref={container} tabIndex={-1} role={heading ? undefined : 'group'} aria-label={heading ? undefined : name} className={`editable-name ${heading ? 'identity-name' : ''}`}>
    {editing ? <><form onSubmit={submit}><input ref={input} aria-label="新的名字" value={value} disabled={saving} onChange={event => setValue(event.target.value)} onKeyDown={event => { if (isComposing(event)) { holdComposingEnter(event); return; } if (event.key === 'Escape') { event.preventDefault(); cancel(); } }} /><Button variant="primary" size="compact" className="name-save" disabled={saving} type="submit">{saving ? '保存中…' : '保存'}</Button><Button variant="ghost" size="compact" className="name-cancel" disabled={saving} type="button" onClick={cancel}>取消</Button></form></> : <>{label}<IconButton size="compact" type="button" className="name-pencil" disabled={disabled || !onSave} aria-label={`修改${name}的名字`} onClick={begin}><PencilSimpleIcon size={12} weight="light" aria-hidden="true" /></IconButton></>}
    {error && <div className="editable-name-feedback"><ErrorState>{error}</ErrorState></div>}
  </div>;
}
