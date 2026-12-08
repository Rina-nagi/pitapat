function literalPiSecret(value) {
  if (typeof value !== 'string') throw new TypeError('login secret must be a string');
  return value.replaceAll('$', () => '$$').replace(/^!/, '$!');
}

module.exports = literalPiSecret;
