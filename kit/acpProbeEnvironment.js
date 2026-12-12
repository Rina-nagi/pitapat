'use strict';

function acpProbeEnvironment(extra) {
  const allowed = /^(PATH|HOME|USERPROFILE|SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|APPDATA|LOCALAPPDATA|PROGRAMFILES|PROGRAMFILES\(X86\)|TMP|TEMP|TMPDIR|LANG|LC_ALL|HTTP_PROXY|HTTPS_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR|NODE_EXTRA_CA_CERTS)$/i;
  return { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name))), ...extra };
}

module.exports = acpProbeEnvironment;
