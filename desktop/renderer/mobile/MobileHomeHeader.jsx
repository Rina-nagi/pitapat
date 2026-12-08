import React from 'react';
import { SquaresFourIcon } from '@phosphor-icons/react/dist/csr/SquaresFour';
import { avatarFor } from '../src/avatars.js';
import Icon from '../src/Icon.jsx';
import MobileIconButton from '../src/MobileIconButton.jsx';
import defaultProfileName from '../../../kit/default-profile-name.json';

export default function MobileHomeHeader({ profile, onSearch, onDashboard }) {
  return <>
    <img src={profile?.avatar || avatarFor(null, 'user')} alt="" />
    <h1>{profile?.name || defaultProfileName}</h1>
    <div className="mobile-header-actions">
      <MobileIconButton label="搜窗口和聊天记录" onClick={onSearch}><Icon name="search" size={18} /></MobileIconButton>
      <MobileIconButton label="Dashboard" onClick={onDashboard}><SquaresFourIcon size={20} weight="light" /></MobileIconButton>
    </div>
  </>;
}
