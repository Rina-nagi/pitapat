const serverBundle = require('./serverBundle');

function validateServerBundle(text, expected, embedded = false) {
  let manifest;
  try { manifest = JSON.parse(text); }
  catch { throw new Error('后台包清单不是有效的 JSON。'); }
  const fields = embedded ? serverBundle.bundleFields : serverBundle.releaseFields;
  if (!manifest || !fields.every(key => Object.hasOwn(manifest, key))) throw new Error('后台包清单不完整。');
  for (const key of serverBundle.bundleFields) {
    if (typeof manifest[key] !== 'string' || !manifest[key]) throw new Error('后台包清单的字段格式不对。');
    if (Object.hasOwn(expected, key) && manifest[key] !== expected[key]) throw new Error('后台包清单与这一版本不符。');
  }
  if (!embedded && (typeof manifest.sha256 !== 'string' || !/^[\da-f]{64}$/i.test(manifest.sha256) || !Number.isSafeInteger(manifest.size)
      || manifest.size <= 0 || !Number.isSafeInteger(manifest.unpackedSize) || manifest.unpackedSize <= 0)) {
    throw new Error('后台包清单的大小或指纹不对。');
  }
  return manifest;
}

module.exports = validateServerBundle;
