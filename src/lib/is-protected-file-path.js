const { foldEntryName } = require('../../kit/core/wash-dirs/mousecrewFileView');

const CREDENTIAL_NAMES = new Set([
  'auth.json', 'credentials', 'credentials.json', '.credentials.json', '.netrc', '.npmrc', '.pypirc',
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', 'id_ecdsa_sk', 'id_ed25519_sk',
]);
const ENV_EXAMPLES = new Set(['.env.example', '.env.sample', '.env.template']);

function isProtectedFilePath(relativePath) {
  return relativePath.split(/[\\/]/).some(part => {
    const name = part.toLowerCase();
    return CREDENTIAL_NAMES.has(name)
      || ((name === '.env' || name.startsWith('.env.')) && !ENV_EXAMPLES.has(name))
      || /\.(pem|key|p12|pfx)$/.test(name);
  });
}

// The check for a real on-disk path: fold each segment (NFKC + lowercase,
// shared with the .mousecrew name rule) so a file literally named
// credentialſ.json or id_rſa still matches its rule — the request spelling
// side stays literal, a folded spelling of a harmless name is no hit.
isProtectedFilePath.real = function isProtectedRealPath(relativePath) {
  return isProtectedFilePath(relativePath.split(/[\\/]/).map(foldEntryName).join('/'));
};

module.exports = isProtectedFilePath;
