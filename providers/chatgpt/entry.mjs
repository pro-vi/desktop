import { parseChatGptEntryTarget } from '../../chatgpt-location.mjs';
import {
  chatSurfaceActivationError,
  chatgptComposerSurface,
  clipText,
  sleep
} from './page.mjs';
import { CHATGPT_MODE_PICKER_PRIMITIVES_JS } from '../../chatgpt-ui-primitives.mjs';

function blockedTitle(kind) {
  if (kind === 'login') return 'Needs sign-in';
  if (kind === 'captcha') return 'Needs CAPTCHA';
  if (kind === 'blocked') return 'Access blocked';
  if (kind === 'ui') return 'Needs page ready';
  return 'Needs attention';
}

function chatSurfaceClickAttempt(snap = {}) {
  return {
    action: String(snap?.action || 'none'),
    reason: clipText(snap?.reason || '', 160) || null,
    label: clipText(snap?.label || '', 160) || null,
    activeIntent: snap?.activeIntent ? String(snap.activeIntent) : null,
    menuOpen: typeof snap?.menuOpen === 'boolean' ? snap.menuOpen : null,
    at: new Date().toISOString()
  };
}

async function readDocumentEpoch(page) {
  const value = await page.eval(`(() => {
      const value = Number(globalThis.performance?.timeOrigin);
      return Number.isFinite(value) && value > 0 ? value : null;
    })()`);
  const epoch = Number(value);
  return Number.isFinite(epoch) && epoch > 0 ? epoch : null;
}

async function waitForDocumentReplacement(page, priorEpoch, deadline) {
  while (Date.now() < deadline) {
    const currentEpoch = await readDocumentEpoch(page).catch(() => null);
    if (currentEpoch !== null && currentEpoch !== priorEpoch) return;
    await sleep(Math.min(100, Math.max(1, deadline - Date.now())));
  }
  const error = new Error('navigation_document_not_replaced');
  error.code = 'navigation_document_not_replaced';
  throw error;
}

// Navigates and returns once the page holds a new document, so a reload of
// the URL the tab already shows is told apart from no navigation at all.
export async function navigateToNewDocument(page, url, deadline) {
  const priorDocumentEpoch = await readDocumentEpoch(page).catch(() => null);
  if (priorDocumentEpoch === null) {
    const error = new Error('navigation_document_epoch_unavailable');
    error.code = 'compatibility_drift';
    throw error;
  }
  await page.navigate(url);
  await waitForDocumentReplacement(page, priorDocumentEpoch, deadline);
}

export async function prepareChatEntry(
  page,
  run,
  blockedState,
  { chatUrl, timeoutMs = 30_000, forceNavigation = false, ensureReady: ensureReadyFn = null } = {}
) {
  const runEnsureReady = ensureReadyFn || ((opts) => ensureReady(page, run, blockedState, opts));
  const target = parseChatGptEntryTarget(chatUrl);
  const currentUrl = await page.getUrl().catch(() => '');
  const effectiveTimeoutMs = Math.max(1, Math.floor(Number(timeoutMs) || 30_000));
  const deadline = Date.now() + effectiveTimeoutMs;
  if (forceNavigation) {
    await navigateToNewDocument(page, target.chatUrl, deadline);
    await runEnsureReady({ timeoutMs: Math.max(1, deadline - Date.now()) });
  } else {
    if (currentUrl !== target.chatUrl) await page.navigate(target.chatUrl);
    // Ordinary query and sync navigation historically received a full readiness
    // window after navigation completed. Route verification opts into the
    // combined navigation/replacement deadline above.
    await runEnsureReady({ timeoutMs: effectiveTimeoutMs });
  }
  return target;
}

