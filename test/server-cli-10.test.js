const { assertConfigFailure, configFailureCases, configFailureTestName, configFailureTestOptions, test } = require('./server-cli-helpers.cjs');

for (const row of configFailureCases.slice(0, 3)) {
  test(configFailureTestName(row), configFailureTestOptions, async (t) => assertConfigFailure(row, t));
}
