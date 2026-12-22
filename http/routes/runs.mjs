import { isTerminalRunStatus, runProgress, withoutAnswerPreview } from '../../run-lifecycle.mjs';
import { positiveIntOr, requestSourceForBody } from '../request-fields.mjs';
import { parseBody, sendJson } from '../router.mjs';

export function createRunRoutes({
  awaitRunTranscriptTerminal, runsReady, archiveRunRecord, getRunPayload, waitForRunTransition,
  listRunsAction, listRunPage, verifiedAnswerText, openRunAction, recheckRunModeAction, retryRunAction
}) {
  const listRuns = async ({ req, res, url }) => {
    const body = req.method === 'POST' ? await parseBody(req) : {};
    const includeArchived = body.includeArchived === true || String(url.searchParams.get('includeArchived') || '').trim().toLowerCase() === 'true';
    const options = {};
    for (const field of ['view', 'key', 'vendorId', 'kind', 'status', 'search', 'answerSearch', 'cursor']) {
      if (Object.hasOwn(body, field)) options[field] = body[field];
      else if (url.searchParams.has(field)) options[field] = url.searchParams.get(field);
    }
    for (const field of ['runId', 'matchStart', 'previewChars']) {
      const values = url.searchParams.getAll(field);
      if (!values.length) {
        if (Object.hasOwn(body, field)) options[field] = body[field];
        continue;
      }
      if (Object.hasOwn(body, field) || values.length !== 1 || (field !== 'runId' && !/^\d+$/.test(values[0]))) {
        throw new Error('invalid_run_filter');
      }
      options[field] = field === 'runId' ? values[0] : Number(values[0]);
    }
    if (url.searchParams.has('flexibleWhitespace')) {
      const values = url.searchParams.getAll('flexibleWhitespace');
      if (Object.hasOwn(body, 'flexibleWhitespace') || values.length !== 1 || !['true', 'false'].includes(values[0])) {
        throw new Error('invalid_run_filter');
      }
      options.flexibleWhitespace = values[0] === 'true';
    } else if (Object.hasOwn(body, 'flexibleWhitespace')) {
      options.flexibleWhitespace = body.flexibleWhitespace;
    }
    if (options.flexibleWhitespace === false) delete options.flexibleWhitespace;
    if (Object.keys(options).length) {
      if (Object.hasOwn(body, 'includeArchived') && typeof body.includeArchived !== 'boolean' ||
        url.searchParams.has('includeArchived') && !/^(true|false)$/i.test(url.searchParams.get('includeArchived'))) {
        throw new Error('invalid_run_filter');
      }
      if (Object.hasOwn(body, 'limit')) options.limit = body.limit;
      else if (url.searchParams.has('limit')) options.limit = Number(url.searchParams.get('limit'));
      const cancel = new AbortController();
      res.once('close', () => cancel.abort());
      const page = await listRunPage({ ...options, includeArchived }, verifiedAnswerText, cancel.signal);
      if (res.destroyed) return;
      return sendJson(res, 200, { ok: true, ...page });
    }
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
      const statusCode = isTerminalRunStatus(waited.status) ? 200 : 202;
      // The verified reader only needs a receipt before requesting its slice.
      // A transcript can still be publishing, independently of the saved answer.
      if (body.view === 'progress') {
        return sendJson(res, statusCode, { ok: true, run: runProgress(waited) });
      }
      if (waited.status === 'success') {
        await awaitRunTranscriptTerminal(waited.id);
      }
      const payload = await getRunPayload({ ...body, runId: waited.id });
      payload.run = withoutAnswerPreview(payload.run);
      return sendJson(res, statusCode, payload);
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
