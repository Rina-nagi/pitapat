const { assertConfigFailure, configFailureCases, configFailureTestName, configFailureTestOptions, test } = require('./server-cli-helpers.cjs');

for (const row of configFailureCases.slice(8, 10)) {
  test(configFailureTestName(row), configFailureTestOptions, async (t) => assertConfigFailure(row, t));
}
