import React, { useState } from 'react';
import { PencilSimpleIcon } from '@phosphor-icons/react/dist/csr/PencilSimple';
import Button from '../src/Button.jsx';
import RenameDialog from '../src/RenameDialog.jsx';
import { avatarFor } from '../src/avatars.js';
import { profileError } from '../src/profileActions.js';
import { sideWindowPresentation } from '../src/sideWindowPresentation.js';
import { windowIssueLabels } from '../src/humanReviewHoldLabel.js';
import { canEditMobileWindow } from './mobileIdentity.js';
import Tooltip from '../src/Tooltip.jsx';

export default function MobilePrivateHeader({ selected, agent, avatar, sideWindows, state, statusButton, onSaveName, disabled = false }) {
  const [renaming, setRenaming] = useState(false);
  const name = agent?.displayName || selected;
  const presentation = agent?.residence?.kind === 'side' ? { name, thread: agent.residence.thread } : sideWindowPresentation(sideWindows, { id: selected, name });
  const issueLabels = windowIssueLabels(agent?.humanReviewHold, state === 'model-error' ? null : agent?.modelFailure);
  const canRename = canEditMobileWindow(agent) && typeof onSaveName === 'function';
  return <>
    <img className="avatar-image" src={avatar || avatarFor(selected, undefined, presentation.name)} alt="" />
    <div className="mobile-heading">
      <Tooltip text={name}><span className="mobile-side-identity" role="group" aria-label={name}>
        <span className="mobile-private-name">
          {canRename ? <Button variant="ghost" className="mobile-rename-trigger" disabled={disabled} aria-label={`修改${name}的名字`} onClick={() => setRenaming(true)}><strong>{presentation.name}</strong><PencilSimpleIcon className="mobile-rename-pencil" size={14} weight="light" aria-hidden="true" /></Button> : <strong>{presentation.name}</strong>}
          {statusButton}
        </span>
        {presentation.thread && <small className="mobile-conversation-thread">{presentation.thread}</small>}
        {issueLabels.map(label => <small className="human-review-hold-label" key={label}>{label}</small>)}
      </span></Tooltip>
    </div>
    {renaming && <RenameDialog name={name} onSave={onSaveName} onClose={() => setRenaming(false)} errorText={profileError} />}
  </>;
}
