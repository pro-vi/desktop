// Shows that the checks of the shared MCP server can fail: plants every defect
// that a check names, one at a time, and expects that check to fail for the reason
// given. It takes several minutes, so `npm test` only looks whether each defect
// still fits the code.
//
//   npm run test:mcp-defects
//   node --test --test-name-pattern="reply" tests/mcp-connector-defects.mjs
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { callChecks } from './fixtures/mcp-connector/calls.mjs';
import { runCheck } from './fixtures/mcp-connector/check.mjs';
import { patience } from './fixtures/mcp-connector/checkout.mjs';
import { connectorChecks } from './fixtures/mcp-connector/connector.mjs';
import { startChecks } from './fixtures/mcp-connector/start.mjs';

// Most checks fail by waiting in vain. So each must first pass with this limit,
// or a slow machine would look like a defect that was caught. It stays under the
// 60 s after which a connector gives up on a start script by itself.
patience.ms = Number(process.env.PATIENCE_MS || 30_000);

describe('a planted defect fails its check', { concurrency: 5 }, () => {
  for (const check of [...callChecks, ...connectorChecks, ...startChecks]) {
    it(check.name, { skip: check.skip }, async (t) => {
      await t.test('without a defect', () => runCheck(check));
      for (const [defect, patches, reason] of check.defects) {
        await t.test(defect, async () => {
          const failure = await runCheck(check, patches).then(() => null, (error) => error);
          assert.ok(failure, 'the check passes with this defect');
          assert.doesNotMatch(failure.message, /^PATCH/);
          assert.match(failure.message, reason);
        });
      }
    });
  }
});
