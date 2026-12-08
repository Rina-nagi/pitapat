// A `lookup` for node:net / node:http(s) / undici that answers one name with
// one address and leaves the name itself in the request: the Host header and
// the TLS servername still come from the URL, so the far side's certificate is
// verified against the name rather than against 100.x.
function addressLookup(address, family) {
  return (hostname, options, callback) => {
    if (options && options.all) return callback(null, [{ address, family }]);
    return callback(null, address, family);
  };
}

module.exports = addressLookup;