// Generic CDP network JSON interceptor shared by Electron and Chrome CDP
// browser backends. Captures the first matching 2xx JSON response body triggered
// by an optional caller action while enforcing timeout, byte bounds, safe error
// handling (never quoting raw body snippets), and deterministic listener cleanup.

export const DEFAULT_CAPTURE_NETWORK_JSON_TIMEOUT_MS = 30_000;
export const DEFAULT_CAPTURE_NETWORK_JSON_MAX_BODY_BYTES = 16 * 1024 * 1024;

function normalizeMatcher(matchUrl) {
  if (typeof matchUrl === 'function') return (url) => {
    try { return Boolean(matchUrl(String(url || ''))); } catch { return false; }
  };
  if (matchUrl instanceof RegExp) return (url) => matchUrl.test(String(url || ''));
  if (typeof matchUrl === 'string' && matchUrl.trim()) {
    const needle = matchUrl.trim();
    return (url) => String(url || '').includes(needle);
  }
  throw new Error('capture_network_json_matcher_required');
}

function safeDetail(text) {
  return typeof text === 'string'
    ? text.replace(/[^\x20-\x7E]+/g, ' ').trim().slice(0, 200) || null
    : null;
}

function isEvictedBodyError(error) {
  const message = String(error?.message || '');
  return /no resource with given identifier|no data found for resource|evicted/i.test(message);
}

function raceWithTimeout(promise, ms) {
  const waitMs = Math.max(0, Math.floor(Number(ms) || 0));
  let handle = null;
  const timeout = new Promise((resolve) => {
    handle = setTimeout(() => resolve({ timedOut: true }), waitMs);
  });
  return Promise.race([
    Promise.resolve(promise).then(
      (value) => ({ timedOut: false, ok: true, value }),
      (error) => ({ timedOut: false, ok: false, error })
    ),
    timeout
  ]).finally(() => clearTimeout(handle));
}

