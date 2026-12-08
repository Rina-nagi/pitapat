async function probeMagpie(request) {
  try {
    const response = await request('http://127.0.0.1:3430/', {
      method: 'GET', credentials: 'omit', redirect: 'manual', signal: AbortSignal.timeout(1_500),
    });
    if (response.status !== 401) {
      await response.body?.cancel();
      return false;
    }
    const reader = response.body?.getReader();
    if (!reader) return false;
    try {
      const expected = 'open the link magpie web printed';
      let prefix = '';
      while (prefix.length < expected.length) {
        const { value, done } = await reader.read();
        if (done) return false;
        prefix += new TextDecoder().decode(value.subarray(0, expected.length - prefix.length));
        if (!expected.startsWith(prefix)) return false;
      }
      return true;
    } finally {
      await reader.cancel();
    }
  } catch {
    return false;
  }
}

module.exports = probeMagpie;
