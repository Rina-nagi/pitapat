import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

const READ_TOOLS = new Set(['read', 'grep', 'find', 'ls']);
const CREW_SERVER = 'mousecrew_crew';
const CREW_TOOLS = new Set(['thread_list', 'thread_show', 'thread_new', 'thread_log', 'order_show']);
const MEMORY_SERVER = 'mousecrew_memory';
const MEMORY_TOOLS = new Set(['memory_search']);
const PROXY_KEYS = new Set(['server', 'tool', 'args']);

function objectValue(value: unknown): Record<string, any> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, any>
    : null;
}

function proxyArgs(input: Record<string, any>): Record<string, any> | null {
  if (input.args === undefined) return {};
  if (typeof input.args === 'string') {
    try { return objectValue(JSON.parse(input.args)); } catch { return null; }
  }
  return objectValue(input.args);
}

function serverCall(event: any, server: string, tools: Set<string>): { tool: string; input: Record<string, any> } | null {
  const input = objectValue(event.input) || {};
  if (event.toolName === 'mcp') {
    if (Object.keys(input).some(key => !PROXY_KEYS.has(key))) return null;
    if (typeof input.server === 'string' && input.server !== server) return null;
    let tool = typeof input.tool === 'string' ? input.tool : '';
    const prefix = `${server}_`;
    const prefixed = tool.startsWith(prefix);
    if (prefixed) tool = tool.slice(prefix.length);
    if (input.server !== server && !prefixed) return null;
    const args = proxyArgs(input);
    return tools.has(tool) && args ? { tool, input: args } : null;
  }
  const direct = `${server}_`;
  const tool = event.toolName.startsWith(direct)
    ? event.toolName.slice(direct.length)
    : '';
  return tools.has(tool) ? { tool, input } : null;
}

function threadLogAllowed(input: Record<string, any>): boolean {
  if (Object.hasOwn(input, 'plan')) return false;
  if (!Object.hasOwn(input, 'check')) return true;
  return typeof input.evidence === 'string' && !!input.evidence.trim();
}

export default function handoffPrewriteGuard(pi: ExtensionAPI): void {
  pi.registerFlag('mousecrew-handoff-crew-tools', {
    description: 'Allow work handoffs to use the bounded crew tool set',
    type: 'boolean',
  });

  pi.on('session_before_compact', async () => ({ cancel: true }));

  pi.on('tool_call', async (event: any) => {
    if (READ_TOOLS.has(event.toolName)) return undefined;
    if (serverCall(event, MEMORY_SERVER, MEMORY_TOOLS)) return undefined;
    const work = pi.getFlag('mousecrew-handoff-crew-tools');
    const crew = work ? serverCall(event, CREW_SERVER, CREW_TOOLS) : null;
    if (crew && !(crew.tool === 'thread_log' && !threadLogAllowed(crew.input))) return undefined;
    if (!work) {
      return {
        block: true,
        reason: `后台分叉只许读取资料并回交接；${event.toolName} 已拦下。别换工具重试，直接回到最后一条交接。`,
      };
    }
    const reason = crew?.tool === 'thread_log'
      ? 'thread_log 不能带 plan；带 check 时要同时带非空 evidence，不勾计划就带 no_plan_change。'
      : '读文件用 read；能归到线上的照写法归过去，线工具连不上就写成完整的卡；bash、background_run、改工单、发群都用不了。';
    return {
      block: true,
      reason: `后台分叉只许读取资料、归线并回交接；${event.toolName} 已拦下。${reason}继续归线，最后一条只回交接。`,
    };
  });
}
