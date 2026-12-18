import test from 'node:test';
import assert from 'node:assert/strict';

import { captureNetworkJsonOverCdp } from '../network-json-capture.mjs';

const TARGET_URL = 'https://chatgpt.com/backend-api/conversation/11111111-2222-4333-8444-555555555555';

function createFakeCdp({ onCommand }) {
  const listeners = new Map();
  const commands = [];
  let activeSubscriptions = 0;

  const subscribe = (event, handler) => {
    activeSubscriptions += 1;
    let bucket = listeners.get(event);
    if (!bucket) {
      bucket = new Set();
      listeners.set(event, bucket);
    }
    bucket.add(handler);
    let removed = false;
    return () => {
      if (removed) return;
      removed = true;
      activeSubscriptions -= 1;
      bucket.delete(handler);
    };
  };

  const emit = (event, payload) => {
    for (const handler of [...(listeners.get(event) || [])]) {
      handler(payload);
    }
  };

  const sendCommand = (method, params) => {
    commands.push({ method, params });
    return onCommand(method, params, { emit, commands });
  };

  return {
    sendCommand,
    subscribe,
    emit,
    commands,
    activeSubscriptions: () => activeSubscriptions
  };
}

test('captureNetworkJsonOverCdp: hung Network.enable times out cleanly and cleans up listeners', async () => {
  const cdp = createFakeCdp({
    onCommand: (method) => {
      if (method === 'Network.enable') return new Promise(() => {});
      return Promise.resolve({});
    }
  });

  const startedAt = Date.now();
  const result = await captureNetworkJsonOverCdp({
    matchUrl: TARGET_URL,
    trigger: 'reload',
    sendCommand: cdp.sendCommand,
    subscribe: cdp.subscribe,
    timeoutMs: 35
  });
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(result, {
    ok: false,
    reason: 'network_enable_failed',
    detail: 'command_timeout'
  });
  assert.ok(elapsedMs < 1_000, `expected prompt timeout, took ${elapsedMs}ms`);
  assert.equal(cdp.activeSubscriptions(), 0);
  assert.deepEqual(cdp.commands.map((entry) => entry.method), ['Network.enable', 'Network.disable']);
});

test('captureNetworkJsonOverCdp: hung Page.reload and hung custom trigger time out cleanly', async () => {
  const reloadCdp = createFakeCdp({
    onCommand: (method) => {
      if (method === 'Page.reload') return new Promise(() => {});
      return Promise.resolve({});
    }
  });
  const reloadStart = Date.now();
  const reloadResult = await captureNetworkJsonOverCdp({
    matchUrl: TARGET_URL,
    trigger: 'reload',
    sendCommand: reloadCdp.sendCommand,
    subscribe: reloadCdp.subscribe,
    timeoutMs: 35
  });
  assert.deepEqual(reloadResult, {
    ok: false,
    reason: 'trigger_failed',
    detail: 'command_timeout'
  });
  assert.ok(Date.now() - reloadStart < 1_000);
  assert.equal(reloadCdp.activeSubscriptions(), 0);
  assert.deepEqual(reloadCdp.commands.map((entry) => entry.method), ['Network.enable', 'Page.reload', 'Network.disable']);

  const customCdp = createFakeCdp({
    onCommand: () => Promise.resolve({})
  });
  const customStart = Date.now();
  const customResult = await captureNetworkJsonOverCdp({
    matchUrl: TARGET_URL,
    trigger: () => new Promise(() => {}),
    sendCommand: customCdp.sendCommand,
    subscribe: customCdp.subscribe,
    timeoutMs: 35
  });
  assert.deepEqual(customResult, {
    ok: false,
    reason: 'trigger_failed',
    detail: 'command_timeout'
  });
  assert.ok(Date.now() - customStart < 1_000);
  assert.equal(customCdp.activeSubscriptions(), 0);
  assert.deepEqual(customCdp.commands.map((entry) => entry.method), ['Network.enable', 'Network.disable']);
});

test('captureNetworkJsonOverCdp: hung getResponseBody and hung Network.disable settle within timeout without hanging finally', async () => {
  const cdp = createFakeCdp({
    onCommand: (method, _params, { emit }) => {
      if (method === 'Network.enable') return Promise.resolve({});
      if (method === 'Page.reload') {
        emit('Network.responseReceived', {
          requestId: 'req-hung',
          response: { url: TARGET_URL, status: 200 }
        });
        emit('Network.loadingFinished', { requestId: 'req-hung' });
        return Promise.resolve({});
      }
      if (method === 'Network.getResponseBody') return new Promise(() => {});
      if (method === 'Network.disable') return new Promise(() => {});
      return Promise.resolve({});
    }
  });

  const startedAt = Date.now();
  const result = await captureNetworkJsonOverCdp({
    matchUrl: TARGET_URL,
    trigger: 'reload',
    sendCommand: cdp.sendCommand,
    subscribe: cdp.subscribe,
    timeoutMs: 40
  });
  const elapsedMs = Date.now() - startedAt;

  assert.deepEqual(result, {
    ok: false,
    reason: 'response_body_timeout',
    status: null,
    url: TARGET_URL
  });
  assert.ok(elapsedMs < 1_000, `expected bounded finally teardown, took ${elapsedMs}ms`);
  assert.equal(cdp.activeSubscriptions(), 0);
  assert.deepEqual(cdp.commands.map((entry) => entry.method), [
    'Network.enable',
    'Page.reload',
    'Network.getResponseBody',
    'Network.disable'
  ]);
});

