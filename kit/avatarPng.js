const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_AVATAR_BYTES = 1024 * 1024;

function avatarPngError(bytes) {
  if (!Buffer.isBuffer(bytes)) return 'avatar must be a PNG';
  if (bytes.length > MAX_AVATAR_BYTES) return 'avatar must not exceed 1MB';
  const validHeader = bytes.length >= 33
    && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)
    && bytes.readUInt32BE(8) === 13
    && bytes.subarray(12, 16).toString('ascii') === 'IHDR';
  if (!validHeader) return 'avatar must be a PNG';
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width < 1 || height < 1 || width > 1024 || height > 1024) {
    return 'avatar dimensions must be between 1 and 1024 pixels';
  }
  return null;
}

avatarPngError.MAX_BYTES = MAX_AVATAR_BYTES;

module.exports = avatarPngError;
