export default function backgroundTaskOutcome(event) {
  if (event.outcome == null) return ({ completed: '跑完了', failed: '出错了', stopped: '被停了', killed: '被停了' })[event.status] || '结束了';
  if (event.outcome === 'tests_failed') return `跑完了，${event.failedTests} 条测试没过`;
  if (event.outcome === 'exit_error') return event.exitCode === null ? '出错了' : `出错退出（退出码 ${event.exitCode}）`;
  return ({ ok: '跑完了', stopped: '被停了', timed_out: '超时被停', output_limit: '输出太多被停' })[event.outcome];
}
