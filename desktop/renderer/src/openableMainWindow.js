export default async function openableMainWindow(client) {
  try {
    const selected = await client.api('/api/main-agent');
    return selected.problem ? null : selected.window || null;
  } catch { return null; }
}
