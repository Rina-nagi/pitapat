'use strict';

function homeUrl(endpoint) {
  return new URL(endpoint, 'http://fixture');
}

function homePath(endpoint) {
  return decodeURIComponent(homeUrl(endpoint).pathname);
}

function homeThreadName(endpoint) {
  return homePath(endpoint).slice('/api/threads/'.length);
}

module.exports = { homeUrl, homePath, homeThreadName };
