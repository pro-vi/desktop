import { describe, it } from 'node:test';

import { runCheck } from './fixtures/mcp-connector/check.mjs';
import { startChecks } from './fixtures/mcp-connector/start.mjs';

describe('finding, starting and stopping the shared server', { concurrency: 4, skip: process.platform === 'win32' }, () => {
  for (const check of startChecks) it(check.name, { skip: check.skip }, () => runCheck(check));
});
