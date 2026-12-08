function webhookUrl(value) {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\//i.test(value)
      || value !== value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password ? value : null;
  } catch {
    return null;
  }
}

function validateWebhook(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || !webhookUrl(value.url) || typeof value.secret !== 'string'
      || !/^[A-Za-z0-9_-]{43}$/.test(value.secret)) return null;
  const bytes = Buffer.from(value.secret, 'base64url');
  return bytes.length === 32 && bytes.toString('base64url') === value.secret
    ? { url: value.url, secret: value.secret } : null;
}

module.exports = { webhookUrl, validateWebhook };
