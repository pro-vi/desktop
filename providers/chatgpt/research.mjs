import path from 'node:path';
import { parsePickerRequest } from '../../picker-contract.mjs';
import { collectDownloads, saveDownloadItems } from './media.mjs';
import { HOST_DOM_COLLECTION_HELPERS_JS, clipText, sleep } from './page.mjs';
import { DEEP_RESEARCH_INLINE_SELECTION_SELECTOR, openComposerAction } from './send.mjs';

const NESTED_DOM_COLLECTION_HELPERS_JS = String.raw`
  const visible = (n) => {
    if (!n) return false;
    const r = n.getBoundingClientRect();
    const style = d.defaultView?.getComputedStyle?.(n);
    return r.width > 0 && r.height > 0 && style && style.visibility !== 'hidden' && style.display !== 'none';
  };
  const uniq = (nodes) => {
    const out = [];
    const seen = new Set();
    for (const n of nodes) {
      if (!n || seen.has(n)) continue;
      seen.add(n);
      out.push(n);
    }
    return out;
  };
  const queryAll = (sel) => {
    if (!sel) return [];
    try {
      return Array.from(d.querySelectorAll(sel));
    } catch {
      return [];
    }
  };
`;

export async function readDeepResearchText(page, { maxChars = 200_000 } = {}) {
  const text = await page.evalDeepResearch(`(() => {
    const cap = ${maxChars};
    const clean = (s) => String(s || '').replace(/\\u0000/g, '').replace(/\\s+\\n/g, '\\n').trim();
    const rootFrame = document.querySelector('#root');
    const d = rootFrame?.contentDocument || document;
    const root = rootFrame?.contentDocument
      ? (d.body || d.documentElement)
      : (rootFrame || d.body || d.documentElement);
    let txt = clean(root?.innerText) || clean(d.body?.innerText) || clean(d.documentElement?.innerText);
    if (!txt) txt = clean(root?.textContent) || clean(d.body?.textContent) || clean(d.documentElement?.textContent);
    return txt.slice(0, cap);
  })()`);
  return String(text || '');
}

export async function activateResearchMode(ctx, page, run, options = {}) {
  return await page.runCompatibilityCapability(
    'research',
    async () => await activateResearchModeImpl(ctx, page, run, options),
    // Deep Research is an item of the composer's "+" menu, not a button.
    { anchorId: 'composer-menu-button', postcondition: (result) => result?.active === true }
  );
}

