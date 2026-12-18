import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  HOST_DOM_COLLECTION_HELPERS_JS,
  chatSurfaceActivationError,
  chatgptComposerSurface,
  clipText,
  expandChatGptUserMessages,
  freshStopCountScript,
  jitter,
  recordPreSendStopControlsScript,
  sleep
} from './page.mjs';
import { CHATGPT_MODE_PICKER_PRIMITIVES_JS } from '../../chatgpt-ui-primitives.mjs';
import { recordSendAcknowledged, recordSendGesture } from '../../run-failure.mjs';

const PROMPT_DELIVERY_READ_TIMEOUT_MS = 2_000;

// Deep Research selected in the composer shows inside the prompt editor: as
// an inline pill or system hint earlier, and as an app-mention token linking
// app://connector_openai_deep_research now (observed 2026-09-26). The prompt
// is typed after it, since clearing the editor would drop the selection.
export const DEEP_RESEARCH_INLINE_SELECTION_SELECTOR = [
  '[data-inline-selection-pill][data-id="plugin:connector_openai_deep_research"]',
  '[data-system-hint-type="plugin:connector_openai_deep_research"]',
  '[data-prompt-link-href="app://connector_openai_deep_research"]'
].join(', ');

// Letters and digits only, so markdown rendering, list bullets and line
// breaks in the recorded user turn do not count as differences.
function letterCore(text) {
  return String(text || '').replace(/[^\p{L}\p{N}]+/gu, '');
}

export async function openComposerAction(
  page,
  run,
  { intent, timeoutMs = 10_000, evaluate = (script) => page.eval(script) } = {}
) {
  const normalizedIntent = String(intent || '').trim().toLowerCase();
  if (!normalizedIntent) return null;

  const buttonSel = JSON.stringify(page.selectors.composerMenuButton || '');
  const menuSel = JSON.stringify(page.selectors.composerMenu || page.selectors.researchModeMenu || '');
  const itemSel = JSON.stringify(page.selectors.composerMenuItem || '');
  const promptSel = JSON.stringify(page.selectors.promptTextarea || '');
  const legacyResearchButtonSel = JSON.stringify(page.selectors.researchModeButton || '');
  const legacyResearchOptionSel = JSON.stringify(page.selectors.researchModeOption || '');
  const start = Date.now();
  let last = null;
  let lastClickAt = 0;

  while (Date.now() - start < timeoutMs) {
    run.throwIfStopRequested();
    const allowClick = lastClickAt === 0 || (Date.now() - lastClickAt) >= 1500;
    const snap = await evaluate(`(() => {
        const intent = ${JSON.stringify(normalizedIntent)};
        const allowClick = ${allowClick ? 'true' : 'false'};
        const hasClickedMenuButton = ${lastClickAt > 0 ? 'true' : 'false'};
        ${HOST_DOM_COLLECTION_HELPERS_JS}
        const editable = (n) => {
          if (!n) return false;
          if (!visible(n)) return false;
          if (n.matches('textarea')) return !n.disabled && !n.readOnly;
          if (n.matches('input')) return !n.disabled && !n.readOnly && !/password|search|email|url|number|tel/i.test(String(n.type || 'text'));
          return !!n.isContentEditable || n.getAttribute('contenteditable') === 'true' || n.getAttribute('role') === 'textbox';
        };
        const scorePrompt = (n) => {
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
        const labelOf = (n) =>
          [
            n?.getAttribute?.('aria-label') || '',
            n?.getAttribute?.('title') || '',
            n?.getAttribute?.('data-testid') || '',
            n?.id || '',
            n?.textContent || ''
          ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
        const promptCandidates = Array.from(document.querySelectorAll(${promptSel}));
        const promptFallback = Array.from(document.querySelectorAll('main textarea, main [role="textbox"], main [contenteditable="true"], textarea, [role="textbox"], [contenteditable="true"]'));
        const promptPool = [];
        const seenPrompt = new Set();
        for (const n of [...promptCandidates, ...promptFallback]) {
          if (!n || seenPrompt.has(n)) continue;
          seenPrompt.add(n);
          promptPool.push(n);
        }
        let prompt = null;
        let bestPrompt = -Infinity;
        for (const n of promptPool) {
          if (!editable(n)) continue;
          const s = scorePrompt(n);
          if (s > bestPrompt) {
            bestPrompt = s;
            prompt = n;
          }
        }
        const composerRoot =
          prompt?.closest('form') ||
          prompt?.closest('[data-testid*="composer" i], [data-testid*="prompt" i], [data-testid*="chat-input" i], [aria-label*="message" i], [aria-label*="prompt" i]') ||
          prompt?.closest('main') ||
          document.body;
        if (intent === 'upload_files') {
          const localInputs = Array.from((composerRoot || document).querySelectorAll('input[type="file"]'));
          const globalInputs = Array.from(document.querySelectorAll('input[type="file"]'));
          const inputs = localInputs.length ? localInputs : globalInputs;
          if (inputs.length) {
            return {
              action: 'file_input_ready',
              reason: 'file_input_available',
              inputSource: localInputs.length ? 'composer' : 'global',
              inputCount: inputs.length,
              menuOpen: false
            };
          }
        }
        const menuRoots = uniq([
          ...queryAll(${menuSel}),
          ...Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-headlessui-state], [data-floating-ui-portal]'))
        ]).filter(visible);
        const scoreUpload = (label) => {
          if (!label) return -1;
          if (/add files/.test(label)) return 130;
          if (/add photos and files/.test(label)) return 120;
          if (/add photos/.test(label)) return 110;
          if (/attach|upload|paperclip/.test(label)) return 70;
          return -1;
        };
        const scoreResearch = (label, generic = false) => {
          if (!label) return -1;
          if (/share|copy|download|export|pdf|markdown/.test(label)) return -1;
          if (/deep research/.test(label)) return 130;
          if (generic && /research|tools/.test(label)) return 70;
          return -1;
        };
        const intentScore = (label, generic = false) =>
          intent === 'upload_files' ? scoreUpload(label) : scoreResearch(label, generic);
        const itemPool = uniq([
          ...queryAll(${itemSel}),
          ...queryAll(${legacyResearchOptionSel}),
          ...menuRoots.flatMap((root) => Array.from(root.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], [role="tab"]')))
        ]);
        const rankedItem = itemPool
          .map((n) => ({ node: n, label: labelOf(n), score: intentScore(labelOf(n), false) }))
          .filter((item) => visible(item.node) && item.score >= 0)
          .sort((a, b) => b.score - a.score)[0] || null;
        if (!allowClick) {
          return {
            action: 'cooldown',
            reason: 'waiting_after_click',
            label: rankedItem?.label || null,
            menuOpen: menuRoots.length > 0
          };
        }
        if (rankedItem && intent === 'upload_files' && menuRoots.length > 0) {
          return {
            action: 'upload_menu_item_ready',
            reason: 'upload_menu_item_visible',
            label: rankedItem.label || null,
            menuOpen: true
          };
        }
        if (rankedItem && (menuRoots.length > 0 || intent === 'deep_research')) {
          const r = rankedItem.node.getBoundingClientRect();
          return {
            action: 'pointer_item',
            reason: intent === 'upload_files' ? 'clicked_upload_menu_item' : 'clicked_deep_research_option',
            label: rankedItem.label || null,
            menuOpen: menuRoots.length > 0,
            rect: { x: r.x, y: r.y, w: r.width, h: r.height }
          };
        }

        if (intent === 'deep_research' && menuRoots.length > 0 && hasClickedMenuButton) {
          const visibleMenuItems = itemPool.filter((n) => visible(n) && menuRoots.some((root) => root === n || root.contains(n)));
          if (visibleMenuItems.length > 0) {
            return {
              action: 'none',
              reason: 'research_option_absent_in_menu',
              menuOpen: true,
              itemCount: visibleMenuItems.length
            };
          }
        }

        const composerButtons = Array.from((composerRoot || document).querySelectorAll('button, [role="button"], [role="tab"]'));
        const globalButtons = Array.from(document.querySelectorAll('button, [role="button"], [role="tab"]'));
        const menuButtonPool = uniq([
          ...queryAll(${buttonSel}),
          ...composerButtons,
          ...globalButtons
        ]);
        const explicitMenuButtons = new Set(queryAll(${buttonSel}));
        const rankedMenuButton = menuButtonPool
          .map((n) => {
            const label = labelOf(n);
            let score = -1;
            if (visible(n) && n.matches('button, [role="button"], [role="tab"]')) {
              if (explicitMenuButtons.has(n)) score = 140;
              else if (String(n.getAttribute('data-composer-navigation-target') || '').trim().toLowerCase() === 'add-context') score = 140;
              else if (n.id === 'composer-plus-btn') score = 135;
              else if (String(n.getAttribute('data-testid') || '').trim().toLowerCase() === 'composer-plus-btn') score = 135;
              else if (/add files and more|files and more/.test(label)) score = 130;
              else if (intent !== 'upload_files' && /add files|add photos/.test(label) && !/deep research|create image/.test(label)) score = 110;
            }
            return { node: n, label, score };
          })
          .filter((item) => item.score >= 0)
          .sort((a, b) => b.score - a.score)[0] || null;
        if (rankedMenuButton) {
          const r = rankedMenuButton.node.getBoundingClientRect();
          return {
            action: 'pointer_button',
            reason: 'clicked_composer_menu_button',
            label: rankedMenuButton.label || null,
            menuOpen: menuRoots.length > 0,
            rect: { x: r.x, y: r.y, w: r.width, h: r.height }
          };
        }

        if (intent === 'upload_files') {
          const legacyAttach = uniq([...composerButtons, ...globalButtons])
            .map((n) => ({ node: n, label: labelOf(n), score: scoreUpload(labelOf(n)) }))
            .filter((item) => visible(item.node) && item.score >= 0)
            .sort((a, b) => b.score - a.score)[0] || null;
          if (legacyAttach) {
            return {
              action: 'none',
              reason: 'upload_file_input_not_available',
              label: legacyAttach.label || null,
              menuOpen: false
            };
          }
          return { action: 'none', reason: 'upload_controls_not_found', menuOpen: false };
        }

        const legacyResearch = uniq([
          ...queryAll(${legacyResearchButtonSel}),
          ...globalButtons
        ])
          .map((n) => ({ node: n, label: labelOf(n), score: scoreResearch(labelOf(n), true) }))
          .filter((item) => visible(item.node) && item.score >= 0)
          .sort((a, b) => b.score - a.score)[0] || null;
        if (legacyResearch) {
          const r = legacyResearch.node.getBoundingClientRect();
          return {
            action: 'pointer_legacy_button',
            reason: 'clicked_research_trigger',
            label: legacyResearch.label || null,
            menuOpen: false,
            rect: { x: r.x, y: r.y, w: r.width, h: r.height }
          };
        }

        return { action: 'none', reason: 'research_controls_not_found', menuOpen: false };
      })()`);
    last = snap;
    if (snap?.reason === 'research_option_absent_in_menu') return snap;
    if (snap?.action === 'click_item') return snap;
    if (snap?.action === 'file_input_ready' || snap?.action === 'upload_menu_item_ready') return snap;
    if (snap?.reason === 'upload_file_input_not_available') return snap;
    if (snap?.action === 'pointer_item' && snap?.rect?.w > 0 && snap?.rect?.h > 0) {
      const cx = Math.round(snap.rect.x + Math.max(6, Math.min(snap.rect.w - 6, snap.rect.w / 2)));
      const cy = Math.round(snap.rect.y + Math.max(6, Math.min(snap.rect.h - 6, snap.rect.h / 2)));
      await page.clickAt(cx, cy, null, { throwIfStopRequested: () => run.throwIfStopRequested() });
      return { ...snap, action: 'click_item' };
    }
    if ((snap?.action === 'pointer_button' || snap?.action === 'pointer_legacy_button') && snap?.rect?.w > 0 && snap?.rect?.h > 0) {
      const cx = Math.round(snap.rect.x + Math.max(6, Math.min(snap.rect.w - 6, snap.rect.w / 2)));
      const cy = Math.round(snap.rect.y + Math.max(6, Math.min(snap.rect.h - 6, snap.rect.h / 2)));
      await page.clickAt(cx, cy, null, { throwIfStopRequested: () => run.throwIfStopRequested() });
      lastClickAt = Date.now();
      await sleep(450);
      continue;
    }
    if (snap?.action === 'click_button' || snap?.action === 'click_legacy_button') {
      lastClickAt = Date.now();
      await sleep(450);
      continue;
    }
    if (snap?.action === 'cooldown') {
      await sleep(250);
      continue;
    }
    await sleep(250);
  }

  return last;
}

