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

  let settled = false;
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

  const offResponse = subscribe('Network.responseReceived', ({ requestId, response } = {}) => {
    if (settled || !requestId || !response?.url) return;
    const url = String(response.url);
    if (!matches(url)) return;
    lastUrl = url;
    const status = Number(response.status);
    if (Number.isInteger(status) && status >= 200 && status < 300) {
      sawMatching2xx = true;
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
      finish({
        ok: false,
        reason: 'response_body_unreadable',
        status: meta.status,
        url: meta.url,
        detail: safeDetail(error?.message)
      });
    } finally {
      bodyReads.delete(reading);
    }
  });

  const timer = setTimeout(() => {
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
  }, boundTimeout);

  let step = 'network_enable_failed';
  try {
    await sendCommand('Network.enable');
    step = 'trigger_failed';
    if (!settled) {
      if (typeof trigger === 'function') {
        await trigger({ sendCommand });
      } else if (trigger === 'reload') {
        await sendCommand('Page.reload', { ignoreCache: false });
      }
    }
    return await outcome;
  } catch (error) {
    return {
      ok: false,
      reason: step,
      detail: safeDetail(error?.message)
    };
  } finally {
    settled = true;
    clearTimeout(timer);
    try { offResponse?.(); } catch {}
    try { offFailed?.(); } catch {}
    try { offFinished?.(); } catch {}
    await Promise.allSettled([...bodyReads]);
    await sendCommand('Network.disable').catch(() => {});
  }
}
