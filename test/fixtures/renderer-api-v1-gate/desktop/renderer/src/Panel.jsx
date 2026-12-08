// client.api('/api/agents/commented-out')
export function Panel({ id }) {
  return <section title="说明">
    调 /api/agents/jsx-text 的说明文字
    <img src={`/api/agents/${encodeURIComponent(id)}/avatar`} alt="" />
    <a href="/api/profile/avatar">头像</a>
  </section>;
}
