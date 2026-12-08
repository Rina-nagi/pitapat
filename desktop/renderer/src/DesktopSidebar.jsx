import React from 'react';
import { GearSixIcon } from '@phosphor-icons/react/dist/csr/GearSix';
import Button from './Button.jsx';
import ConnectionMenu from './ConnectionMenu.jsx';
import Icon from './Icon.jsx';
import IconButton from './IconButton.jsx';
import SegmentedControl from './SegmentedControl.jsx';
import SidebarSearch from './SidebarSearch.jsx';
import SidebarSlot from './SidebarSlot.jsx';
import Tooltip from './Tooltip.jsx';
import { defaultProfileName, EditableAvatar, EditableName } from './EditableIdentity.jsx';
import { avatarFor } from './avatars.js';

export default function DesktopSidebar({ surface, crew, view, onView, tab, onTab, pendingMeetings, active, ready, devices, deviceSource, deviceClient, onSelectDevice, onOpenCopy, sidebarTargets, content, canCreate, onCreate, chatSearch, windowDirectory }) {
  const sidebarDevices = [...devices.filter(device => device.kind === 'local'), ...devices.filter(device => device.kind !== 'local')];
  const profileName = crew.sidebarProfile?.name || defaultProfileName;
  return <aside ref={surface} className="sidebar" aria-label="Rooms">
    <header className="identity"><EditableAvatar src={crew.sidebarProfile?.avatar || avatarFor(undefined, 'user')} name={profileName} onSave={crew.saveSidebarAvatar} /><EditableName name={profileName} onSave={crew.saveSidebarName} heading /></header>
    <SidebarSearch search={chatSearch} directory={windowDirectory} devices={devices} active={active}
      onOpenHit={hit => onSelectDevice(hit.deviceId, { name: 'conversation', kind: hit.kind, windowId: hit.windowId, meetingId: hit.meetingId, hit })}
      onOpenWindow={entry => onSelectDevice(entry.deviceId, { name: 'conversation', windowId: entry.id, fromSearch: true })} onDevicePage={id => onSelectDevice(id)}>
      <SegmentedControl className="tabs" pill aria-label="侧栏分类">{['workspace', 'project', 'group'].map(item => <Button key={item} size="compact" aria-pressed={tab === item} onClick={() => onTab(item)}>{item}{item === 'group' && pendingMeetings > 0 && <i className="meeting-tab-dot" aria-label={`${pendingMeetings}个会议申请等你确认`} />}</Button>)}</SegmentedControl>
      <div className="sidebar-scroll">{sidebarTargets ? sidebarDevices.map(device => <SidebarSlot key={device.id} deviceId={device.id} target={sidebarTargets.get(device.id)} active={active} />) : content}</div>
    </SidebarSearch>
    <div className="sidebar-bottom">
      <ConnectionMenu devices={devices} source={deviceSource} deviceClient={deviceClient} onSelect={onSelectDevice} onOpenCopy={onOpenCopy} active={active} />
      <Tooltip><IconButton className="sidebar-home" aria-label="Dashboard" aria-current={view === 'dashboard' ? 'page' : undefined} onClick={() => onView('dashboard')}><Icon name="home" size={17} /></IconButton></Tooltip>
      <Tooltip><IconButton aria-label="全局设置" aria-current={view === 'settings' ? 'page' : undefined} onClick={() => onView('settings')}><GearSixIcon size={17} weight="light" /></IconButton></Tooltip>
      {canCreate && <Tooltip><IconButton className="sidebar-add" aria-label={tab === 'workspace' ? '新建工作区' : tab === 'group' ? '新建群聊' : '新建项目'} disabled={!ready} onClick={() => onCreate(tab)}><Icon name="plus" size={17} /></IconButton></Tooltip>}
    </div>
  </aside>;
}
