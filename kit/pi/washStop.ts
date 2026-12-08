import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

type Gate = { session: string; mode: 'step' | 'compaction' };
const SIGNAL_PREFIX = 'mousecrew-wash-stop:';

export default function washStop(pi: ExtensionAPI): void {
  pi.registerFlag('mousecrew-wash-stop-gate', {
    description: 'Per-window gate for stopping a Pi turn before session wash',
    type: 'string',
  });

  let retained: Gate | null = null;
  let turnIndex = 0;
  let stopped = false;

  const gatePath = (): string | null => {
    const file = pi.getFlag('mousecrew-wash-stop-gate');
    return typeof file === 'string' && file ? file : null;
  };

  const gate = (ctx: any): Gate | null => {
    const session = ctx.sessionManager?.getSessionId();
    if (retained?.session === session) return retained;
    retained = null;
    const file = gatePath();
    if (!file || typeof session !== 'string') return null;
    try {
      const value = JSON.parse(readFileSync(file, 'utf8'));
      if (!value || value.session !== session || !['step', 'compaction'].includes(value.mode)) return null;
      retained = { session: value.session, mode: value.mode };
      return retained;
    } catch { return null; }
  };

  const line = (ctx: any): number | null => {
    const session = ctx.sessionManager?.getSessionId();
    const file = gatePath();
    if (!file || typeof session !== 'string') return null;
    try {
      const value = JSON.parse(readFileSync(join(dirname(file), 'line.json'), 'utf8'));
      if (!value || value.session !== session || !Number.isSafeInteger(value.tokens) || value.tokens <= 0) return null;
      return value.tokens;
    } catch { return null; }
  };

  const crossed = (ctx: any): boolean => {
    const limit = line(ctx);
    if (limit === null) return false;
    const tokens = ctx.getContextUsage?.()?.tokens;
    return Number.isFinite(tokens) && tokens >= limit;
  };

  const sessionChanging = (ctx: any): boolean => {
    const session = ctx.sessionManager?.getSessionId();
    const file = gatePath();
    if (!file || typeof session !== 'string') return false;
    try {
      const value = JSON.parse(readFileSync(join(dirname(file), 'session-change.json'), 'utf8'));
      return !!value && value.session === session;
    } catch { return false; }
  };

  const stop = (ctx: any) => {
    if (stopped) return;
    stopped = true;
    const session = ctx.sessionManager?.getSessionId();
    ctx.ui.notify(`${SIGNAL_PREFIX}${JSON.stringify({ phase: 'stop', turnIndex, session })}`, 'info');
    ctx.abort();
  };

  pi.on('turn_end', (event: any, ctx: any) => {
    if (Number.isInteger(event.turnIndex) && event.turnIndex >= 0) turnIndex = event.turnIndex;
    if (gate(ctx)?.mode === 'step' || crossed(ctx)) stop(ctx);
  });

  pi.on('session_before_compact', (event: any, ctx: any) => {
    if (event.reason === 'overflow') return undefined;
    const current = gate(ctx);
    const overLine = crossed(ctx);
    if (!current && !overLine) return undefined;
    if (!current || (current.mode === 'compaction' && event.reason === 'threshold')) stop(ctx);
    return { cancel: true };
  });

  pi.on('agent_settled', () => { retained = null; turnIndex = 0; stopped = false; });

  pi.on('tool_call', async (event: any, ctx: any) => {
    if (event.toolName !== 'background_run') return undefined;
    if (!sessionChanging(ctx)) return undefined;
    return {
      block: true,
      reason: '正在换新会话，这一轮不能起后台任务；要跑的写进交接，换完新会话再起。background_run 已拦下，别换工具重试。',
    };
  });
}