export async function detectChallenge(page) {
  const result = await page.eval(`(() => {
      const url = location.href || '';
      const title = document.title || '';
      const readyState = document.readyState || '';
      const bodyText = (document.body?.innerText || '').slice(0, 5000);
      const iframeSrcs = Array.from(document.querySelectorAll('iframe'))
        .map(f => String(f.getAttribute('src') || ''))
        .filter(Boolean);
      const visible = (n) => {
        if (!n) return false;
        const r = n.getBoundingClientRect();
        const style = window.getComputedStyle(n);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };

      const hasTurnstile = iframeSrcs.some(s => /turnstile/i.test(s)) || !!document.querySelector('iframe[src*=\"turnstile\" i]');
      const hasArkose = iframeSrcs.some(s => /arkoselabs|arkose/i.test(s)) || !!document.querySelector('iframe[src*=\"arkose\" i], iframe[src*=\"arkoselabs\" i]');
      const hasVerifyButton = Array.from(document.querySelectorAll('button, a'))
        .some(b => /verify you are human|human verification|i am human/i.test((b.textContent || '').trim()));

      const looks403 = /\\b403\\b|access denied|forbidden|unusual traffic|verify/i.test(bodyText) && !/prompt/i.test(bodyText);
      const hasAuthInput = !!document.querySelector('input[type=\"password\"], input[name=\"password\"], input[autocomplete=\"current-password\"]');
      const hasLoginText = /log in|sign in|continue with/i.test(bodyText);

      const prompt = (() => {
        const pickPrompt = (nodes) => {
          const editable = (n) => {
            if (!n) return false;
            if (!visible(n)) return false;
            if (n.matches('textarea')) return !n.disabled && !n.readOnly;
            if (n.matches('input')) return !n.disabled && !n.readOnly && !/password|search|email|url|number|tel/i.test(String(n.type || 'text'));
            return !!n.isContentEditable || n.getAttribute('contenteditable') === 'true' || n.getAttribute('role') === 'textbox';
          };
          const score = (n) => {
            const r = n.getBoundingClientRect();
            const label = [
              n.getAttribute('aria-label') || '',
              n.getAttribute('placeholder') || '',
              n.getAttribute('name') || '',
              n.getAttribute('id') || '',
              n.getAttribute('data-testid') || ''
            ].join(' ').toLowerCase();
            let s = 0;
            if (/prompt|message|ask|chat|query|input/.test(label)) s += 80;
            if (n.matches('textarea')) s += 50;
            if (n.isContentEditable || n.getAttribute('contenteditable') === 'true') s += 35;
            if (n.getAttribute('role') === 'textbox') s += 25;
            if (r.width >= 260 && r.height >= 26) s += 20;
            s += Math.min(180, Math.max(0, (r.width * r.height) / 2500));
            s += Math.max(0, r.y / 8);
            return s;
          };
          let best = null;
          let bestScore = -Infinity;
          for (const n of nodes) {
            if (!editable(n)) continue;
            const s = score(n);
            if (s > bestScore) {
              bestScore = s;
              best = n;
            }
          }
          return best;
        };

        const base = Array.from(document.querySelectorAll(${JSON.stringify(page.selectors.promptTextarea)}));
        const fallback = Array.from(document.querySelectorAll('main textarea, main [role=\"textbox\"], main [contenteditable=\"true\"], textarea, [role=\"textbox\"], [contenteditable=\"true\"]'));
        const uniq = [];
        const seen = new Set();
        for (const n of [...base, ...fallback]) {
          if (!n || seen.has(n)) continue;
          seen.add(n);
          uniq.push(n);
        }
        return pickPrompt(uniq);
      })();

      const rawPromptVisible = !!prompt;
      ${CHATGPT_MODE_PICKER_PRIMITIVES_JS}
      ${chatgptComposerSurface.toString()}
      const chatSurface = location.hostname === 'chatgpt.com'
        ? chatgptComposerSurface({ document, prompt, visible, isSelected: modePickerPrimitives.modeOptionLooksSelected })
        : null;

      const sendVisible = (() => {
        const labelOf = (n) =>
          [
            n.getAttribute('aria-label') || '',
            n.getAttribute('title') || '',
            n.getAttribute('data-testid') || '',
            n.textContent || ''
          ]
            .join(' ')
            .replace(/\\s+/g, ' ')
            .trim()
            .toLowerCase();
        return Array.from(document.querySelectorAll(${JSON.stringify(page.selectors.sendButton)})).some((n) => {
          if (!visible(n)) return false;
          const label = labelOf(n);
          if (/stop|cancel|retry|signin|sign in|log in|login|continue with|google|microsoft|apple/.test(label)) return false;
          return /send|submit|run|go|ask|reply/.test(label) || n.matches('[data-testid=\"send-button\"], [aria-label=\"Send prompt\"], [aria-label=\"Send\"]');
        });
      })();
      const loginLike = hasAuthInput || (!rawPromptVisible && hasLoginText);
      const promptVisible = rawPromptVisible && (!hasAuthInput || sendVisible);

      const blocked = hasTurnstile || hasArkose || hasVerifyButton || looks403 || (loginLike && !promptVisible);
      const kind = (hasTurnstile || hasArkose || hasVerifyButton) ? 'captcha' : (loginLike ? 'login' : (looks403 ? 'blocked' : null));
      // As of ChatGPT web 2026-10-14, a project page fetches /backend-api/gizmos/<project id>;
      // when the account cannot open the project that request answers 403 or 404 and the
      // page shows "Loading project" without ever rendering a composer.
      const projectAccess = (() => {
        const match = /^\\/g\\/(g-p-[0-9a-f]{32})(?:-[^/]*)?\\/project\\/?$/.exec(location.pathname);
        if (!match) return null;
        const gizmoPath = '/backend-api/gizmos/' + match[1];
        let status = null;
        for (const entry of performance.getEntriesByType('resource')) {
          try {
            if (new URL(entry.name).pathname === gizmoPath && entry.responseStatus) status = entry.responseStatus;
          } catch {}
        }
        return { projectId: match[1], status };
      })();
      return {
        url, title, readyState, chatSurface,
        blocked,
        promptVisible,
        kind,
        projectAccess,
        indicators: { hasTurnstile, hasArkose, hasVerifyButton, looks403, loginLike, rawPromptVisible, sendVisible }
      };
    })()`);

  return result;
}

