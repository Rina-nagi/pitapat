import React, { useEffect, useState } from 'react';
import { contextText, metered, quotaAgo, quotaWindowName, usedText, windowLabel } from './usageText.js';

export default function BoardStatus({ agent, context, quota }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!quota?.observedAt || !quota.clock) return;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [quota?.observedAt, Boolean(quota?.clock)]);
  const ago = quotaAgo(quota, now);
  const contextLine = Number.isFinite(context?.tokens) && context?.window > 0 ? contextText(context) : '';
  const windows = (quota?.windows || []).filter(window => Number.isFinite(window.usedPercent)).map(window => `${window.model ? quotaWindowName(window) : windowLabel(window.minutes)}: ${usedText(window.usedPercent)}`);
  return <footer className="board-status"><span>{[agent?.model, agent?.effort, agent?.workDir].filter(Boolean).join(' · ')}</span><span>{[contextLine, ...windows, windows.length ? ago : '', quota?.billing === 'metered' ? metered.label + metered.value : ''].filter(Boolean).join(' · ')}</span></footer>;
}
