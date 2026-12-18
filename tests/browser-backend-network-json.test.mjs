import test from 'node:test';
import assert from 'node:assert/strict';

import { captureNetworkJsonOverCdp } from '../network-json-capture.mjs';

function makeFakeCdp() {
  const listeners = new Map();
  const commands = [];
  const bodies = new Map();

  const subscribe = (method, handler) => {
    const list = listeners.get(method) || [];
    list.push(handler);
    listeners.set(method, list);
    return () => {
      const next = (listeners.get(method) || []).filter((fn) => fn !== handler);
      if (next.length) listeners.set(method, next);
      else listeners.delete(method);
    };
  };

  const emit = (method, params) => {
    for (const fn of [...(listeners.get(method) || [])]) fn(params);
  };

  const sendCommand = async (method, params = {}) => {
    commands.push({ method, params });
    if (method === 'Network.getResponseBody') {
      const body = bodies.get(params.requestId);
      if (!body) throw new Error('missing_body');
      return body;
    }
    return {};
  };

  return { subscribe, emit, sendCommand, commands, bodies, listeners };
}

test('captureNetworkJsonOverCdp captures matching 2xx JSON (plain and base64) and cleans up listeners', async () => {
  const cdp = makeFakeCdp();
  const payload = { conversation_id: 'c-1', messages: [{ id: 'm1' }] };
  cdp.bodies.set('req-2', {
    base64Encoded: true,
    body: Buffer.from(JSON.stringify(payload), 'utf8').toString('base64')
  });

  const result = await captureNetworkJsonOverCdp({
    matchUrl: (url) => url.includes('/backend-api/conversations/c-1'),
    trigger: async () => {
      cdp.emit('Network.responseReceived', { requestId: 'req-1', response: { url: 'https://chatgpt.com/other', status: 200 } });
      cdp.emit('Network.loadingFinished', { requestId: 'req-1' });
      cdp.emit('Network.responseReceived', { requestId: 'req-2', response: { url: 'https://chatgpt.com/backend-api/conversations/c-1?num_turns=10', status: 200 } });
      cdp.emit('Network.loadingFinished', { requestId: 'req-2' });
    },
    sendCommand: cdp.sendCommand,
    subscribe: cdp.subscribe,
    timeoutMs: 2_000
  });

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, payload);
  assert.equal(cdp.listeners.size, 0, 'all CDP listeners must be unsubscribed');
  assert.equal(cdp.commands.at(-1).method, 'Network.disable');
});

test('captureNetworkJsonOverCdp handles non-JSON without leaking body, oversized bodies, 4xx/5xx, and timeouts', async () => {
  // 1. Non-JSON response never leaks raw body text.
  const cdpNonJson = makeFakeCdp();
  cdpNonJson.bodies.set('req-html', { base64Encoded: false, body: '<html>SECRET_BODY_SNIPPET</html>' });
  const nonJson = await captureNetworkJsonOverCdp({
    matchUrl: '/api/chat',
    trigger: async () => {
      cdpNonJson.emit('Network.responseReceived', { requestId: 'req-html', response: { url: 'https://chatgpt.com/api/chat', status: 200 } });
      cdpNonJson.emit('Network.loadingFinished', { requestId: 'req-html' });
    },
    sendCommand: cdpNonJson.sendCommand,
    subscribe: cdpNonJson.subscribe,
    timeoutMs: 1_000
  });
  assert.equal(nonJson.ok, false);
  assert.equal(nonJson.reason, 'response_body_not_json');
  assert.equal(JSON.stringify(nonJson).includes('SECRET_BODY_SNIPPET'), false);
  assert.equal(cdpNonJson.listeners.size, 0);

  // 2. maxBodyBytes enforcement.
  const cdpBig = makeFakeCdp();
  cdpBig.bodies.set('req-big', { base64Encoded: false, body: JSON.stringify({ big: 'x'.repeat(2048) }) });
  const tooLarge = await captureNetworkJsonOverCdp({
    matchUrl: '/api/big',
    trigger: async () => {
      cdpBig.emit('Network.responseReceived', { requestId: 'req-big', response: { url: 'https://chatgpt.com/api/big', status: 200 } });
      cdpBig.emit('Network.loadingFinished', { requestId: 'req-big' });
    },
    sendCommand: cdpBig.sendCommand,
    subscribe: cdpBig.subscribe,
    timeoutMs: 1_000,
    maxBodyBytes: 512
  });
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.reason, 'response_body_too_large');
  assert.equal(tooLarge.maxBodyBytes, 512);
  assert.equal(cdpBig.listeners.size, 0);

  // 3. 403 / 500 HTTP error status reported on timeout.
  const cdp403 = makeFakeCdp();
  const forbidden = await captureNetworkJsonOverCdp({
    matchUrl: /conversations/,
    trigger: async () => {
      cdp403.emit('Network.responseReceived', { requestId: 'req-403', response: { url: 'https://chatgpt.com/backend-api/conversations/c-1', status: 403 } });
    },
    sendCommand: cdp403.sendCommand,
    subscribe: cdp403.subscribe,
    timeoutMs: 30
  });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.reason, 'http_error');
  assert.equal(forbidden.status, 403);
  assert.equal(cdp403.listeners.size, 0);

  // 4. Plain timeout when no matching response arrives.
  const cdpTimeout = makeFakeCdp();
  const timedOut = await captureNetworkJsonOverCdp({
    matchUrl: '/never',
    trigger: async () => {},
    sendCommand: cdpTimeout.sendCommand,
    subscribe: cdpTimeout.subscribe,
    timeoutMs: 30
  });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.reason, 'response_not_seen');
  assert.equal(cdpTimeout.listeners.size, 0);
});