async function typeHuman(page, run, text) {
  const str = String(text);
  // For large prompts (>500 chars), bulk-insert lines to avoid spending
  // minutes typing character-by-character. Split on newlines and use
  // Shift+Enter between lines to prevent triggering send.
  if (str.length > 500) {
    const lines = str.split('\n');
    for (let i = 0; i < lines.length; i++) {
      run.throwIfStopRequested();
      if (lines[i].length > 0) {
        await page.insertText(lines[i]);
      }
      if (i < lines.length - 1) {
        // Shift+Return is meant to add a line, but a page can send on it.
        await recordSendGesture(run);
        run.throwIfStopRequested();
        await page.sendKey('Return', { modifiers: ['shift'] });
      }
      // Brief pause every 50 lines to let the UI catch up
      if (i > 0 && i % 50 === 0) await sleep(jitter(30, 80));
    }
    return;
  }
  for (const ch of str) {
    run.throwIfStopRequested();
    if (ch === '\n') {
      await recordSendGesture(run);
      run.throwIfStopRequested();
      await page.sendKey('Return', { modifiers: ['shift'] });
    } else {
      await page.insertText(ch);
    }
    await sleep(jitter(12, 45));
  }
}

async function focusPromptImpl(
  page,
  run,
  { phase = null, clickPrompt = true, expectedPrompt = null, replacePrompt = null } = {}
) {
  if (phase) await run.progress({ phase });
  const sel = JSON.stringify(page.selectors.promptTextarea);
  const focusScript = `(() => {
      const visible = (n) => {
        const r = n.getBoundingClientRect();
        const style = window.getComputedStyle(n);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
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
        s += Math.max(0, r.y / 8); // lower on page is more likely the composer
        return s;
      };
      const base = Array.from(document.querySelectorAll(${sel}));
      const fallback = Array.from(document.querySelectorAll('main textarea, main [role=\"textbox\"], main [contenteditable=\"true\"], textarea, [role=\"textbox\"], [contenteditable=\"true\"]'));
      const candidates = [];
      const seen = new Set();
      for (const n of [...base, ...fallback]) {
        if (!n || seen.has(n)) continue;
        seen.add(n);
        candidates.push(n);
      }
      let el = null;
      let best = -Infinity;
      for (const n of candidates) {
        if (!editable(n)) continue;
        const s = score(n);
        if (s > best) {
          best = s;
          el = n;
        }
      }
      if (!el) return { ok:false, error:'missing_prompt_textarea' };
      el.focus();
      if (document.activeElement !== el && !el.contains(document.activeElement)) {
        return { ok:false, error:'prompt_focus_failed' };
      }
      let replaced = false;
      const replacement = ${JSON.stringify(replacePrompt)};
      if (replacement !== null && el.isContentEditable) {
        let fiber = null;
        for (let node = el; node && !fiber; node = node.parentElement) {
          const key = Object.keys(node).find((key) => key.startsWith('__reactFiber$'));
          if (key) fiber = node[key];
        }
        for (; fiber; fiber = fiber.return) {
          const composer = fiber.memoizedProps?.composerController;
          if (composer?.view?.dom !== el || typeof composer.updateLiteralText !== 'function') continue;
          // Use the editor's literal-text transaction instead of its Markdown typing rules.
          composer.updateLiteralText(replacement, 'replace');
          replaced = true;
          break;
        }
      }
      const expectedPrompt = ${JSON.stringify(expectedPrompt)};
      if (expectedPrompt !== null) {
        const usesValue = el.matches('textarea, input');
        const staged = usesValue
          ? String(el.value || '')
          : String(el.innerText || el.textContent || '');
        // Check values exactly; fold layout whitespace only in rendered rich text.
        const normalize = usesValue
          ? (text) => text.replace(/\\r\\n?/g, '\\n')
          : (text) => text.replace(/\\s+/gu, ' ').trim();
        const want = normalize(expectedPrompt);
        const got = normalize(staged);
        if (got !== want) {
          let at = 0;
          while (at < want.length && want[at] === got[at]) at += 1;
          // The prompt line where the texts differ; a difference at the break
          // between two lines belongs to the later line. Folded rich text has no
          // breaks left, so its offset is mapped back through the prompt's lines.
          let line = 1;
          if (usesValue) {
            line = want.slice(0, at + 1).split('\\n').length;
          } else {
            let start = 0;
            const lines = expectedPrompt.split('\\n');
            for (let i = 0; i < lines.length; i += 1) {
              const part = normalize(lines[i]);
              if (!part) continue;
              line = i + 1;
              if (at < start + part.length) break;
              start += part.length + 1;
            }
          }
          return {
            ok:false,
            error:'prompt_staging_failed',
            expectedChars:expectedPrompt.length,
            stagedChars:staged.length,
            // Quote only the caller's prompt: the composer may hold a draft from elsewhere.
            firstDifference: { at, line, expected: want.slice(at, at + 60) }
          };
        }
      }
      const r = el.getBoundingClientRect();
      const x = Math.max(0, r.x);
      const y = Math.max(0, r.y);
      const right = Math.min(window.innerWidth, r.x + r.width);
      const bottom = Math.min(window.innerHeight, r.y + r.height);
      return { ok:true, replaced, rect: { x, y, w: Math.max(0, right - x), h: Math.max(0, bottom - y) } };
    })()`;
  let ok = await page.eval(focusScript);
  if (!ok?.ok) {
    const err = new Error(ok?.error || 'type_failed');
    err.data = ok;
    throw err;
  }

  if (clickPrompt && ok?.rect?.w > 0 && ok?.rect?.h > 0) {
    const cx = Math.floor(ok.rect.x + ok.rect.w / 2);
    const cy = Math.floor(ok.rect.y + ok.rect.h / 2);
    await page.clickAt(cx, cy, null, { throwIfStopRequested: () => run.throwIfStopRequested() });
    // Re-resolve after pointer input so typing reaches the current editor.
    ok = await page.eval(focusScript);
    if (!ok?.ok) {
      const err = new Error(ok?.error || 'type_failed');
      err.data = ok;
      throw err;
    }
  }

  return ok;
}

