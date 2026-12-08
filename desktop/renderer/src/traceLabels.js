import { elapsed } from './timeText.js';
import { liveDurationMs } from './liveDuration.js';

export const thoughtLabel = (trace, now) => trace.status === 'running'
  ? `Thinking · ${elapsed(liveDurationMs(trace.startedAt, now))}`
  : `Thought for ${elapsed(trace.durationMs)}`;

export const toolOutcome = (trace, now) => trace.status === 'running'
  ? `运行中 · ${elapsed(liveDurationMs(trace.startedAt, now))}`
  : ({ done: '完成', error: '失败', incomplete: '已中断' }[trace.status] || '未知');