test('captureNetworkJsonOverCdp bounds hung CDP commands to timeoutMs and always unsubscribes listeners', async (t) => {
  for (const [hungMethod, expectedReason] of [
    ['Network.enable', 'network_enable_failed'],
    ['Page.reload', 'trigger_failed'],
    ['Network.getResponseBody', 'response_body_timeout'],
    ['Network.disable', null]
  ]) {
    await t.test(`hung ${hungMethod}`, async () => {
      const cdp = makeFakeCdp();
      const payload = { ok: true, id: 'done' };
      const sendCommand = async (method, params = {}) => {
        cdp.commands.push({ method, params });
        if (method === hungMethod) {
          return await new Promise(() => {});
        }
        if (method === 'Page.reload' && (hungMethod === 'Network.getResponseBody' || hungMethod === 'Network.disable')) {
          cdp.emit('Network.responseReceived', {
            requestId: 'req-hung',
            response: { url: 'https://chatgpt.com/backend-api/conversations/c-hung', status: 200 }
          });
          cdp.emit('Network.loadingFinished', { requestId: 'req-hung' });
        }
        if (method === 'Network.getResponseBody') {
          return { base64Encoded: false, body: JSON.stringify(payload) };
        }
        return {};
      };

      const startedAt = Date.now();
      const result = await captureNetworkJsonOverCdp({
        matchUrl: '/backend-api/conversations/c-hung',
        trigger: 'reload',
        sendCommand,
        subscribe: cdp.subscribe,
        timeoutMs: 40
      });
      const elapsedMs = Date.now() - startedAt;

      assert.equal(elapsedMs < 500, true, `${hungMethod} hung for ${elapsedMs}ms`);
      assert.equal(cdp.listeners.size, 0, 'all CDP listeners must be unsubscribed after timeout');
      if (hungMethod === 'Network.disable') {
        assert.equal(result.ok, true);
        assert.deepEqual(result.body, payload);
      } else {
        assert.equal(result.ok, false);
        assert.equal(result.reason, expectedReason);
      }
    });
  }
});

test('captureNetworkJsonOverCdp ignores pre-reload and evicted getResponseBody failures until the reloaded response arrives', async () => {
  const cdp = makeFakeCdp();
  const payload = { conversation_id: 'c-reload', messages: [{ id: 'm-fresh' }] };
  const sendCommand = async (method, params = {}) => {
    cdp.commands.push({ method, params });
    if (method === 'Network.enable') {
      // A stale pre-reload response arrives before Page.reload begins.
      cdp.emit('Network.responseReceived', {
        requestId: 'req-pre',
        response: { url: 'https://chatgpt.com/backend-api/conversations/c-reload', status: 200 }
      });
      cdp.emit('Network.loadingFinished', { requestId: 'req-pre' });
      return {};
    }
    if (method === 'Page.reload') {
      // First an evicted response from the outgoing document fails getResponseBody.
      cdp.emit('Network.responseReceived', {
        requestId: 'req-evicted',
        response: { url: 'https://chatgpt.com/backend-api/conversations/c-reload', status: 200 }
      });
      cdp.emit('Network.loadingFinished', { requestId: 'req-evicted' });
      // Then the reloaded document's response arrives shortly afterwards.
      setTimeout(() => {
        cdp.emit('Network.responseReceived', {
          requestId: 'req-fresh',
          response: { url: 'https://chatgpt.com/backend-api/conversations/c-reload', status: 200 }
        });
        cdp.emit('Network.loadingFinished', { requestId: 'req-fresh' });
      }, 10);
      return {};
    }
    if (method === 'Network.getResponseBody') {
      if (params.requestId === 'req-evicted' || params.requestId === 'req-pre') {
        throw new Error('No resource with given identifier found');
      }
      return { base64Encoded: false, body: JSON.stringify(payload) };
    }
    return {};
  };

  const result = await captureNetworkJsonOverCdp({
    matchUrl: '/backend-api/conversations/c-reload',
    trigger: 'reload',
    sendCommand,
    subscribe: cdp.subscribe,
    timeoutMs: 500
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.body, payload);
  assert.equal(cdp.listeners.size, 0);
  assert.equal(cdp.commands.at(-1).method, 'Network.disable');
});