export async function focusPrompt(page, run, options = {}) {
  return await page.runCompatibilityCapability(
    'composer',
    async () => await focusPromptImpl(page, run, options),
    { anchorId: 'prompt-textarea', postcondition: (result) => result?.ok === true, authoritativeTerminal: true }
  );
}

export async function typePrompt(page, run, prompt, { clickPrompt = true } = {}) {
  await focusPrompt(page, run, { phase: 'typing_prompt', clickPrompt });
  const replacement = await focusPrompt(page, run, { clickPrompt: false, replacePrompt: prompt });
  if (!replacement.replaced) {
    const isMac = process.platform === 'darwin';
    await sleep(jitter(25, 80));
    await page.sendKey('A', { modifiers: [isMac ? 'meta' : 'control'] });
    await sleep(jitter(15, 50));
    await page.sendKey('Backspace');
    await sleep(jitter(25, 80));
    await typeHuman(page, run, prompt);
  }
  await focusPrompt(page, run, { clickPrompt: false, expectedPrompt: prompt });
}

// ChatGPT has received a prompt with one line missing while its composer
// showed the line (probe 2026-09-23), so delivery is judged from the user
// turn ChatGPT recorded. Each prompt line is checked on its own, so text the
// page adds inside the turn, such as a code block's copy label, is ignored.
export async function readPromptDelivery(page, prompt) {
  let timeoutId = null;
  const recorded = await Promise.race([
    page.eval(`(async () => {
        const expandUserMessages = ${expandChatGptUserMessages.toString()};
        const turns = document.querySelectorAll('[data-message-author-role="user"], [data-chatgpt-search-unit-key$=":user"]');
        const last = turns[turns.length - 1];
        if (!last || !(await expandUserMessages([last])).ok) return null;
        return String(last.textContent || '');
      })()`).catch(() => null),
    new Promise((resolve) => {
      timeoutId = setTimeout(() => resolve(null), PROMPT_DELIVERY_READ_TIMEOUT_MS);
    })
  ]).finally(() => clearTimeout(timeoutId));
  if (typeof recorded !== 'string') return { checked: false };
  const core = letterCore(recorded);
  const missing = String(prompt || '')
    .split('\n')
    .map((text, index) => ({ text, lineNumber: index + 1 }))
    .filter(({ text }) => letterCore(text) && !core.includes(letterCore(text)));
  return {
    checked: true,
    complete: missing.length === 0,
    missingLineCount: missing.length,
    firstMissingLine: missing.length ? clipText(missing[0].text, 160) : null,
    firstMissingLineNumber: missing[0]?.lineNumber ?? null,
    lastMissingLineNumber: missing.at(-1)?.lineNumber ?? null,
    // The full bounded list, so a lost-line pattern is answerable from the
    // run record alone instead of only the page that was live at the time.
    missingLines: missing.slice(0, 10).map(({ text }) => clipText(text, 160))
  };
}

export async function typePromptAfterInlineResearchSelection(page, run, prompt) {
  await run.progress({ phase: 'typing_prompt' });
  const promptSel = JSON.stringify(page.selectors.promptTextarea || '');
  const prepared = await page.eval(`(() => {
      ${HOST_DOM_COLLECTION_HELPERS_JS}
      const promptCandidates = uniq([
        ...queryAll(${promptSel}),
        ...Array.from(document.querySelectorAll('main textarea, main [role="textbox"], main [contenteditable="true"], textarea, [role="textbox"], [contenteditable="true"]'))
      ]).filter(visible);
      const prompt = promptCandidates.find((node) => {
        if (node.matches?.('textarea, input')) return !node.disabled && !node.readOnly;
        return !!node.isContentEditable || node.getAttribute?.('contenteditable') === 'true' || node.getAttribute?.('role') === 'textbox';
      }) || null;
      const pill = prompt?.querySelector?.(
        ${JSON.stringify(DEEP_RESEARCH_INLINE_SELECTION_SELECTOR)}
      ) || null;
      if (!prompt || !pill || !prompt.contains(pill)) {
        return { ok: false, error: 'research_inline_selection_missing' };
      }
      prompt.focus();
      const selection = window.getSelection();
      if (!selection) return { ok: false, error: 'research_inline_selection_unpositioned' };
      const range = document.createRange();
      range.setStartAfter(pill);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
      return { ok: true, inlinePromptSelection: true };
    })()`);
  if (!prepared?.ok) {
    const error = new Error(prepared?.error || 'research_inline_selection_missing');
    error.data = prepared || null;
    throw error;
  }
  await page.insertText(' ');
  await typeHuman(page, run, prompt);
}