async function activateResearchModeImpl(ctx, page, run, { timeoutMs = 20_000, confirmedPicker = null } = {}) {
  await run.progress({ phase: 'activating_research_mode' });
  const menuSel = JSON.stringify(page.selectors.researchModeMenu || '');
  const activeSel = JSON.stringify(page.selectors.researchModeActive || '');
  const promptSel = JSON.stringify(page.selectors.promptTextarea || '');
  const start = Date.now();
  let trigger = await openComposerAction(page, run, { intent: 'deep_research', timeoutMs: Math.min(timeoutMs, 10_000) });
  if (!confirmedPicker && trigger?.reason === 'research_option_absent_in_menu') {
    // As of ChatGPT web 2026-12-16, Deep Research is offered in the "+" menu
    // on the Chat model (Instant / gpt-6-2) and hidden on Work models
    // (6.2 Sol Medium/High, 6.3 Astra Light/Medium/Pro). Close the menu,
    // switch the slider to Instant, and retry the "+" menu once.
    await page.sendKey('Escape').catch(() => {});
    await sleep(300);
    const remainingForMode = Math.max(2_000, Math.min(timeoutMs - (Date.now() - start), 12_000));
    const switched = await ctx.core.adapter.picker.applySelection(
      ctx,
      parsePickerRequest({ modeIntent: 'instant' }),
      { research: true, timeoutMs: remainingForMode }
    ).catch(() => null);
    if (switched?.confirmed) {
      const remainingForMenu = Math.max(1_000, Math.min(timeoutMs - (Date.now() - start), 10_000));
      trigger = await openComposerAction(page, run, { intent: 'deep_research', timeoutMs: remainingForMenu });
    }
  }
  const clickedAt = trigger && ['click_item', 'click_button', 'click_legacy_button'].includes(trigger.action)
    ? Date.now()
    : 0;
  let last = null;
  let lastAction = trigger?.action || 'none';

  while (Date.now() - start < timeoutMs) {
    run.throwIfStopRequested();
    const snap = await page.eval(`(() => {
      const clickedAt = ${Math.max(0, clickedAt)};
      ${HOST_DOM_COLLECTION_HELPERS_JS}
      const labelOf = (n) =>
        [
          n?.getAttribute?.('aria-label') || '',
          n?.getAttribute?.('title') || '',
          n?.getAttribute?.('data-testid') || '',
          n?.textContent || ''
        ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
      const explicitActiveNodes = uniq(queryAll(${activeSel})).filter(visible);
      if (explicitActiveNodes.length) {
        const node = explicitActiveNodes[0];
        const inlinePromptSelection = !!node.matches?.(
          ${JSON.stringify(DEEP_RESEARCH_INLINE_SELECTION_SELECTOR)}
        );
        return {
          active: true,
          action: 'none',
          reason: inlinePromptSelection ? 'inline_research_selection_visible' : 'active_selector_visible',
          label: labelOf(node) || null,
          inlinePromptSelection
        };
      }
      const activeNodes = uniq(Array.from(document.querySelectorAll('[aria-pressed="true"], [aria-checked="true"], [data-state="active"], [data-state="on"], [aria-selected="true"]')))
        .filter((n) => visible(n) && /deep research|research/i.test(labelOf(n)));
      if (activeNodes.length) {
        return { active: true, action: 'none', reason: 'generic_active_research_state', label: labelOf(activeNodes[0]) || 'research' };
      }

      const menuRoots = uniq([
        ...queryAll(${menuSel}),
        ...Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-headlessui-state], [data-floating-ui-portal]'))
      ]).filter(visible);
      const composerNodes = uniq([
        ...queryAll(${promptSel}),
        ...Array.from(document.querySelectorAll('main textarea, main [role="textbox"], main [contenteditable="true"], textarea, [role="textbox"], [contenteditable="true"]'))
      ]).filter(visible);
      const composerRoot =
        composerNodes[0]?.closest('form') ||
        composerNodes[0]?.closest('[data-testid*="composer" i], [data-testid*="prompt" i], [data-testid*="chat-input" i], [aria-label*="message" i], [aria-label*="prompt" i]') ||
        composerNodes[0]?.closest('main') ||
        document.body;
      const insideMenu = (node) => menuRoots.some((root) => root === node || root.contains(node));
      const composerHintNodes = uniq(Array.from((composerRoot || document).querySelectorAll('button, [role="button"], [role="tab"], [role="switch"], [aria-label], [title], [data-testid]')))
        .filter((n) => visible(n) && !insideMenu(n));
      const composerHints = composerHintNodes
        .map((n) => labelOf(n))
        .filter(Boolean)
        .filter((label, index, arr) => arr.indexOf(label) === index)
        .slice(0, 12);
      const promptHints = composerNodes
        .map((n) => [
          n?.getAttribute?.('aria-label') || '',
          n?.getAttribute?.('placeholder') || '',
          n?.getAttribute?.('data-testid') || '',
          n?.getAttribute?.('title') || ''
        ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase())
        .filter(Boolean)
        .slice(0, 4);
      const composerText = String(composerRoot?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
      const menuText = menuRoots
        .map((root) => String(root?.innerText || '').replace(/\\s+/g, ' ').trim())
        .filter(Boolean)
        .join(' | ')
        .slice(0, 240);
      const dialog = uniq(Array.from(document.querySelectorAll('[role="dialog"], [role="alertdialog"], [data-testid*="modal"], [data-radix-dialog-content]'))).find(visible) || null;
      const dialogText = String(dialog?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 240);
      if (clickedAt > 0 && composerHints.some((label) => /deep research/.test(label))) {
        return {
          active: true,
          action: 'none',
          reason: 'composer_hint_research_state',
          label: composerHints.find((label) => /deep research/.test(label)) || null,
          menuOpen: menuRoots.length > 0,
          menuText,
          dialogText,
          composerText,
          composerHints,
          promptHints
        };
      }
      if (clickedAt > 0 && promptHints.some((label) => /deep research|research/.test(label))) {
        return {
          active: true,
          action: 'none',
          reason: 'prompt_hint_research_state',
          label: promptHints.find((label) => /deep research|research/.test(label)) || null,
          menuOpen: menuRoots.length > 0,
          menuText,
          dialogText,
          composerText,
          composerHints,
          promptHints
        };
      }
      if (clickedAt > 0 && !menuRoots.length && composerNodes.length) {
        return {
          active: true,
          action: 'none',
          reason: 'latched_after_click',
          label: null,
          menuOpen: false,
          menuText,
          dialogText,
          composerText,
          composerHints,
          promptHints
        };
      }
      return {
        active: false,
        action: 'none',
        reason: 'research_activation_pending',
        menuOpen: menuRoots.length > 0,
        menuText,
        dialogText,
        composerText,
        composerHints,
        promptHints
      };
    })()`);
    last = snap;
    if (snap?.active) return snap;
    await sleep(250);
  }

  const err = new Error('research_mode_activation_failed');
  err.data = {
    reason: clipText(
      trigger?.reason === 'research_controls_not_found'
        ? trigger.reason
        : last?.reason || last?.label || trigger?.reason || 'research_activation_timeout',
      160
    ) || 'research_activation_timeout',
    state: last || null,
    trigger: trigger || null,
    lastAction
  };
  throw err;
}

