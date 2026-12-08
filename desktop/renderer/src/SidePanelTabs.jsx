import React, { useEffect, useRef } from 'react';
import { BrowserIcon } from '@phosphor-icons/react/dist/csr/Browser';
import Button from './Button.jsx';
import CloseButton from './CloseButton.jsx';
import TabList from './TabList.jsx';
import BackgroundTaskLabel from './BackgroundTaskLabel.jsx';
import Tooltip from './Tooltip.jsx';

const tabTitleSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
function displayTabTitle(title) {
  let remaining = 12;
  for (const { index } of tabTitleSegmenter.segment(title)) {
    if (remaining-- === 0) return `${title.slice(0, index)}…`;
  }
  return title;
}

function scrollSideways(event) {
  const strip = event.currentTarget;
  if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || strip.scrollWidth <= strip.clientWidth) return;
  strip.scrollLeft += event.deltaY;
}

export default function SidePanelTabs({ remoteDevice, browserAvailable, browserPage, activeTab, tabs, onOpenBrowser, onChooseTab, onCloseTab }) {
  const browserSelected = activeTab === 'browser', strip = useRef(null);
  useEffect(() => { strip.current?.querySelector('[aria-selected=true]')?.closest('.side-panel-file-tab').scrollIntoView({ block: 'nearest', inline: 'nearest' }); }, [activeTab, tabs.length]);
  return <TabList className="side-panel-tabs" aria-label="浏览器、文件和任务标签">
    {remoteDevice && <Tooltip text="只在这台电脑的工位上有"><Button variant="tab" className="side-panel-browser-tab" aria-selected={false} disabled><BrowserIcon size={14} weight="light" /><span>浏览器 · 这台没有</span></Button></Tooltip>}
    {browserAvailable && <Tooltip text={browserPage ? `浏览器：${browserPage}` : '浏览器'}><Button variant="tab" className="side-panel-browser-tab" aria-label="浏览器" aria-selected={browserSelected} onClick={onOpenBrowser}><BrowserIcon size={14} weight="light" />{browserSelected && <span className="side-panel-tab-title">{browserPage || '浏览器'}</span>}</Button></Tooltip>}
    <div ref={strip} className="side-panel-tab-strip" onWheel={scrollSideways}>{tabs.map(tab => {
      const task = tab.type === 'task' ? tab.task : null;
      const name = task ? task.description || task.taskId : tab.name;
      return <span className={`side-panel-file-tab${task ? ' side-panel-task-tab' : ''}`} key={tab.key}>
        <Tooltip text={task ? name : tab.path}><Button variant="tab" type="button" className="side-panel-tab-select" aria-label={name} aria-selected={activeTab === tab.key} onClick={() => onChooseTab(tab.key)}>
          {task && <BackgroundTaskLabel task={task} />}<span className="side-panel-tab-title">{displayTabTitle(name)}</span>
        </Button></Tooltip>
        <Tooltip text="关掉标签"><CloseButton type="button" className="side-panel-tab-close" iconSize={10} aria-label={`关闭${task ? '任务标签' : ''} ${name}`} onClick={() => onCloseTab(tab.key)} /></Tooltip>
      </span>;
    })}</div>
  </TabList>;
}