// `observed` keeps what the page showed at the last read and the notices
// seen during the wait, so a send that is never acknowledged names what the
// page showed.
//
// ChatGPT holds a Pro send behind its "Pro consumes usage faster" dialog
// until the dialog is answered, in a browser profile that has not stored an
// acknowledgement for the account: "Got it" stores it and sends only if the
// composer and the selected model are unchanged since the dialog opened, and
// otherwise cancels; "Adjust effort" opens the model picker and sends
// nothing; closing the dialog any other way cancels the send
// (ProUsageWarningDialog and its submit guard in ChatGPT's script chunks
// 752642.257b846db3 and 109308.5d46339d39, read 2026-12-14). The wait presses
// "Got it" at most once per send, which keeps the selected level, because a
// second press would confirm whatever changed under the dialog; it then
// waits at least 5 s more for the send. Both labels are matched in English
// only; in another UI language nothing is pressed and the send fails as
// before.
async function waitForSendSignal(
  page,
  run,
  { timeoutMs = 1800, pollMs = 120, initialPromptLen = 0, preSendStopToken = null, observed } = {}
) {
  const stopSel = JSON.stringify(page.selectors.stopButton);
  const sendSel = JSON.stringify(page.selectors.sendButton);
  const promptSel = JSON.stringify(page.selectors.promptTextarea);
  const freshStopCountExpr = freshStopCountScript(preSendStopToken);
  let deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    run.throwIfStopRequested();
    const mayConfirm = observed.proUsageWarning?.pressed !== true;
    const snap = await page.eval(`(() => {
        const visible = (n) => {
          if (!n) return false;
          const r = n.getBoundingClientRect();
          const style = window.getComputedStyle(n);
          return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        const stopNodes = Array.from(document.querySelectorAll(${stopSel})).filter(visible);
        const freshStopCount = ${freshStopCountExpr};
        const send = Array.from(document.querySelectorAll(${sendSel})).find(visible);
        const sendDisabled = !!send && !!send.disabled;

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
        const promptCandidates = Array.from(document.querySelectorAll(${promptSel}));
        const fallback = Array.from(document.querySelectorAll('main textarea, main [role=\"textbox\"], main [contenteditable=\"true\"], textarea, [role=\"textbox\"], [contenteditable=\"true\"]'));
        const uniq = [];
        const seen = new Set();
        for (const n of [...promptCandidates, ...fallback]) {
          if (!n || seen.has(n)) continue;
          seen.add(n);
          uniq.push(n);
        }
        let prompt = null;
        let best = -Infinity;
        for (const n of uniq) {
          if (!editable(n)) continue;
          const s = score(n);
          if (s > best) {
            best = s;
            prompt = n;
          }
        }
        let promptLen = -1;
        if (prompt?.matches('textarea, input')) {
          promptLen = String(prompt.value || '').trim().length;
        } else if (prompt && (prompt.isContentEditable || prompt.getAttribute('contenteditable') === 'true' || prompt.getAttribute('role') === 'textbox')) {
          promptLen = String(prompt.innerText || prompt.textContent || '').trim().length;
        }
        // Alerts, dialogs and toasts the page shows; a toast can be gone by the
        // time the run fails, so every read collects them. Screen-reader-only
        // text is a pixel wide and is skipped, a node inside one already kept
        // is part of its text, and a node holding a text field would quote
        // what was typed there.
        const notices = [];
        const kept = [];
        for (const n of document.querySelectorAll('[role="alert"], [role="alertdialog"], [role="dialog"], [role="status"], [data-sonner-toast], [data-testid*="toast" i]')) {
          const r = n.getBoundingClientRect();
          if (r.width < 8 || r.height < 8 || !visible(n) || kept.some((k) => k.contains(n))) continue;
          if (n.querySelectorAll('textarea, input, [contenteditable="true"], [role="textbox"]').length > 0) continue;
          const text = String(n.innerText || n.textContent || '').replace(/\\s+/g, ' ').trim();
          if (!text) continue;
          kept.push(n);
          notices.push(text.slice(0, 160));
          if (notices.length >= 5) break;
        }
        let proUsageWarning = null;
        for (const n of document.querySelectorAll('[role="dialog"], [role="alertdialog"]')) {
          if (!visible(n) || !/pro consumes usage faster/i.test(String(n.innerText || n.textContent || ''))) continue;
          const gotIt = Array.from(n.querySelectorAll('button, [role="button"]')).find((b) =>
            visible(b) && /^got it$/i.test(String(b.innerText || b.textContent || '').trim()));
          if (gotIt && ${mayConfirm}) gotIt.click();
          proUsageWarning = { pressed: !!gotIt && ${mayConfirm} };
          break;
        }
        return {
          freshStopCount,
          sendDisabled,
          promptLen,
          path: location.pathname,
          send: send ? { label: send.getAttribute('aria-label') || null, disabled: sendDisabled } : null,
          stopCount: stopNodes.length,
          notices,
          proUsageWarning
        };
      })()`);

    if (snap?.proUsageWarning) {
      if (snap.proUsageWarning.pressed) deadline = Date.now() + Math.max(timeoutMs, 5000);
      observed.proUsageWarning = { pressed: !!(observed.proUsageWarning?.pressed || snap.proUsageWarning.pressed) };
    }
    if (snap && typeof snap === 'object') {
      observed.page = { path: snap.path ?? null, promptLen: snap.promptLen ?? null, send: snap.send ?? null, stopCount: snap.stopCount ?? null };
      // The latest five: a toast after a later route outranks earlier status text.
      for (const text of Array.isArray(snap.notices) ? snap.notices : []) {
        if (observed.notices.includes(text)) continue;
        observed.notices.push(text);
        if (observed.notices.length > 5) observed.notices.shift();
      }
    }
    const promptChanged = Number.isFinite(initialPromptLen) && initialPromptLen > 0 && snap?.promptLen >= 0 && snap.promptLen < initialPromptLen;
    const stopAppeared = Number(snap?.freshStopCount) > 0;
    const disabledWithoutPromptRead = !!snap?.sendDisabled && !(snap?.promptLen >= 0);
    if (stopAppeared || promptChanged || disabledWithoutPromptRead) {
      recordSendAcknowledged(run);
      return true;
    }
    await sleep(pollMs);
  }
  return false;
}