function ensureResearchDownloadPromise(page, { downloadPromise = null, timeoutMs = 15_000, outDir } = {}) {
  if (downloadPromise || typeof page.raw?.waitForDownload !== 'function') return downloadPromise || null;
  return page.raw.waitForDownload({
    timeoutMs: Math.max(3_000, Math.min(20_000, timeoutMs)),
    outDir
  }).catch(() => null);
}

async function awaitImmediateResearchDownload(downloadPromise, { waitMs = 1_000 } = {}) {
  if (!downloadPromise) return null;
  let timer = null;
  try {
    return await Promise.race([
      downloadPromise,
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(null), Math.max(1, Number(waitMs) || 0));
        timer.unref?.();
      })
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export async function exportResearchMarkdown(page, run, options = {}) {
  return await page.runCompatibilityCapability(
    'file',
    async () => await exportResearchMarkdownImpl(page, run, options),
    {
      // The export control lives inside the report's app frame, out of the
      // page's reach; the reply the report belongs to is the page anchor.
      anchorId: 'assistant-message',
      postcondition: (result) => Array.isArray(result?.files) && result.files.length > 0,
      authoritativeTerminal: true
    }
  );
}

async function exportResearchMarkdownImpl(page, run, { outDir, timeoutMs = 15_000, maxFiles = 6 } = {}) {
  await run.progress({ phase: 'exporting_output' });
  const assistantSel = JSON.stringify(page.selectors.assistantMessage);
  const buttonSel = JSON.stringify(page.selectors.researchExportButton || '');
  const menuSel = JSON.stringify(page.selectors.researchExportMenu || '');
  const optionSel = JSON.stringify(page.selectors.researchExportMarkdownOption || '');
  const start = Date.now();
  let last = null;
  let downloadPromise = null;
  let downloadedFile = null;
  let reportOpenedAt = 0;

  while (Date.now() - start < timeoutMs) {
    run.throwIfStopRequested();
    const snap = await page.eval(`(() => {
      const reportOpenedAt = ${Math.max(0, reportOpenedAt)};
      ${HOST_DOM_COLLECTION_HELPERS_JS}
      const labelOf = (n) =>
        [
          n?.getAttribute?.('aria-label') || '',
          n?.getAttribute?.('title') || '',
          n?.getAttribute?.('data-testid') || '',
          n?.getAttribute?.('download') || '',
          n?.textContent || ''
        ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
      const assistantNodes = Array.from(document.querySelectorAll(${assistantSel}));
      const lastAssistant = assistantNodes[assistantNodes.length - 1];
      const markdownLink = Array.from(lastAssistant?.querySelectorAll('a[href], a[download]') || []).find((n) => {
        const label = labelOf(n);
        const href = String(n.getAttribute('href') || n.href || '').toLowerCase();
        const download = String(n.getAttribute('download') || '').trim();
        const testId = String(n.getAttribute('data-testid') || '').trim().toLowerCase();
        const exportHint = !!download || /export|download|attachment|report/.test(label) || /export|download|attachment|report/.test(testId);
        return exportHint && /markdown|\\.md(?:$|[?#])/i.test(label + ' ' + href + ' ' + download + ' ' + testId);
      });
      if (markdownLink) {
        return { ready: true, action: 'none', reason: 'markdown_link_present', label: labelOf(markdownLink) || 'markdown' };
      }

      const rectOf = (n) => {
        const r = n.getBoundingClientRect();
        return { x: r.x, y: r.y, w: r.width, h: r.height };
      };

      const menuRoots = uniq([
        ...queryAll(${menuSel}),
        ...Array.from(document.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-headlessui-state], [data-floating-ui-portal]'))
      ]).filter(visible);
      if (reportOpenedAt > 0 && Date.now() - reportOpenedAt < 1_500) {
        return {
          ready: false,
          action: 'none',
          reason: 'waiting_for_report_open',
          menuOpen: menuRoots.length > 0
        };
      }

      const assistantButtons = Array.from(lastAssistant?.querySelectorAll('button, [role="button"], a[href], a[download]') || []);
      const optionPool = uniq([
        ...queryAll(${optionSel}),
        ...menuRoots.flatMap((root) => Array.from(root.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a[href], a[download]'))),
        ...Array.from(document.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a[href], a[download]'))
      ]);
      const markdownOption = optionPool
        .map((n) => {
          const label = labelOf(n);
          let score = -1;
          if (visible(n) && /markdown|\\.md/.test(label) && !/copy|word|pdf/.test(label)) {
            score = /export to markdown/.test(label) ? 150 : /markdown/.test(label) ? 120 : 90;
            if (menuRoots.some((root) => root === n || root.contains(n))) score += 20;
          }
          return { node: n, label, score };
        })
        .filter((item) => item.score >= 0)
        .sort((a, b) => b.score - a.score)[0] || null;
      if (markdownOption) {
        return {
          ready: false,
          action: 'pointer_markdown',
          reason: 'clicked_markdown_option',
          label: markdownOption.label || null,
          menuOpen: menuRoots.length > 0,
          rect: rectOf(markdownOption.node)
        };
      }

      const buttonPool = uniq([
        ...queryAll(${buttonSel}),
        ...assistantButtons,
        ...Array.from(document.querySelectorAll('button, [role="button"], a[href], a[download]'))
      ]);
      const exportButton = buttonPool
        .map((n) => {
          const label = labelOf(n);
          let score = -1;
          if (visible(n) && /export|download/.test(label) && !/copy|pdf|word|markdown/.test(label)) {
            score = /export/.test(label) ? 140 : /download/.test(label) ? 120 : 90;
            if (String(n.getAttribute('aria-label') || '').trim().toLowerCase() === 'export') score += 60;
            if (String(n.getAttribute('aria-haspopup') || '').trim().toLowerCase() === 'menu') score += 40;
            if (n.hasAttribute('aria-expanded')) score += 20;
            if (lastAssistant && (lastAssistant === n || lastAssistant.contains(n))) score += 30;
          }
          return { node: n, label, score };
        })
        .filter((item) => item.score >= 0)
        .sort((a, b) => b.score - a.score)[0] || null;
      if (exportButton) {
        return {
          ready: false,
          action: 'pointer_export',
          reason: 'clicked_export_trigger',
          label: exportButton.label || null,
          menuOpen: menuRoots.length > 0,
          rect: rectOf(exportButton.node)
        };
      }

      const composerRoots = Array.from(document.querySelectorAll('form'));
      const outsideComposer = (n) => !composerRoots.some((root) => root === n || root.contains(n));
      const reportPool = uniq([
        ...Array.from(document.querySelectorAll('[role="button"], button, [tabindex]')),
        ...assistantButtons
      ]);
      const reportLauncher = reportPool
        .map((n) => {
          const label = labelOf(n);
          let score = -1;
          if (visible(n) && outsideComposer(n)) {
            if (/research completed in/.test(label)) score = 220;
            else if (/\\bdeep research\\b/.test(label)) score = 160;
            else if (/citations|searches/.test(label) && /research/.test(label)) score = 120;
            if (score >= 0) {
              if (String(n.getAttribute('role') || '').trim().toLowerCase() === 'button') score += 20;
              if (String(n.tagName || '').trim().toLowerCase() === 'button') score += 10;
            }
          }
          return { node: n, label, score };
        })
        .filter((item) => item.score >= 0)
        .sort((a, b) => b.score - a.score)[0] || null;
      if (reportLauncher) {
        return {
          ready: false,
          action: 'pointer_open_report',
          reason: 'open_research_report',
          label: reportLauncher.label || null,
          menuOpen: menuRoots.length > 0,
          rect: rectOf(reportLauncher.node)
        };
      }

      return { ready: false, action: 'none', reason: 'export_controls_not_found', menuOpen: menuRoots.length > 0 };
    })()`);
    last = snap;
    if (snap?.ready) break;
    if ((snap?.action === 'pointer_markdown' || snap?.action === 'pointer_export' || snap?.action === 'pointer_open_report') && snap?.rect?.w > 0 && snap?.rect?.h > 0) {
      const cx = Math.round(snap.rect.x + Math.max(6, Math.min(snap.rect.w - 6, snap.rect.w / 2)));
      const cy = Math.round(snap.rect.y + Math.max(6, Math.min(snap.rect.h - 6, snap.rect.h / 2)));
      if (snap.action === 'pointer_markdown' && !downloadPromise && typeof page.raw?.waitForDownload === 'function') {
        downloadPromise = ensureResearchDownloadPromise(page, { downloadPromise, timeoutMs, outDir });
      }
      await page.clickAt(cx, cy);
      if (snap.action === 'pointer_markdown') {
        const immediate = await awaitImmediateResearchDownload(downloadPromise);
        downloadedFile = immediate || downloadedFile;
        if (immediate?.path) break;
      } else if (snap.action === 'pointer_open_report') {
        reportOpenedAt = Date.now();
        await sleep(900);
      } else {
        await sleep(500);
      }
      continue;
    }

    if (snap?.action === 'none') {
      const nested = await page.evalDeepResearch(`(() => {
        const buttonSel = ${buttonSel};
        const menuSel = ${menuSel};
        const optionSel = ${optionSel};
        const d = document.querySelector('#root')?.contentDocument;
        if (!d) return { ready: false, action: 'none', reason: 'nested_doc_missing' };
        ${NESTED_DOM_COLLECTION_HELPERS_JS}
        const labelOf = (n) =>
          [
            n?.getAttribute?.('aria-label') || '',
            n?.getAttribute?.('title') || '',
            n?.getAttribute?.('data-testid') || '',
            n?.getAttribute?.('download') || '',
            n?.textContent || ''
          ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
        const clickNode = (n) => {
          try {
            n?.click?.();
            return true;
          } catch {
            return false;
          }
        };

        const menuRoots = uniq([
          ...queryAll(menuSel),
          ...Array.from(d.querySelectorAll('[role="menu"], [role="listbox"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-headlessui-state], [data-floating-ui-portal]'))
        ]).filter(visible);

        const optionPool = uniq([
          ...queryAll(optionSel),
          ...menuRoots.flatMap((root) => Array.from(root.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a[href], a[download]'))),
          ...Array.from(d.querySelectorAll('button, [role="button"], [role="menuitem"], [role="option"], a[href], a[download]'))
        ]);
        const markdownOption = optionPool
          .map((n) => {
            const label = labelOf(n);
            let score = -1;
            if (visible(n) && /markdown|\\.md/.test(label) && !/copy|word|pdf/.test(label)) {
              score = /export to markdown/.test(label) ? 150 : /markdown/.test(label) ? 120 : 90;
              if (menuRoots.some((root) => root === n || root.contains(n))) score += 20;
            }
            return { node: n, label, score };
          })
          .filter((item) => item.score >= 0)
          .sort((a, b) => b.score - a.score)[0] || null;
        if (markdownOption) {
          clickNode(markdownOption.node);
          return {
            ready: false,
            action: 'dom_markdown_click',
            reason: 'clicked_markdown_option',
            label: markdownOption.label || null
          };
        }

        const buttonPool = uniq([
          ...queryAll(buttonSel),
          ...Array.from(d.querySelectorAll('button, [role="button"], a[href], a[download]'))
        ]);
        const exportButton = buttonPool
          .map((n) => {
            const label = labelOf(n);
            let score = -1;
            if (visible(n) && /export|download/.test(label) && !/copy|pdf|word|markdown/.test(label)) {
              score = /export/.test(label) ? 140 : /download/.test(label) ? 120 : 90;
              if (String(n.getAttribute('aria-label') || '').trim().toLowerCase() === 'export') score += 60;
              if (String(n.getAttribute('aria-haspopup') || '').trim().toLowerCase() === 'menu') score += 40;
              if (n.hasAttribute('aria-expanded')) score += 20;
            }
            return { node: n, label, score };
          })
          .filter((item) => item.score >= 0)
          .sort((a, b) => b.score - a.score)[0] || null;
        if (exportButton) {
          clickNode(exportButton.node);
          return {
            ready: false,
            action: 'dom_export_click',
            reason: 'clicked_export_trigger',
            label: exportButton.label || null
          };
        }

        return {
          ready: false,
          action: 'none',
          reason: 'nested_export_controls_not_found',
          text: String(d.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 200)
        };
      })()`).catch(() => null);
      if (nested?.action === 'dom_markdown_click') {
        last = nested;
        downloadPromise = ensureResearchDownloadPromise(page, { downloadPromise, timeoutMs, outDir });
        const immediate = await awaitImmediateResearchDownload(downloadPromise);
        downloadedFile = immediate || downloadedFile;
        if (immediate?.path) break;
        await sleep(500);
        continue;
      }
      if (nested?.action === 'dom_export_click') {
        last = nested;
        await sleep(500);
        continue;
      }
      if (nested) last = nested;
    }
    await sleep(300);
  }

  if (!downloadedFile?.path && downloadPromise) {
    downloadedFile = await awaitImmediateResearchDownload(downloadPromise, {
      waitMs: Math.max(250, timeoutMs - Math.max(0, Date.now() - start))
    }).catch(() => null);
  }

  const domItems = await collectDownloads(page, { maxFiles }).catch(() => []);
  const domFiles = await saveDownloadItems({ items: domItems, outDir, linkMode: 'export' }).catch(() => []);
  const files = [];
  const seenPaths = new Set();
  for (const item of [downloadedFile, ...(Array.isArray(domFiles) ? domFiles : [])]) {
    const filePath = String(item?.path || '').trim();
    if (!filePath || seenPaths.has(filePath)) continue;
    seenPaths.add(filePath);
    files.push(item);
  }
  const markdownFile = files.find((item) => /\.md$/i.test(String(item?.name || item?.path || '')) || /markdown/i.test(String(item?.mime || ''))) || null;
  return {
    state: last || null,
    files,
    exportedMarkdownPath: markdownFile?.path || null
  };
}

export async function looksLikeResearchReport(page) {
  const snap = await page.eval(`(() => {
    const visible = (n) => {
      if (!n) return false;
      const r = n.getBoundingClientRect();
      const style = window.getComputedStyle(n);
      return r.width > 0 && r.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const labelOf = (n) =>
      [
        n?.getAttribute?.('aria-label') || '',
        n?.getAttribute?.('title') || '',
        n?.textContent || ''
      ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
    const mainText = String((document.querySelector('main') || document.body)?.innerText || '')
      .replace(/\\s+/g, ' ')
      .trim()
      .toLowerCase();
    const hasResearchSummary = /research completed in/.test(mainText);
    const hasExportButton = Array.from(document.querySelectorAll('button, [role="button"]')).some((n) => {
      if (!visible(n)) return false;
      return /\\bexport\\b/.test(labelOf(n));
    });
    return { hasResearchSummary, hasExportButton };
  })()`).catch(() => null);
  if (snap?.hasResearchSummary && snap?.hasExportButton) return true;
  const nested = await page.evalDeepResearch(`(() => {
    const d = document.querySelector('#root')?.contentDocument;
    if (!d) return { hasResearchSummary: false, hasExportButton: false };
    const visible = (n) => {
      if (!n) return false;
      const r = n.getBoundingClientRect();
      const style = d.defaultView?.getComputedStyle?.(n);
      return r.width > 0 && r.height > 0 && style && style.visibility !== 'hidden' && style.display !== 'none';
    };
    const labelOf = (n) =>
      [
        n?.getAttribute?.('aria-label') || '',
        n?.getAttribute?.('title') || '',
        n?.textContent || ''
      ].join(' ').replace(/\\s+/g, ' ').trim().toLowerCase();
    const mainText = String(d.body?.innerText || d.documentElement?.innerText || '')
      .replace(/\\s+/g, ' ')
      .trim()
      .toLowerCase();
    const hasResearchSummary = /research completed in/.test(mainText);
    const hasExportButton = Array.from(d.querySelectorAll('button, [role="button"]')).some((n) => {
      if (!visible(n)) return false;
      return /\\bexport\\b/.test(labelOf(n));
    });
    return { hasResearchSummary, hasExportButton };
  })()`).catch(() => null);
  return !!(nested?.hasResearchSummary && nested?.hasExportButton);
}