test('captureNetworkJsonOverCdp: evicted body recovers on a later response and otherwise settles to lastUnreadable on timeout', async () => {
  // 1. Evicted first body does not fail capture early; a subsequent matching response succeeds.
  const payload = { conversation_id: '11111111-2222-4333-8444-555555555555', turns: 2 };
  const bodyJson = JSON.stringify(payload);
  let retryTimer = null;
  const recoveryCdp = createFakeCdp({
    onCommand: (method, params, { emit }) => {
      if (method === 'Network.enable') return Promise.resolve({});
      if (method === 'Page.reload') {
        emit('Network.responseReceived', {
          requestId: 'req-evicted',
          response: { url: TARGET_URL, status: 200 }
        });
        emit('Network.loadingFinished', { requestId: 'req-evicted' });
        retryTimer = setTimeout(() => {
          emit('Network.responseReceived', {
            requestId: 'req-fresh',
            response: { url: TARGET_URL, status: 200 }
          });
          emit('Network.loadingFinished', { requestId: 'req-fresh' });
        }, 15);
        return Promise.resolve({});
      }
      if (method === 'Network.getResponseBody') {
        if (params.requestId === 'req-evicted') {
          return Promise.reject(new Error('No resource with given identifier found'));
        }
        return Promise.resolve({ body: bodyJson, base64Encoded: false });
      }
      return Promise.resolve({});
    }
  });

  try {
    const recovered = await captureNetworkJsonOverCdp({
      matchUrl: TARGET_URL,
      trigger: 'reload',
      sendCommand: recoveryCdp.sendCommand,
      subscribe: recoveryCdp.subscribe,
      timeoutMs: 300
    });
    assert.deepEqual(recovered, {
      ok: true,
      status: 200,
      url: TARGET_URL,
      body: payload,
      byteLength: Buffer.byteLength(bodyJson, 'utf8')
    });
    assert.equal(recoveryCdp.activeSubscriptions(), 0);
  } finally {
    clearTimeout(retryTimer);
  }

  // 2. When no subsequent response arrives after eviction, timeout settles to lastUnreadable.
  const timeoutCdp = createFakeCdp({
    onCommand: (method, _params, { emit }) => {
      if (method === 'Network.enable') return Promise.resolve({});
      if (method === 'Page.reload') {
        emit('Network.responseReceived', {
          requestId: 'req-evicted-only',
          response: { url: TARGET_URL, status: 200 }
        });
        emit('Network.loadingFinished', { requestId: 'req-evicted-only' });
        return Promise.resolve({});
      }
      if (method === 'Network.getResponseBody') {
        return Promise.reject(new Error('No data found for resource with given identifier'));
      }
      return Promise.resolve({});
    }
  });

  const unreadable = await captureNetworkJsonOverCdp({
    matchUrl: TARGET_URL,
    trigger: 'reload',
    sendCommand: timeoutCdp.sendCommand,
    subscribe: timeoutCdp.subscribe,
    timeoutMs: 50
  });
  assert.deepEqual(unreadable, {
    ok: false,
    reason: 'response_body_unreadable',
    status: 200,
    url: TARGET_URL,
    detail: 'No data found for resource with given identifier'
  });
  assert.equal(timeoutCdp.activeSubscriptions(), 0);

  // 3. A non-evicted body read failure after trigger completion settles immediately without waiting for timeout.
  const immediateCdp = createFakeCdp({
    onCommand: (method, _params, { emit }) => {
      if (method === 'Network.enable') return Promise.resolve({});
      if (method === 'Page.reload') {
        setTimeout(() => {
          emit('Network.responseReceived', {
            requestId: 'req-broken',
            response: { url: TARGET_URL, status: 200 }
          });
          emit('Network.loadingFinished', { requestId: 'req-broken' });
        }, 5);
        return Promise.resolve({});
      }
      if (method === 'Network.getResponseBody') {
        return Promise.reject(new Error('Protocol error: target crashed'));
      }
      return Promise.resolve({});
    }
  });
  const immediateStart = Date.now();
  const immediateFail = await captureNetworkJsonOverCdp({
    matchUrl: TARGET_URL,
    trigger: 'reload',
    sendCommand: immediateCdp.sendCommand,
    subscribe: immediateCdp.subscribe,
    timeoutMs: 500
  });
  assert.deepEqual(immediateFail, {
    ok: false,
    reason: 'response_body_unreadable',
    status: 200,
    url: TARGET_URL,
    detail: 'Protocol error: target crashed'
  });
  assert.ok(Date.now() - immediateStart < 300);
  assert.equal(immediateCdp.activeSubscriptions(), 0);
});
