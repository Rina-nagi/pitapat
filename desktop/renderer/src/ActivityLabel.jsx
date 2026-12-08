import React, { useEffect, useState } from 'react';
import { elapsed } from './timeText.js';
import Tooltip from './Tooltip.jsx';

export default function ActivityLabel({ activity, waiting }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [activity.id]);
  const seconds = Math.max(0, Math.floor(((activity.endedAt ?? now) - activity.startedAt) / 1000));
  const runningTool = [...activity.tools].reverse().find(tool => tool.status === 'running');
  const thinkingSeconds = Math.max(0, Math.floor((now - (activity.stageStartedAt || activity.startedAt)) / 1000));
  const effort = activity.effort ? ` with ${activity.effort} effort` : '';
  const stage = waiting ? 'waiting for approval'
    : activity.phase === 'waking_up' ? 'waking up'
      : activity.phase === 'waiting_model' ? 'waiting for model'
        : activity.phase === 'thinking' ? `${thinkingSeconds >= 30 ? 'thinking more' : thinkingSeconds >= 20 ? 'still thinking' : 'thinking'}${effort}`
          : activity.phase === 'running_tool' ? `running ${runningTool?.name || 'tool'}`
            : activity.phase === 'retrying' ? 'retrying'
              : activity.phase === 'streaming' ? 'responding'
                : 'waiting for model';
  return <><Tooltip text={runningTool?.name}><span className="activity-label">{activity.word}…</span></Tooltip><span className="activity-time">({elapsed(seconds * 1000)} · {stage})</span></>;
}