async function clickSendImpl(page, run, { submitReadyTimeoutMs = 180_000, assertChatBeforeSend } = {}) {
  await run.progress({ phase: 'sending_prompt' });
  const sendSel = JSON.stringify(page.selectors.sendButton);
  const stopSel = JSON.stringify(page.selectors.stopButton);
  let lastSendDebug = null;
  const observed = { page: null, notices: [], proUsageWarning: null };
  const preSendStopToken = crypto.randomUUID();
  const chooseActionJs = `(() => {
      const host = location.hostname || '';
      const visible = (n) => {
        const r = n.getBoundingClientRect();
        const style = window.getComputedStyle(n);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const disabled = (n) => !!n.disabled || String(n.getAttribute('aria-disabled') || '').toLowerCase() === 'true';
      const editable = (n) => {
        if (!n) return false;
        if (!visible(n)) return false;
        if (n.matches('textarea')) return !n.disabled && !n.readOnly;
        if (n.matches('input')) return !n.disabled && !n.readOnly && !/password|search|email|url|number|tel/i.test(String(n.type || 'text'));
        return !!n.isContentEditable || n.getAttribute('contenteditable') === 'true' || n.getAttribute('role') === 'textbox';
      };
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
      const describeControl = (n) => {
        if (!n) return null;
        return {
          label: labelOf(n) || null,
          testId: n.getAttribute('data-testid') || null,
          ariaLabel: n.getAttribute('aria-label') || null,
          type: n.getAttribute('type') || null
        };
      };
      const looksVoiceLike = (n) => {
        const label = labelOf(n);
        return (
          /voice|microphone|mic|audio|dictat|transcrib|record|speak|listen|read aloud/.test(label) ||
          n.matches('[data-testid*=\"voice\" i], [data-testid*=\"mic\" i], [data-testid*=\"audio\" i], [aria-label*=\"voice\" i], [aria-label*=\"microphone\" i], [aria-label*=\"audio\" i]')
        );
      };
      const looksPositiveSend = (n) => {
        const label = labelOf(n);
        return n.matches(${sendSel}) || /send|submit|run|go|ask|reply/.test(label);
      };
      const promptScore = (n) => {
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
      const pickPrompt = () => {
        const base = Array.from(document.querySelectorAll(${JSON.stringify(page.selectors.promptTextarea)}));
        const fallback = Array.from(document.querySelectorAll('main textarea, main [role=\"textbox\"], main [contenteditable=\"true\"], textarea, [role=\"textbox\"], [contenteditable=\"true\"]'));
        const candidates = [];
        const seen = new Set();
        for (const n of [...base, ...fallback]) {
          if (!n || seen.has(n)) continue;
          seen.add(n);
          candidates.push(n);
        }
        let best = null;
        let bestScore = -Infinity;
        for (const n of candidates) {
          if (!editable(n)) continue;
          const s = promptScore(n);
          if (s > bestScore) {
            bestScore = s;
            best = n;
          }
        }
        return best;
      };
      const stopNodes = Array.from(document.querySelectorAll(${stopSel})).filter(visible);
      const stopCount = stopNodes.length;
      ${recordPreSendStopControlsScript(preSendStopToken)}
      const prompt = pickPrompt();
      ${CHATGPT_MODE_PICKER_PRIMITIVES_JS}
      ${chatgptComposerSurface.toString()}
      if (host === 'chatgpt.com') {
        const chatSurface = chatgptComposerSurface({ document, prompt, visible, isSelected: modePickerPrimitives.modeOptionLooksSelected });
        if (!chatSurface.active) return { ok: false, error: 'chat_surface_activation_failed', host, chatSurface };
      }
      const promptLen = prompt
        ? prompt.matches('textarea, input')
          ? String(prompt.value || '').trim().length
          : String(prompt.innerText || prompt.textContent || '').trim().length
        : 0;
      const composerRoot =
        prompt?.closest('form') ||
        prompt?.closest('[data-testid*=\"composer\" i], [data-testid*=\"prompt\" i], [data-testid*=\"chat-input\" i], [aria-label*=\"message\" i], [aria-label*=\"prompt\" i]') ||
        prompt?.closest('main') ||
        null;
      const promptRect = prompt ? prompt.getBoundingClientRect() : null;
      if (!prompt || promptLen <= 0) return { ok:false, error:'missing_staged_prompt', host };
      const form = prompt?.closest('form') || null;
      // With the prompt staged, ChatGPT keeps the form's submit control disabled
      // until every attached file has uploaded, and any other control sends
      // nothing (seen 2026-12-09 with nine attachments).
      const formSubmits = form
        ? Array.from(form.querySelectorAll('button, [role=\"button\"]')).filter((n) =>
            visible(n) && !looksVoiceLike(n) && n.form === form && n.type === 'submit')
        : [];
      if (formSubmits.length > 0 && formSubmits.every(disabled)) {
        return { ok:false, error:'composer_submit_disabled', host, promptLen, submitter: describeControl(formSubmits[0]) };
      }
      const submitter = form
        ? Array.from(form.querySelectorAll(${sendSel})).find((n) =>
            visible(n) && !disabled(n) && !looksVoiceLike(n) && n.form === form && (
              (n.localName === 'button' && n.type === 'submit') ||
              (n.localName === 'input' && (n.type === 'submit' || n.type === 'image'))
            ))
        : null;
      const score = (n) => {
        const r = n.getBoundingClientRect();
        const label = labelOf(n);
        let s = 0;
        if (looksVoiceLike(n)) s -= 400;
        if (n.matches(${sendSel})) s += 120;
        if (/send|submit|run|go|ask|reply/.test(label)) s += 90;
        if (/stop|cancel|retry|signin|sign in|log in|google/.test(label)) s -= 140;
        if (n.getAttribute('type') === 'submit') s += 35;
        if (composerRoot && composerRoot.contains(n)) s += 160;
        if (r.width >= 16 && r.height >= 16) s += 10;
        s += Math.max(0, r.y / 10);
        s += Math.max(0, r.x / 20);
        if (promptRect) {
          const cx = r.x + r.width / 2;
          const cy = r.y + r.height / 2;
          const dx = Math.abs(cx - (promptRect.x + promptRect.width));
          const dy = Math.abs(cy - (promptRect.y + promptRect.height / 2));
          s += Math.max(0, 140 - dx / 6 - dy / 4);
        }
        return s;
      };
      const pool = [];
      const seen = new Set();
      const localPool = composerRoot ? [...composerRoot.querySelectorAll(${sendSel}), ...composerRoot.querySelectorAll('button, [role=\"button\"]')] : [];
      for (const n of [...localPool, ...document.querySelectorAll(${sendSel}), ...document.querySelectorAll('button, [role=\"button\"]')]) {
        if (!n || seen.has(n)) continue;
        seen.add(n);
        pool.push(n);
      }
      let btn = null;
      let best = -Infinity;
      for (const n of pool) {
        if (!visible(n) || disabled(n)) continue;
        if (looksVoiceLike(n)) continue;
        if (!looksPositiveSend(n)) continue;
        const s = score(n);
        if (s > best) {
          best = s;
          btn = n;
        }
      }
      if (!btn && stopCount > 0 && !submitter) return { ok:false, error:'already_generating', host, promptLen, stopCount };
      if (!btn) return { ok:true, fallbackEnter:true, requestSubmit: !!submitter, host, promptLen, stopCount, preExistingStopVisible: stopCount > 0 };
      const r = btn.getBoundingClientRect();
      return {
        ok:true,
        rect: { x: r.x, y: r.y, w: r.width, h: r.height },
        requestSubmit: !!submitter,
        host,
        promptLen,
        stopCount,
        preExistingStopVisible: stopCount > 0,
        button: describeControl(btn),
        submitter: describeControl(submitter),
        composerHasForm: !!form,
        candidateCount: pool.length
      };
    })()`;
  const submitReadyDeadline = Date.now() + submitReadyTimeoutMs;
  let res = await page.eval(chooseActionJs);
  while (res?.error === 'composer_submit_disabled' && Date.now() < submitReadyDeadline) {
    await sleep(500);
    run.throwIfStopRequested();
    res = await page.eval(chooseActionJs);
  }
  if (!res?.ok) {
    const err = new Error(res?.error || 'send_failed');
    err.data = res;
    throw err;
  }
  if (Number.isFinite(res?.promptLen) && res.promptLen <= 0) {
    const err = new Error('missing_staged_prompt');
    err.data = res;
    throw err;
  }
  lastSendDebug = {
    stage: 'choose_action',
    host: String(res?.host || '') || null,
    promptLen: Number.isFinite(res?.promptLen) ? res.promptLen : null,
    fallbackEnter: !!res?.fallbackEnter,
    requestSubmit: !!res?.requestSubmit,
    candidateCount: Number.isFinite(res?.candidateCount) ? res.candidateCount : null,
    composerHasForm: !!res?.composerHasForm,
    preExistingStopVisible: !!res?.preExistingStopVisible,
    initialStopCount: Number.isFinite(res?.stopCount) ? res.stopCount : 0,
    preSendStopToken,
    button: res?.button || null,
    submitter: res?.submitter || null
  };
  await run.progress({ sendDebug: lastSendDebug });

  let sent = false;
  if (res?.requestSubmit) {
    run.throwIfStopRequested();
    // The script below may submit the form, so from here the prompt may
    // have reached ChatGPT. A stop that came during the write is honored
    // before it.
    await recordSendGesture(run);
    run.throwIfStopRequested();
    const submitted = await page.eval(`(() => {
        const visible = (n) => {
          if (!n) return false;
          const r = n.getBoundingClientRect();
          const style = window.getComputedStyle(n);
          return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        const disabled = (n) => !!n.disabled || String(n.getAttribute('aria-disabled') || '').toLowerCase() === 'true';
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
        const promptCandidates = Array.from(document.querySelectorAll(${JSON.stringify(page.selectors.promptTextarea)}));
        const fallback = Array.from(document.querySelectorAll('main textarea, main [role=\"textbox\"], main [contenteditable=\"true\"], textarea, [role=\"textbox\"], [contenteditable=\"true\"]'));
        const uniq = [];
        const seen = new Set();
        for (const n of [...promptCandidates, ...fallback]) {
          if (!n || seen.has(n)) continue;
          seen.add(n);
          uniq.push(n);
        }
        let prompt = null;
        let best = -Infinity;
        for (const n of uniq) {
          if (!editable(n)) continue;
          const s = score(n);
          if (s > best) {
            best = s;
            prompt = n;
          }
        }
        ${CHATGPT_MODE_PICKER_PRIMITIVES_JS}
        ${chatgptComposerSurface.toString()}
        if (${page.vendorId === 'chatgpt'} || location.hostname === 'chatgpt.com') {
          const chatSurface = chatgptComposerSurface({ document, prompt, visible, isSelected: modePickerPrimitives.modeOptionLooksSelected });
          if (!chatSurface.active) return { error: 'chat_surface_activation_failed', chatSurface };
        }
        const form = prompt?.closest?.('form') || null;
        if (!form || typeof form.requestSubmit !== 'function') return false;
        const submitBtn = Array.from(form.querySelectorAll(${sendSel})).find((n) =>
          visible(n) && !disabled(n) && n.form === form && (
            (n.localName === 'button' && n.type === 'submit') ||
            (n.localName === 'input' && (n.type === 'submit' || n.type === 'image'))
          ));
        if (!submitBtn) return false;
        form.requestSubmit(submitBtn);
        return true;
      })()`);
    if (submitted?.error === 'chat_surface_activation_failed') throw chatSurfaceActivationError(submitted.chatSurface);
    lastSendDebug = {
      ...lastSendDebug,
      stage: 'request_submit',
      submitted: !!submitted
    };
    await run.progress({ sendDebug: lastSendDebug });
    sent = await waitForSendSignal(page, run, {
      timeoutMs: 1800,
      pollMs: 120,
      initialPromptLen: res?.promptLen || 0,
      preSendStopToken,
      observed
    });
    lastSendDebug = {
      ...lastSendDebug,
      stage: 'request_submit_result',
      acknowledged: !!sent
    };
    await run.progress({ sendDebug: lastSendDebug });
  }

  if (res?.rect?.w > 0 && res?.rect?.h > 0) {
    run.throwIfStopRequested();
    const cx = Math.round(res.rect.x + res.rect.w / 2);
    const cy = Math.round(res.rect.y + res.rect.h / 2);
    if (!sent) {
      lastSendDebug = {
        ...lastSendDebug,
        stage: 'click_button',
        click: { x: cx, y: cy },
        button: res?.button || lastSendDebug?.button || null
      };
      await run.progress({ sendDebug: lastSendDebug });
      await page.clickAt(
        cx,
        cy,
        async () => {
          await assertChatBeforeSend();
          await recordSendGesture(run);
        },
        { throwIfStopRequested: () => run.throwIfStopRequested() }
      );
      sent = await waitForSendSignal(page, run, {
        timeoutMs: 2200,
        pollMs: 120,
        initialPromptLen: res?.promptLen || 0,
        preSendStopToken,
        observed
      });
      lastSendDebug = {
        ...lastSendDebug,
        stage: 'click_result',
        acknowledged: !!sent
      };
      await run.progress({ sendDebug: lastSendDebug });
    }
  }

  if (!sent && !res?.fallbackEnter) {
    run.throwIfStopRequested();
    await recordSendGesture(run);
    run.throwIfStopRequested();
    const submitAttempt = await page.eval(`(() => {
        const visible = (n) => {
          if (!n) return false;
          const r = n.getBoundingClientRect();
          const style = window.getComputedStyle(n);
          return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        const disabled = (n) => !!n.disabled || String(n.getAttribute('aria-disabled') || '').toLowerCase() === 'true';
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
        const promptCandidates = Array.from(document.querySelectorAll(${JSON.stringify(page.selectors.promptTextarea)}));
        const fallback = Array.from(document.querySelectorAll('main textarea, main [role=\"textbox\"], main [contenteditable=\"true\"], textarea, [role=\"textbox\"], [contenteditable=\"true\"]'));
        const uniq = [];
        const seen = new Set();
        for (const n of [...promptCandidates, ...fallback]) {
          if (!n || seen.has(n)) continue;
          seen.add(n);
          uniq.push(n);
        }
        let prompt = null;
        let best = -Infinity;
        for (const n of uniq) {
          if (!editable(n)) continue;
          const s = score(n);
          if (s > best) {
            best = s;
            prompt = n;
          }
        }
        prompt = prompt || document.activeElement;
        ${CHATGPT_MODE_PICKER_PRIMITIVES_JS}
        ${chatgptComposerSurface.toString()}
        if (${page.vendorId === 'chatgpt'} || location.hostname === 'chatgpt.com') {
          const chatSurface = chatgptComposerSurface({ document, prompt, visible, isSelected: modePickerPrimitives.modeOptionLooksSelected });
          if (!chatSurface.active) return { error: 'chat_surface_activation_failed', chatSurface };
        }
        const form = prompt?.closest?.('form') || null;
        if (form && typeof form.requestSubmit === 'function') {
          const submitBtn = Array.from(form.querySelectorAll(${sendSel})).find((n) =>
            visible(n) && !disabled(n) && n.form === form && (
              (n.localName === 'button' && n.type === 'submit') ||
              (n.localName === 'input' && (n.type === 'submit' || n.type === 'image'))
            ));
          if (submitBtn) {
            form.requestSubmit(submitBtn);
            return true;
          }
        }
        return false;
      })()`);
    if (submitAttempt?.error === 'chat_surface_activation_failed') throw chatSurfaceActivationError(submitAttempt.chatSurface);
    lastSendDebug = {
      ...lastSendDebug,
      stage: 'secondary_submit',
      submitted: !!submitAttempt
    };
    await run.progress({ sendDebug: lastSendDebug });
    sent = await waitForSendSignal(page, run, {
      timeoutMs: 1400,
      pollMs: 120,
      initialPromptLen: res?.promptLen || 0,
      preSendStopToken,
      observed
    });
    lastSendDebug = {
      ...lastSendDebug,
      stage: 'secondary_submit_result',
      acknowledged: !!sent
    };
    await run.progress({ sendDebug: lastSendDebug });
  }

  if (!sent) {
    const host = String(res?.host || '');
    const isMac = process.platform === 'darwin';
    const combos = [];
    if (host.includes('aistudio.google.com')) {
      combos.push(['Enter', ['alt']]);
      combos.push(['Enter', [isMac ? 'meta' : 'control']]);
      combos.push(['Enter', []]);
    } else if (host.includes('grok.com')) {
      combos.push(['Enter', [isMac ? 'meta' : 'control']]);
      combos.push(['Enter', []]);
    } else {
      combos.push(['Enter', []]);
      combos.push(['Enter', [isMac ? 'meta' : 'control']]);
      combos.push(['Enter', ['alt']]);
    }

    await page.eval(`(() => {
        const visible = (n) => {
          if (!n) return false;
          const r = n.getBoundingClientRect();
          const style = window.getComputedStyle(n);
          return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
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
        const promptCandidates = Array.from(document.querySelectorAll(${JSON.stringify(page.selectors.promptTextarea)}));
        const fallback = Array.from(document.querySelectorAll('main textarea, main [role=\"textbox\"], main [contenteditable=\"true\"], textarea, [role=\"textbox\"], [contenteditable=\"true\"]'));
        const uniq = [];
        const seen = new Set();
        for (const n of [...promptCandidates, ...fallback]) {
          if (!n || seen.has(n)) continue;
          seen.add(n);
          uniq.push(n);
        }
        let prompt = null;
        let best = -Infinity;
        for (const n of uniq) {
          if (!editable(n)) continue;
          const s = score(n);
          if (s > best) {
            best = s;
            prompt = n;
          }
        }
        prompt?.focus?.();
        return !!prompt;
      })()`);
    for (const [key, modifiers] of combos) {
      run.throwIfStopRequested();
      lastSendDebug = {
        ...lastSendDebug,
        stage: 'keypress',
        key,
        modifiers
      };
      await run.progress({ sendDebug: lastSendDebug });
      await sleep(jitter(25, 90));
      await assertChatBeforeSend();
      await recordSendGesture(run);
      run.throwIfStopRequested();
      await page.sendKey(key, { modifiers });
      sent = await waitForSendSignal(page, run, {
        timeoutMs: 1500,
        pollMs: 120,
        initialPromptLen: res?.promptLen || 0,
        preSendStopToken,
        observed
      });
      lastSendDebug = {
        ...lastSendDebug,
        stage: 'keypress_result',
        key,
        modifiers,
        acknowledged: !!sent
      };
      await run.progress({ sendDebug: lastSendDebug });
      if (sent) break;
    }
  }

  if (!sent) {
    const err = new Error('send_not_triggered');
    err.data = { host: res?.host || null, sendDebug: { ...lastSendDebug, page: observed.page, notices: observed.notices, proUsageWarning: observed.proUsageWarning } };
    throw err;
  }
  const sendDebug = { ...lastSendDebug, proUsageWarning: observed.proUsageWarning };
  const sendReceipt = {
    preSendStopToken,
    initialStopCount: sendDebug.initialStopCount
  };
  return { sendDebug, sendReceipt };
}

