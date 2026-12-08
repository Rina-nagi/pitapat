'use strict';

module.exports = function acpHomeEnv(home) {
  return { HOME: home, USERPROFILE: home };
};