async function enterBlockedState(blockedState, run, st) {
  if (!blockedState.blocked) {
    blockedState.blocked = true;
    blockedState.blockedKind = st?.kind || null;
    await run.progress({
      phase: 'awaiting_user',
      blocked: true,
      blockedKind: blockedState.blockedKind || 'blocked',
      blockedTitle: blockedTitle(blockedState.blockedKind)
    });
    await blockedState.onBlocked?.(st);
  }
}

async function exitBlockedStateIfNeeded(blockedState, run) {
  if (blockedState.blocked) {
    blockedState.blocked = false;
    blockedState.blockedKind = null;
    await run.progress({ blocked: false, blockedKind: null, blockedTitle: null });
    await blockedState.onUnblocked?.();
  }
}

export async function waitForPromptVisible(
  page,
  run,
  blockedState,
  { timeoutMs = 10 * 60_000, pollMs = 500 } = {}
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    run.throwIfStopRequested();
    const st = await detectChallenge(page).catch(() => null);
    if (st?.projectAccess?.status === 403 || st?.projectAccess?.status === 404) {
      // The provider refused the project, so no one can make this page ready.
      await exitBlockedStateIfNeeded(blockedState, run);
      const err = new Error('project_unavailable');
      err.data = { url: st.url || null, projectId: st.projectAccess.projectId, status: st.projectAccess.status };
      throw err;
    }
    if (st?.blocked) await enterBlockedState(blockedState, run, st);
    if (st?.promptVisible) return st;

    const elapsed = Date.now() - start;
    if (!blockedState.blocked && elapsed > 5000 && st?.readyState === 'complete') {
      await enterBlockedState(blockedState, run, { ...(st || {}), blocked: true, kind: 'ui' });
    }
    await sleep(pollMs);
  }
  const last = await detectChallenge(page).catch(() => null);
  const err = new Error('timeout_waiting_for_prompt');
  err.data = last;
  throw err;
}

async function ensureReadyImpl(page, run, blockedState, { timeoutMs = 10 * 60_000 } = {}) {
  await run.progress({ phase: 'waiting_for_ready', blocked: false, blockedKind: null, blockedTitle: null });
  const st = await detectChallenge(page).catch(() => null);
  if (st?.blocked) {
    await enterBlockedState(blockedState, run, st);
  }
  const ready = await waitForPromptVisible(page, run, blockedState, { timeoutMs });
  await exitBlockedStateIfNeeded(blockedState, run);
  return ready;
}

export async function ensureReady(page, run, blockedState, options = {}) {
  return await page.runCompatibilityCapability(
    'readiness',
    async () => await ensureReadyImpl(page, run, blockedState, options),
    { anchorId: 'prompt-textarea', postcondition: (result) => result?.promptVisible === true, authoritativeTerminal: true }
  );
}

// Every ChatGPT send requires Chat, independently of reasoning selection.
export async function ensureChat(
  page,
  run,
  blockedState,
  { timeoutMs = 20_000, ensureReady: ensureReadyFn = null } = {}
) {
  const runEnsureReady = ensureReadyFn || ((opts) => ensureReady(page, run, blockedState, opts));
  let ready = await runEnsureReady({ timeoutMs });
  let chatGptHost = false;
  try { chatGptHost = new URL(ready?.url || '').hostname === 'chatgpt.com'; } catch {}
  if (page.vendorId !== 'chatgpt' && !chatGptHost) return ready;
  if (ready?.chatSurface?.active === true) return ready;
  const startedAt = Date.now();
  const limit = Math.min(timeoutMs, 20_000);
  const attempts = [];
  let clicked = false;
  while (Date.now() - startedAt < limit) {
    run.throwIfStopRequested();
    const surface = ready?.chatSurface;
    if (surface?.active === true) return ready;
    if (surface?.reason === 'chat_surface_required') break;
    if (!clicked && surface?.action === 'pointer_chat_surface' && surface?.rect?.w > 0 && surface?.rect?.h > 0) {
      attempts.push(chatSurfaceClickAttempt({ ...surface, label: 'Chat' }));
      await page.clickAt(
        surface.rect.x + surface.rect.w / 2,
        surface.rect.y + surface.rect.h / 2,
        null,
        { throwIfStopRequested: () => run.throwIfStopRequested() }
      );
      clicked = true;
    }
    await sleep(250);
    ready = await runEnsureReady({ timeoutMs: Math.max(1, limit - (Date.now() - startedAt)) });
  }
  throw chatSurfaceActivationError(ready?.chatSurface, attempts);
}

export async function assertChatBeforeSend(page, run) {
  run.throwIfStopRequested();
  const state = await detectChallenge(page);
  let chatGptHost = false;
  try { chatGptHost = new URL(state?.url || '').hostname === 'chatgpt.com'; } catch {}
  if (page.vendorId !== 'chatgpt' && !chatGptHost) return;
  if (state?.chatSurface?.active !== true || state?.promptVisible !== true) {
    throw chatSurfaceActivationError(state?.chatSurface);
  }
}
