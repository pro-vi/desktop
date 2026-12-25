import test from 'node:test';
import assert from 'node:assert/strict';

import { createHttpRouter } from '../http/router.mjs';
import { createProviderSlotLeases } from '../provider-slot-leases.mjs';

const thrown = {
  'a plain error': new Error('boom'),
  'a cookie that shows once a sign is dropped': new Error('Cookie: a\rb=S3cretValue01'),
  'no prototype': Object.create(null),
  'an unreadable message': { get message() { throw new Error('no'); } },
  'a code without its data': new Error('context_path_is_folder'),
  'a failure that JSON cannot hold': Object.assign(new Error('x'), { runFailure: { count: 5n } })
};

test('every request gets an answer, whatever its handler throws', { timeout: 60_000 }, async (t) => {
  const server = createHttpRouter({
    host: '127.0.0.1',
    serverId: 'router',
    tokenRef: { current: 'secret' },
    getGovernor: async () => ({}),
    providerSlots: createProviderSlotLeases(),
    recordToolUsage: () => {},
    routes: {
      'GET /throw/*': async ({ url }) => { throw thrown[decodeURIComponent(url.pathname.slice('/throw/'.length))]; },
      'GET /whole': async ({ res }) => {
        res.end('a'.repeat(20_000_000));
        throw new Error('after the answer was given');
      },
      'GET /late': async ({ res }) => {
        res.writeHead(200);
        res.write('the first part');
        throw new Error('after the head was sent');
      }
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const get = (path) => fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    headers: { authorization: 'Bearer secret' },
    signal: AbortSignal.timeout(30_000)
  });
  for (const name of Object.keys(thrown)) {
    const response = await get(`/throw/${encodeURIComponent(name)}`).catch((error) => assert.fail(`${name}: ${error.message}`));
    assert.equal(response.status, 500, name);
    const body = await response.text();
    assert.equal(JSON.parse(body).error, 'internal_error', name);
    assert.ok(!body.includes('S3cretValue01'), name);
  }
  assert.equal((await get('/whole').then((response) => response.text())).length, 20_000_000);
  await assert.rejects(get('/late').then((response) => response.text()), (error) => error.name !== 'TimeoutError');
});
