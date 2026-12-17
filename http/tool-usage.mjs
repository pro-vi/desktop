import fs from 'node:fs/promises';
import path from 'node:path';
import { atomicWriteFile } from '../fs-utils.mjs';

export function createToolUsage({ stateDir }) {
  // Per-route tool usage: call count, error count, and cumulative response
  // bytes per HTTP route, persisted to tool-usage.json so how agents use the
  // API stays measurable across restarts without transcripts. responseBytes
  // is the cost proxy for read-shaped tools; query/research output size also
  // lands in each run's artifacts. Liveness/auth transports (/health, OPTIONS,
  // 401/403) and /usage itself are not tool usage and stay uncounted.
  const toolUsagePath = path.join(stateDir, 'tool-usage.json');
  // waitRequestKinds.requests counts /runs/wait requests by
  // "<asked>/<ended>/<runState>", to tell apart the callers behind the route's
  // volume. asked: afterRevision against the run's revision at entry (missing:
  // absent or null; zero: any other value read as 0; current: at or above it).
  // ended: how the request ended (terminal: the run had already ended;
  // immediate: a live run returned without waiting; error:
  // run_status_unconfirmed). runState: whether the run last changed within
  // WAIT_QUIET_MS before entry, or `ended`. maxWaitersOnOneRun is the most
  // requests seen waiting on one run at once.
  const WAIT_ASKED = ['missing', 'zero', 'below', 'current'];
  const WAIT_ENDED = ['terminal', 'immediate', 'change', 'timeout', 'closed', 'error'];
  const WAIT_RUN_STATES = ['fresh', 'quiet', 'ended'];
  const WAIT_QUIET_MS = 10 * 60_000;
  const WAIT_REQUEST_KEYS = new Set(WAIT_ASKED.flatMap((asked) => WAIT_ENDED.flatMap((ended) => WAIT_RUN_STATES
    .filter((runState) => (ended === 'terminal') === (runState === 'ended'))
    .map((runState) => `${asked}/${ended}/${runState}`))));
  const toolUsage = {
    version: 1,
    counts: Object.create(null),
    waitRequestKinds: { since: Date.now(), maxWaitersOnOneRun: 0, requests: {} }
  };
  const addWaitRequests = (key, n) => {
    const requests = toolUsage.waitRequestKinds.requests;
    requests[key] = (requests[key] || 0) + n;
  };
  // Adds stored counts to the ones taken since start, so a request counted
  // before the file loads is not lost; a key outside WAIT_REQUEST_KEYS is dropped.
  const restoreWaitRequestKinds = (stored) => {
    if (!stored || typeof stored !== 'object') return;
    const kinds = toolUsage.waitRequestKinds;
    const since = Number(stored.since);
    if (Number.isFinite(since) && since > 0) kinds.since = Math.min(kinds.since, since);
    kinds.maxWaitersOnOneRun = Math.max(kinds.maxWaitersOnOneRun, Math.floor(Number(stored.maxWaitersOnOneRun) || 0));
    for (const [key, value] of Object.entries(stored.requests || {})) {
      const n = Math.floor(Number(value) || 0);
      if (WAIT_REQUEST_KEYS.has(key) && n > 0) addWaitRequests(key, n);
    }
  };
  let toolUsageWriteQueue = fs.readFile(toolUsagePath, 'utf8')
    .then((raw) => {
      const parsed = JSON.parse(raw);
      restoreWaitRequestKinds(parsed?.waitRequestKinds);
      const counts = parsed && typeof parsed === 'object' ? parsed.counts : null;
      if (!counts || typeof counts !== 'object') return;
      for (const [route, entry] of Object.entries(counts)) {
        if (!entry || typeof entry !== 'object') continue;
        toolUsage.counts[route] = {
          count: Math.max(0, Math.floor(Number(entry.count) || 0)),
          errors: Math.max(0, Math.floor(Number(entry.errors) || 0)),
          responseBytes: Math.max(0, Math.floor(Number(entry.responseBytes) || 0)),
          firstAt: Number(entry.firstAt) || Date.now(),
          lastAt: Number(entry.lastAt) || null
        };
      }
    })
    .catch(() => {});
  // The queue is replaced on every write, so a reader asks for the current one.
  const pendingToolUsageWrites = () => toolUsageWriteQueue;

  // A write gathers a burst for 250 ms and starts at least
  // TOOL_USAGE_WRITE_GAP_MS after the previous one (on the monotonic clock), so
  // a steady stream of calls costs one rewrite per gap. flushToolUsage writes a
  // pending change at once; shutdown drains through it.
  const TOOL_USAGE_WRITE_GAP_MS = 10_000;
  let toolUsageFlushTimer = null;
  let toolUsageLastWriteAt = -Infinity;
  const flushToolUsage = async () => {
    if (toolUsageFlushTimer) {
      clearTimeout(toolUsageFlushTimer);
      toolUsageFlushTimer = null;
      toolUsageLastWriteAt = performance.now();
      toolUsageWriteQueue = toolUsageWriteQueue
        .catch(() => {})
        .then(() => atomicWriteFile(toolUsagePath, `${JSON.stringify(toolUsage, null, 2)}\n`, { mode: 0o600 }))
        .catch(() => {});
    }
    await toolUsageWriteQueue;
  };
  const scheduleToolUsageFlush = () => {
    if (toolUsageFlushTimer) return;
    const delay = Math.max(250, toolUsageLastWriteAt + TOOL_USAGE_WRITE_GAP_MS - performance.now());
    toolUsageFlushTimer = setTimeout(() => { void flushToolUsage(); }, delay);
    toolUsageFlushTimer.unref?.();
  };
  const recordToolUsage = (route, statusCode, responseBytes) => {
    if (!route || route === '/health' || route === '/usage') return;
    const entry = toolUsage.counts[route] || (toolUsage.counts[route] = {
      count: 0,
      errors: 0,
      responseBytes: 0,
      firstAt: Date.now(),
      lastAt: null
    });
    entry.count += 1;
    if (statusCode >= 400) entry.errors += 1;
    entry.responseBytes += Math.max(0, Math.floor(Number(responseBytes) || 0));
    entry.lastAt = Date.now();
    scheduleToolUsageFlush();
  };
  const waitAskedKind = (requested, after, revision) => {
    if (requested === undefined || requested === null) return 'missing';
    if (after === 0) return 'zero';
    return after < revision ? 'below' : 'current';
  };
  const recordWaitRequest = (asked, ended, runState) => {
    const key = `${asked}/${ended}/${runState}`;
    if (!WAIT_REQUEST_KEYS.has(key)) return;
    addWaitRequests(key, 1);
    // A request whose client has gone sends no response, so no route count
    // schedules this write; the write gap makes scheduling again free.
    scheduleToolUsageFlush();
  };
  const noteWaitersOnOneRun = (waiting) => {
    const kinds = toolUsage.waitRequestKinds;
    if (waiting <= kinds.maxWaitersOnOneRun) return;
    kinds.maxWaitersOnOneRun = waiting;
    scheduleToolUsageFlush();
  };

  return {
    WAIT_QUIET_MS, toolUsage, pendingToolUsageWrites, flushToolUsage, recordToolUsage, waitAskedKind,
    recordWaitRequest, noteWaitersOnOneRun
  };
}
