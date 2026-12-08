function releaseVersion(value) {
  if (typeof value !== 'string' || !/^\d+\.\d+\.\d+$/.test(value)) return null;
  return value.split('.').map(part => BigInt(part));
}

module.exports = releaseVersion;