export async function clickSend(page, run, options = {}) {
  return await page.runCompatibilityCapability(
    'submit',
    async () => await clickSendImpl(page, run, options),
    { anchorId: 'send-button', postcondition: (result) => result?.sendDebug?.acknowledged === true, authoritativeTerminal: true }
  );
}

async function attachFilesImpl(page, run, files, diagnostics) {
  if (!files?.length) return;
  await run.progress({ phase: 'uploading_files' });
  const absFiles = files.map((p) => path.resolve(p));
  const expectedNames = absFiles.map((file) => path.basename(file));
  for (const f of absFiles) await fs.access(f);
  await run.progress({
    attachmentDebug: {
      stage: 'prepare',
      count: absFiles.length,
      files: expectedNames
    }
  });

  // Read files into base64 for Blob-based injection.
  const fileData = await Promise.all(absFiles.map(async (f, index) => {
    const buf = await fs.readFile(f);
    const name = path.basename(f);
    const ext = path.extname(f).toLowerCase();
    const mimeMap = { '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json', '.csv': 'text/csv', '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml' };
    const mime = mimeMap[ext] || 'application/octet-stream';
    diagnostics.inputs[index] = { name, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') };
    return { name, mime, data: buf.toString('base64') };
  }));

  diagnostics.stage = 'open_picker';
  const attachOpen = await openComposerAction(page, run, {
    intent: 'upload_files',
    timeoutMs: 10_000,
    evaluate: (script) => page.eval(script, { captureExceptions: true })
  });
  await run.progress({
    attachmentDebug: {
      stage: 'open_picker',
      source: attachOpen?.action || 'unknown',
      buttonLabel: clipText(attachOpen?.label || ''),
      reason: clipText(attachOpen?.reason || '', 120) || null
    }
  });
  await sleep(300);

  // Inject files as Blobs via DataTransfer — this creates real File objects that
  // React's synthetic event system accepts, unlike CDP setFileInputFiles which
  // creates filesystem-backed Files that ChatGPT's handlers reject.
  diagnostics.stage = 'inject_files';
  const injected = await page.eval(`(async () => {
      const fileData = ${JSON.stringify(fileData)};
      const dt = new DataTransfer();
      for (const { name, mime, data } of fileData) {
        const bytes = Uint8Array.from(atob(data), c => c.charCodeAt(0));
        dt.items.add(new File([bytes], name, { type: mime, lastModified: Date.now() }));
      }
      const visible = (n) => {
        if (!n) return false;
        const r = n.getBoundingClientRect();
        const style = window.getComputedStyle(n);
        return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
      };
      const editable = (n) => {
        if (!n) return false;
        if (!visible(n)) return false;
        if (n.matches('textarea')) return !n.disabled && !n.readOnly;
        if (n.matches('input')) return !n.disabled && !n.readOnly && !/password|search|email|url|number|tel/i.test(String(n.type || 'text'));
        return !!n.isContentEditable || n.getAttribute('contenteditable') === 'true' || n.getAttribute('role') === 'textbox';
      };
      const scorePrompt = (n) => {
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
      const promptCandidates = Array.from(document.querySelectorAll(${JSON.stringify(page.selectors.promptTextarea)}));
      const promptFallback = Array.from(document.querySelectorAll('main textarea, main [role=\"textbox\"], main [contenteditable=\"true\"], textarea, [role=\"textbox\"], [contenteditable=\"true\"]'));
      const promptPool = [];
      const seenPrompt = new Set();
      for (const n of [...promptCandidates, ...promptFallback]) {
        if (!n || seenPrompt.has(n)) continue;
        seenPrompt.add(n);
        promptPool.push(n);
      }
      let prompt = null;
      let bestPrompt = -Infinity;
      for (const n of promptPool) {
        if (!editable(n)) continue;
        const s = scorePrompt(n);
        if (s > bestPrompt) {
          bestPrompt = s;
          prompt = n;
        }
      }
      const composerRoot =
        prompt?.closest('form') ||
        prompt?.closest('[data-testid*=\"composer\" i], [data-testid*=\"prompt\" i], [data-testid*=\"chat-input\" i], [aria-label*=\"message\" i], [aria-label*=\"prompt\" i]') ||
        prompt?.closest('main') ||
        document.body;
      const localInputs = Array.from((composerRoot || document).querySelectorAll('input[type="file"]'));
      const inputs = localInputs.length ? localInputs : Array.from(document.querySelectorAll('input[type="file"]'));
      const input = inputs[inputs.length - 1];
      if (!input) return { ok: false, error: 'no_file_input' };
      // Use Object.defineProperty to set files (direct assignment blocked on some browsers)
      try {
        const nativeFilesSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'files')?.set;
        if (nativeFilesSetter) {
          nativeFilesSetter.call(input, dt.files);
        } else {
          input.files = dt.files;
        }
      } catch {
        input.files = dt.files;
      }
      input.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
      input.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      return {
        ok: true,
        count: dt.files.length,
        inputSource: localInputs.length ? 'composer' : 'global',
        localInputCount: localInputs.length,
        totalInputCount: inputs.length
      };
    })()`, { captureExceptions: true });
  await run.progress({
    attachmentDebug: {
      stage: 'inject_files',
      ok: !!injected?.ok,
      inputSource: injected?.inputSource || (injected?.ok ? 'unknown' : 'none'),
      localInputCount: Number.isFinite(injected?.localInputCount) ? injected.localInputCount : null,
      totalInputCount: Number.isFinite(injected?.totalInputCount) ? injected.totalInputCount : null,
      injectedCount: Number.isFinite(injected?.count) ? injected.count : null,
      fallbackToCdp: !injected?.ok
    }
  });

  // Fallback to CDP setFileInputFiles if Blob injection didn't find an input
  if (!injected?.ok) {
    const sawFileInput =
      attachOpen?.action === 'file_input_ready' ||
      Number(injected?.localInputCount || 0) > 0 ||
      Number(injected?.totalInputCount || 0) > 0;
    if (!sawFileInput) {
      const err = new Error('attachment_input_unavailable');
      err.data = {
        reason: clipText(injected?.error || attachOpen?.reason || 'no_file_input', 160),
        pickerAction: attachOpen?.action || null,
        pickerLabel: clipText(attachOpen?.label || '', 160) || null
      };
      throw err;
    }
    diagnostics.stage = 'cdp_file_input';
    await page.setFileInputFiles(absFiles);
    await run.progress({
      attachmentDebug: {
        stage: 'inject_files',
        ok: true,
        inputSource: 'cdp_fallback',
        localInputCount: null,
        totalInputCount: null,
        injectedCount: absFiles.length,
        fallbackToCdp: true
      }
    });
  }

  // Wait for file upload to complete or detect/dismiss error dialogs.
  const sendSel = JSON.stringify(page.selectors.sendButton);
  const expectedNamesJson = JSON.stringify(expectedNames);
  const deadline = Date.now() + 30_000;
  diagnostics.stage = 'wait_upload';
  let lastStatus = null;
  let lastUploadSig = null;
  while (Date.now() < deadline) {
    run.throwIfStopRequested();
    await sleep(500);
    const status = await page.eval(`(() => {
        const visible = (n) => {
          if (!n) return false;
          const r = n.getBoundingClientRect();
          const style = window.getComputedStyle(n);
          return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
        };
        const editable = (n) => {
          if (!n) return false;
          if (!visible(n)) return false;
          if (n.matches('textarea')) return !n.disabled && !n.readOnly;
          if (n.matches('input')) return !n.disabled && !n.readOnly && !/password|search|email|url|number|tel/i.test(String(n.type || 'text'));
          return !!n.isContentEditable || n.getAttribute('contenteditable') === 'true' || n.getAttribute('role') === 'textbox';
        };
        const scorePrompt = (n) => {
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
        const promptCandidates = Array.from(document.querySelectorAll(${JSON.stringify(page.selectors.promptTextarea)}));
        const promptFallback = Array.from(document.querySelectorAll('main textarea, main [role=\"textbox\"], main [contenteditable=\"true\"], textarea, [role=\"textbox\"], [contenteditable=\"true\"]'));
        const promptPool = [];
        const seenPrompt = new Set();
        for (const n of [...promptCandidates, ...promptFallback]) {
          if (!n || seenPrompt.has(n)) continue;
          seenPrompt.add(n);
          promptPool.push(n);
        }
        let prompt = null;
        let bestPrompt = -Infinity;
        for (const n of promptPool) {
          if (!editable(n)) continue;
          const s = scorePrompt(n);
          if (s > bestPrompt) {
            bestPrompt = s;
            prompt = n;
          }
        }
        const composerRoot =
          prompt?.closest('form') ||
          prompt?.closest('[data-testid*=\"composer\" i], [data-testid*=\"prompt\" i], [data-testid*=\"chat-input\" i], [aria-label*=\"message\" i], [aria-label*=\"prompt\" i]') ||
          prompt?.closest('main') ||
          document.body;

        // Dismiss "already uploaded" or other error dialogs.
        const dialog = document.querySelector('[role="dialog"], [role="alertdialog"], [data-testid*="modal"]');
        const dialogText = (dialog?.innerText || '').trim();
        const dialogBtn = Array.from((dialog || document).querySelectorAll('button, [role="button"]')).find(b => {
          const txt = (b.textContent || '').trim().toLowerCase();
          return txt === 'ok' || txt === 'dismiss' || txt === 'got it';
        });
        if (dialog && dialogBtn) {
          dialogBtn.click();
          return { dismissed: true, dialogText, pending: false, pendingText: '', chipCount: 0, done: false };
        }

        const root = composerRoot || document;
        const send = Array.from(root.querySelectorAll(${sendSel})).find(visible) || Array.from(document.querySelectorAll(${sendSel})).find(visible);
        const sendReady = send ? !send.disabled : false;
        const expectedNames = ${expectedNamesJson};
        const attachmentNodes = Array.from(root.querySelectorAll('[data-testid*="attachment" i], [data-testid*="file" i], [data-testid*="upload" i], [role="progressbar"], progress'));
        const attachmentControlNodes = Array.from(root.querySelectorAll(
          '[aria-label*="remove" i], [aria-label*="delete" i], [data-testid*="attachment" i] button, [data-testid*="file" i] button'
        )).filter(visible);
        const liveNodes = Array.from(root.querySelectorAll('[role="status"], [aria-live], [data-testid*="upload" i], [aria-label*="upload" i], [class*="upload" i], [class*="progress" i]'));
        const attachmentText = attachmentNodes
          .map((n) => (n?.innerText || n?.textContent || '').trim())
          .filter(Boolean)
          .join(' ');
        const pendingText = [...attachmentNodes, ...liveNodes]
          .map((n) => (n?.innerText || n?.textContent || '').trim())
          .filter(Boolean)
          .join(' ');
        const pending = /upload|processing|analyz|pending|scanning|\b\d{1,3}%\b/i.test(pendingText);
        const errorText = /already uploaded|upload failed|failed to upload|couldn't upload|unsupported|too large|too many files/i.test(pendingText) ? pendingText : '';
        const chipCount = attachmentNodes.length;
        const attachmentControlCount = attachmentControlNodes.length;
        const matchedNames = expectedNames.filter((name) => attachmentText.includes(name));
        const done = !pending && (
          matchedNames.length >= expectedNames.length ||
          attachmentControlCount >= expectedNames.length
        );
        return { dismissed: false, done, pending, pendingText, dialogText, chipCount, attachmentControlCount, errorText, matchedNames };
      })()`, { captureExceptions: true });
    lastStatus = status;
    const uploadSig = JSON.stringify({
      dismissed: !!status?.dismissed,
      done: !!status?.done,
      pending: !!status?.pending,
      pendingText: clipText(status?.pendingText || '', 160),
      dialogText: clipText(status?.dialogText || '', 160),
      chipCount: Number.isFinite(status?.chipCount) ? status.chipCount : null,
      attachmentControlCount: Number.isFinite(status?.attachmentControlCount) ? status.attachmentControlCount : null,
      errorText: clipText(status?.errorText || '', 160),
      matchedNames: Array.isArray(status?.matchedNames) ? status.matchedNames : []
    });
    if (uploadSig !== lastUploadSig) {
      lastUploadSig = uploadSig;
      await run.progress({
        attachmentDebug: {
          stage: 'wait_upload',
          dismissed: !!status?.dismissed,
          done: !!status?.done,
          pending: !!status?.pending,
          pendingText: clipText(status?.pendingText || '', 160) || null,
          dialogText: clipText(status?.dialogText || '', 160) || null,
          chipCount: Number.isFinite(status?.chipCount) ? status.chipCount : null,
          attachmentControlCount: Number.isFinite(status?.attachmentControlCount) ? status.attachmentControlCount : null,
          errorText: clipText(status?.errorText || '', 160) || null,
          matchedNames: Array.isArray(status?.matchedNames) ? status.matchedNames : []
        }
      });
    }
    if (status?.dismissed) {
      diagnostics.stage = 'dismiss_error';
      await page.eval(`(() => {
          const closeBtn = document.querySelector('[aria-label*="Remove" i], [aria-label*="Delete" i], [data-testid*="attachment"] [role="button"], [data-testid*="file"] button');
          if (closeBtn) closeBtn.click();
        })()`, { captureExceptions: true });
      await sleep(300);
      const err = new Error('attachment_upload_failed');
      err.data = { reason: 'dialog', detail: clipText(status?.dialogText || '', 160) || null };
      throw err;
    }
    if (status?.errorText) {
      const err = new Error('attachment_upload_failed');
      err.data = { reason: 'upload_error', detail: clipText(status.errorText, 160) };
      throw err;
    }
    if (status?.done) {
      await run.progress({
        attachmentDebug: {
          stage: 'upload_done',
          pending: false,
          chipCount: Number.isFinite(status?.chipCount) ? status.chipCount : null,
          attachmentControlCount: Number.isFinite(status?.attachmentControlCount) ? status.attachmentControlCount : null,
          pendingText: clipText(status?.pendingText || '', 160) || null,
          matchedNames: Array.isArray(status?.matchedNames) ? status.matchedNames : []
        }
      });
      return;
    }
  }
  const err = new Error('attachment_upload_stalled');
  err.data = {
    pending: !!lastStatus?.pending,
    pendingText: clipText(lastStatus?.pendingText || '', 160) || null,
    chipCount: Number.isFinite(lastStatus?.chipCount) ? lastStatus.chipCount : null,
    attachmentControlCount: Number.isFinite(lastStatus?.attachmentControlCount) ? lastStatus.attachmentControlCount : null,
    matchedNames: Array.isArray(lastStatus?.matchedNames) ? lastStatus.matchedNames : []
  };
  throw err;
}

export async function attachFiles(page, run, files) {
  if (!files?.length) return await attachFilesImpl(page, run, files);
  const diagnostics = { stage: 'prepare', inputs: [] };
  try {
    return await page.runCompatibilityCapability(
      'attachment',
      async () => await attachFilesImpl(page, run, files, diagnostics),
      { anchorId: 'composer-menu-button', postcondition: () => true, authoritativeTerminal: true }
    );
  } catch (error) {
    const rendererError = error?.data?.rendererError;
    const failure = rendererError ? new Error('attachment_upload_failed', { cause: error }) : error;
    const { rendererError: _rendererError, ...detail } = error?.data || {};
    failure.attachmentDebug = {
      ...detail,
      stage: diagnostics.stage,
      inputs: diagnostics.inputs.filter(Boolean),
      exception: rendererError || {
        source: 'host', name: error?.name || 'Error',
        message: error?.message || 'attachment_failure', stack: error?.stack || null
      }
    };
    if (rendererError) failure.data = { ...failure.attachmentDebug, reason: 'renderer_exception' };
    throw failure;
  }
}
