import React, { useEffect, useState } from 'react';
import { quotaDate } from './quotaDate.js';
import { metered, quotaAgo, quotaWindowName, usedPercent } from './usageText.js';

function QuotaWindows({ quota, ago, now }) {
  if (quota?.billing === 'metered') return <p className="usage-line">{metered.label}{metered.value}</p>;
  if (quota?.unreported) return <p className="usage-line">额度：这家不报额度</p>;
  if (!quota?.windows?.length) return <p className="usage-line">额度：—</p>;
  return <div className="usage-windows">{quota.windows.map((window, index) => {
    const reset = quotaDate(window.resetsAt, new Date(now));
    const own = window.observedAt && quotaAgo({ observedAt: window.observedAt, clock: quota.clock }, now);
    return <React.Fragment key={index}>
      <span className="usage-window-name">{quotaWindowName(window)}</span>
      <span className="usage-window-reset">{[reset !== '—' && `${reset} 重置`, own && own !== ago && `${own}的数`].filter(Boolean).join(' · ')}</span>
      <span className="usage-window-used" data-full={window.usedPercent >= 100 || undefined}>{usedPercent(window.usedPercent)}</span>
    </React.Fragment>;
  })}</div>;
}

function QuotaBlock({ block, now }) {
  const ago = quotaAgo(block.quota, now);
  const note = [block.own && '这个窗口在用', ago && `${ago}的数`].filter(Boolean).join(' · ');
  return <div className="usage-quota">
    {block.name ? <div className="usage-account"><span className="usage-account-name">{block.name}</span>{note && <span className="usage-note">{note}</span>}</div>
      : note && <span className="usage-note">{note}</span>}
    <QuotaWindows quota={block.quota} ago={ago} now={now} />
  </div>;
}

export default function UsageReadout({ quota, groups, speed, compactions, children }) {
  const [, refresh] = useState(0);
  const blocks = groups || [{ key: 'quota', quota }];
  const ticking = blocks.some(block => block.quota?.observedAt && block.quota?.clock);
  const stamps = blocks.map(block => block.quota?.observedAt || '').join('|');
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => refresh(value => value + 1), 60_000);
    return () => clearInterval(timer);
  }, [ticking, stamps]);
  const now = Date.now();
  return <>
    {blocks.map(block => <QuotaBlock key={block.key} block={block} now={now} />)}
    {children}
    <dl className="usage-own">
      <dt>速度</dt><dd>{speed ? `${speed.tokensPerSecond.toFixed(1)} tok/s（最近 ${speed.steps} 步）` : '—'}</dd>
      {Number.isSafeInteger(compactions) && compactions >= 0 && <><dt>压缩</dt><dd>{compactions} 次</dd></>}
    </dl>
  </>;
}