export async function captureNetworkJsonOverCdp({
  matchUrl,
  trigger = null,
  sendCommand,
  subscribe,
  timeoutMs = DEFAULT_CAPTURE_NETWORK_JSON_TIMEOUT_MS,
  maxBodyBytes = DEFAULT_CAPTURE_NETWORK_JSON_MAX_BODY_BYTES
} = {}) {
  const matches = normalizeMatcher(matchUrl);
  if (typeof sendCommand !== 'function' || typeof subscribe !== 'function') {
    return { ok: false, reason: 'debugger_unavailable' };
  }
  const boundTimeout = Math.max(1, Math.floor(Number(timeoutMs) || DEFAULT_CAPTURE_NETWORK_JSON_TIMEOUT_MS));
  const boundMaxBytes = Math.max(1, Math.floor(Number(maxBodyBytes) || DEFAULT_CAPTURE_NETWORK_JSON_MAX_BODY_BYTES));
  const deadline = performance.now() + boundTimeout;
  const remainingMs = () => Math.max(0, Math.ceil(deadline - performance.now()));
  const hasTrigger = typeof trigger === 'function' || trigger === 'reload';

  let settled = false;
  let triggerStarted = !hasTrigger;
  let triggerDone = !hasTrigger;
  let finish;
  const outcome = new Promise((resolve) => {
    finish = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };
  });

  const pendingRequests = new Map();
  const bodyReads = new Set();
  let sawMatching2xx = false;
  let lastHttpStatus = null;
  let lastUrl = null;
  let lastUnreadable = null;
  let timer = null;

  const offResponse = subscribe('Network.responseReceived', ({ requestId, response } = {}) => {
    if (settled || !requestId || !response?.url) return;
    if (hasTrigger && !triggerStarted) return;
    const url = String(response.url);
    if (!matches(url)) return;
    lastUrl = url;
    const status = Number(response.status);
    if (Number.isInteger(status) && status >= 200 && status < 300) {
      sawMatching2xx = true;
      lastUnreadable = null;
      pendingRequests.set(requestId, { url, status });
    } else if (Number.isInteger(status)) {
      lastHttpStatus = status;
    }
  });

  const offFailed = subscribe('Network.loadingFailed', ({ requestId } = {}) => {
    if (requestId) pendingRequests.delete(requestId);
  });

  const offFinished = subscribe('Network.loadingFinished', async ({ requestId } = {}) => {
    if (settled || !requestId) return;
    const meta = pendingRequests.get(requestId);
    if (!meta) return;
    pendingRequests.delete(requestId);
    const reading = Promise.resolve().then(() => sendCommand('Network.getResponseBody', { requestId }));
    bodyReads.add(reading);
    try {
      const response = await reading;
      if (settled) return;
      const buf = response?.base64Encoded
        ? Buffer.from(String(response.body || ''), 'base64')
        : Buffer.from(String(response?.body || ''), 'utf8');
      if (buf.length > boundMaxBytes) {
        finish({
          ok: false,
          reason: 'response_body_too_large',
          status: meta.status,
          url: meta.url,
          maxBodyBytes: boundMaxBytes,
          actualBytes: buf.length
        });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(buf.toString('utf8'));
      } catch {
        finish({
          ok: false,
          reason: 'response_body_not_json',
          status: meta.status,
          url: meta.url
        });
        return;
      }
      finish({
        ok: true,
        status: meta.status,
        url: meta.url,
        body: parsed,
        byteLength: buf.length
      });
    } catch (error) {
      if (settled) return;
      const detail = safeDetail(error?.message);
      const failure = {
        ok: false,
        reason: 'response_body_unreadable',
        status: meta.status,
        url: meta.url,
        detail
      };
      // Ignore evicted or mid-trigger body-read failures so the triggered
      // reload response can still arrive and satisfy capture.
      if (!triggerDone || isEvictedBodyError(error) || pendingRequests.size > 0 || bodyReads.size > 1) {
        lastUnreadable = failure;
        return;
      }
      finish(failure);
    } finally {
      bodyReads.delete(reading);
    }
  });

  try {
    let enablePromise;
    try {
      enablePromise = sendCommand('Network.enable');
    } catch (error) {
      return { ok: false, reason: 'network_enable_failed', detail: safeDetail(error?.message) };
    }
    const enableResult = await raceWithTimeout(enablePromise, remainingMs());
    if (enableResult.timedOut) {
      return { ok: false, reason: 'network_enable_failed', detail: 'command_timeout' };
    }
    if (!enableResult.ok) {
      return { ok: false, reason: 'network_enable_failed', detail: safeDetail(enableResult.error?.message) };
    }

    if (hasTrigger && !settled) {
      triggerStarted = true;
      let triggerPromise;
      try {
        triggerPromise = typeof trigger === 'function'
          ? trigger({ sendCommand })
          : sendCommand('Page.reload', { ignoreCache: false });
      } catch (error) {
        return { ok: false, reason: 'trigger_failed', detail: safeDetail(error?.message) };
      }
      const triggerResult = await raceWithTimeout(triggerPromise, remainingMs());
      triggerDone = true;
      if (settled) return await outcome;
      if (triggerResult.timedOut) {
        return { ok: false, reason: 'trigger_failed', detail: 'command_timeout' };
      }
      if (!triggerResult.ok) {
        return { ok: false, reason: 'trigger_failed', detail: safeDetail(triggerResult.error?.message) };
      }
    } else {
      triggerStarted = true;
      triggerDone = true;
    }

    if (!settled) {
      timer = setTimeout(() => {
        if (lastUnreadable && pendingRequests.size === 0 && bodyReads.size === 0) {
          finish(lastUnreadable);
          return;
        }
        finish({
          ok: false,
          reason: sawMatching2xx
            ? 'response_body_timeout'
            : lastHttpStatus !== null
              ? 'http_error'
              : 'response_not_seen',
          status: lastHttpStatus,
          url: lastUrl
        });
      }, remainingMs());
    }
    return await outcome;
  } finally {
    settled = true;
    clearTimeout(timer);
    try { offResponse?.(); } catch {}
    try { offFailed?.(); } catch {}
    try { offFinished?.(); } catch {}
    if (bodyReads.size > 0) {
      await raceWithTimeout(Promise.allSettled([...bodyReads]), remainingMs());
    }
    let disablePromise;
    try {
      disablePromise = Promise.resolve(sendCommand('Network.disable')).catch(() => {});
    } catch {
      disablePromise = Promise.resolve();
    }
    await raceWithTimeout(disablePromise, remainingMs());
  }
}
