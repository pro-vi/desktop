import { isTerminalRunStatus } from '../../run-lifecycle.mjs';
import { positiveIntOr, requestSourceForBody } from '../request-fields.mjs';
import { parseBody, sendJson } from '../router.mjs';

export function createRunRoutes({
  awaitRunTranscriptTerminal, runsReady, archiveRunRecord, getRunPayload, waitForRunTransition,
  listRunsAction, openRunAction, recheckRunModeAction, retryRunAction
}) {
  const listRuns = async ({ req, res, url }) => {
    const body = req.method === 'POST' ? await parseBody(req) : {};
    const includeArchived = body.includeArchived === true || String(url.searchParams.get('includeArchived') || '').trim().toLowerCase() === 'true';
    const limit = positiveIntOr(body.limit || url.searchParams.get('limit'), 100, 500);
    const runs = await listRunsAction({ includeArchived, limit });
    return sendJson(res, 200, { ok: true, runs });
  };

  return {
    'GET /runs/list': listRuns,
    'POST /runs/list': listRuns,

    'POST /runs/get': async ({ req, res }) => {
      await runsReady;
      const body = await parseBody(req);
      return sendJson(res, 200, await getRunPayload(body));
    },

    'POST /runs/wait': async ({ req, res }) => {
      const body = await parseBody(req);
      const abortController = new AbortController();
      res.once('close', () => abortController.abort());
      const waited = await waitForRunTransition({
        runId: body.runId,
        afterRevision: body.afterRevision,
        waitTimeoutMs: body.waitTimeoutMs,
        signal: abortController.signal
      });
      if (res.destroyed || !waited) return;
      if (isTerminalRunStatus(waited.status) && waited.status === 'success') {
        await awaitRunTranscriptTerminal(waited.id);
      }
      const payload = await getRunPayload({ ...body, runId: waited.id });
      return sendJson(res, isTerminalRunStatus(waited.status) ? 200 : 202, payload);
    },

    'POST /runs/archive': async ({ req, res }) => {
      await runsReady;
      const body = await parseBody(req);
      const archived = await archiveRunRecord(String(body.runId || '').trim());
      return sendJson(res, 200, {
        ok: true,
        runId: archived.id,
        archivedAt: archived.archivedAt || null
      });
    },

    'POST /runs/open': async ({ req, res }) => {
      const body = await parseBody(req);
      const timeoutMs = positiveIntOr(body.timeoutMs, 30_000, 30 * 60_000);
      const opened = await openRunAction({
        runId: body.runId,
        timeoutMs,
        show: body.show !== false
      });
      return sendJson(res, 200, opened);
    },

    'POST /runs/recheck-mode': async ({ req, res }) => {
      const body = await parseBody(req);
      return sendJson(res, 200, await recheckRunModeAction({
        runId: body.runId,
        timeoutMs: positiveIntOr(body.timeoutMs, 30_000, 5 * 60_000)
      }));
    },

    'POST /runs/retry': async ({ req, res }) => {
      const body = await parseBody(req);
      const retried = await retryRunAction({
        runId: body.runId,
        timeoutMs: body.timeoutMs,
        fireAndForget: !!body.fireAndForget,
        show: !!body.show,
        modeIntent: body.modeIntent,
        confirmResend: body.confirmResend === true,
        source: requestSourceForBody(body)
      });
      return sendJson(res, retried.async ? 202 : 200, retried);
    }
  };
}
