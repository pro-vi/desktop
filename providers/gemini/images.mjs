import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { imagePixelSize } from '../../provider-core.mjs';
import { geminiPageFunction } from './capture.mjs';
import {
  IMAGE_TOOL_LABEL,
  closeGeminiMenus,
  geminiError,
  hiddenPageData,
  openGeminiToolsMenu,
  readMenus,
  waitFor
} from './picker.mjs';

// Once the image tool is on, the composer asks for this instead of a prompt.
const IMAGE_TOOL_PLACEHOLDER = 'Describe your image';
const MAX_IMAGE_BYTES = 100 * 1024 * 1024;

// While it draws, a Gemini answer shows "Creating your image with Nano Banana
// 3" on its own line, and drops the line once the image is in (2026-12-09).
export function geminiImageModelFromTurnText(text) {
  const match = /(?:^|\n)[ \t]*Creating your image with ([^\n]+)/.exec(String(text || ''));
  return match ? match[1].replace(/[.…\s]+$/u, '').trim() || null : null;
}

// Where the page saves one generated image: a full-size control on the image
// itself (the Angular page) or the image's overflow menu (the React page).
const locateImageDownload = geminiPageFunction((a, h, dom) => {
  const turn = dom.assistantTurn(a.answerRef);
  const image = turn ? dom.generatedImages(turn)[a.index] : null;
  if (!image) return { found: false };
  (image.item || image.img)?.scrollIntoView?.({ block: 'center' });
  const usable = (node) => (node && h.visible(node) ? h.rectOf(node) : null);
  const direct = usable(image.item ? h.all(a.imageDownload, image.item).find(h.visible) : null);
  return {
    found: true,
    control: direct,
    menuButton: usable(image.menuButton),
    image: usable(image.img),
    ...dom.imageFacts(image)
  };
});

// The open overflow menu's download item. Its wording has not been seen live;
// "full size" wins when the menu offers more than one size.
function locateImageMenuDownload(a, h) {
  const items = h.all(a.imageMenuItem).filter(h.visible).map((node) => ({
    label: h.textOf(node),
    rect: h.rectOf(node)
  })).filter((item) => /\bdownload\b/i.test(item.label));
  return { rect: (items.find((item) => /full[\s-]?size/i.test(item.label)) || items[0])?.rect || null };
}

export function createGeminiImages({ selectors }) {
  // The marks an attempt's image tool was confirmed by, which must still show
  // before typing and before Send.
  const confirmedMarks = new WeakMap();

  const toolItem = (state) => state.tools.find((item) => IMAGE_TOOL_LABEL.test(item.label)) || null;
  const asksForImage = (state) => state.placeholder === IMAGE_TOOL_PLACEHOLDER;
  const shownMarks = (state) => ({ placeholder: state.placeholder, chip: state.chip });

  async function openToolsMenu(ctx) {
    const state = await openGeminiToolsMenu(ctx, selectors);
    // A menu that never opened says nothing about which tools the page has.
    if (!state.tools.length) {
      throw geminiError('image_tool_not_confirmed', {
        stage: 'enable',
        reason: 'tools_menu_not_opened',
        shown: shownMarks(state),
        ...hiddenPageData(state)
      });
    }
    return state;
  }

  // Turns the image tool on and proves it by two marks, because the composer's
  // wording alone is not proof: that wording, and either the composer's
  // "Images" chip or the tool's own checked state in the menu.
  async function enableTool(ctx) {
    ctx.throwIfStopRequested();
    await ctx.emitProgress({ phase: 'enabling_image_tool' });
    const read = () => readMenus(ctx, selectors);
    // The tools button renders a moment after the composer on a fresh page.
    let state = await waitFor(ctx, read, (value) => !!value.toolsTrigger || (asksForImage(value) && value.chip), { timeoutMs: ctx.timings.controlMs });
    let checked = false;
    if (!(asksForImage(state) && state.chip)) {
      if (!state.toolsTrigger) {
        throw geminiError('image_tool_not_found', { stage: 'enable', reason: 'tools_button_missing', ...hiddenPageData(state) });
      }
      state = await openToolsMenu(ctx);
      const item = toolItem(state);
      if (!item || item.disabled) {
        const items = state.tools.map((entry) => entry.label);
        await closeGeminiMenus(ctx, selectors);
        throw geminiError('image_tool_not_found', { stage: 'enable', reason: item ? 'menu_item_disabled' : 'menu_item_missing', items });
      }
      // The item toggles, so a checked one is left alone. A click the page
      // dropped leaves the menu open on the unchecked item; it gets one more.
      checked = item.checked;
      for (let clicks = 0; clicks < 2 && !checked && toolItem(state); clicks += 1) {
        await ctx.clickRect(toolItem(state).rect);
        state = await waitFor(ctx, read, (value) => toolItem(value)?.checked || (asksForImage(value) && (value.chip || !value.tools.length)));
        checked = toolItem(state)?.checked === true;
      }
      state = await closeGeminiMenus(ctx, selectors);
      if (asksForImage(state) && !state.chip && !checked) {
        checked = toolItem(await openToolsMenu(ctx))?.checked === true;
        state = await closeGeminiMenus(ctx, selectors);
      }
    }
    const shown = { ...shownMarks(state), ...(checked ? { menuItemChecked: true } : {}) };
    if (!asksForImage(state) || !(state.chip || checked)) {
      throw geminiError('image_tool_not_confirmed', { stage: 'enable', reason: 'click_not_applied', shown });
    }
    confirmedMarks.set(ctx, shown);
    await ctx.emitProgress({ phase: 'image_tool_confirmed' });
    return { on: true, shown };
  }

  // Uploading files or typing must not have turned the tool off. A run that
  // never enabled it has nothing to check.
  async function confirmToolStillOn(ctx, stage) {
    const marks = confirmedMarks.get(ctx);
    if (!marks) return;
    ctx.throwIfStopRequested();
    const state = await readMenus(ctx, selectors);
    if (asksForImage(state) && (state.chip || !marks.chip)) return;
    throw geminiError('image_tool_not_confirmed', { stage, shown: shownMarks(state) });
  }

  async function findDownloadControl(ctx, { answerRef, index, fail }) {
    const locate = () => ctx.evalScript(locateImageDownload, { ...selectors, answerRef, index });
    let target = await locate();
    // A page can show an image's controls only while the pointer is over it.
    if (target.found && !target.control && !target.menuButton && target.image) {
      const { x, y, w, h } = target.image;
      await ctx.page.moveMouse(Math.round(x + w / 2), Math.round(y + h / 2));
      await ctx.sleep(Math.min(300, ctx.timings.menuMs));
      target = await locate();
    }
    if (!target.control && !target.menuButton) throw fail('download_control_missing');
    return target;
  }

  async function startDownload(ctx, target, fail) {
    if (target.control) {
      await ctx.clickRect(target.control);
      return;
    }
    await ctx.clickRect(target.menuButton);
    const item = await waitFor(ctx, () => ctx.evalScript(locateImageMenuDownload, selectors), (value) => !!value.rect);
    if (!item.rect) {
      await ctx.page.sendKey('Escape');
      throw fail('download_control_missing');
    }
    await ctx.clickRect(item.rect);
  }

  // Saves one generated image through the page's own full-size download and
  // reads its size from the saved bytes. verify() sees the image's live facts
  // just before the click and may refuse it.
  async function downloadImage(ctx, {
    answerRef,
    index,
    outDir,
    timeoutMs = ctx.timings.imageDownloadMs,
    maxBytes = MAX_IMAGE_BYTES,
    verify = null,
    failureData = {}
  }) {
    const fail = (reason, extra = {}) => geminiError('image_download_failed', { reason, index, limitMs: timeoutMs, ...failureData, ...extra });
    if (typeof ctx.page.beginDownloadCapture !== 'function') throw fail('capture_unavailable');
    await fs.mkdir(outDir, { recursive: true });
    // The browser backend takes only a download that a frame of this tab
    // started, so another tab's late file never lands here.
    const capture = ctx.page.beginDownloadCapture({ timeoutMs, outDir, maxBytes });
    if (!(await capture.ready)) {
      throw fail((await capture.outcome)?.status === 'busy' ? 'capture_busy' : 'capture_unavailable');
    }
    let outcome = null;
    let clickedAt = null;
    // An open capture holds the browser's download folder, which other tabs
    // wait for: a step that throws must not leave it open.
    try {
      const target = await findDownloadControl(ctx, { answerRef, index, fail });
      await verify?.(target);
      clickedAt = Date.now();
      await startDownload(ctx, target, fail);
      outcome = await capture.outcome;
    } finally {
      if (!outcome) {
        capture.cancel?.();
        await capture.outcome;
      }
    }
    const downloadMs = Date.now() - clickedAt;
    if (outcome?.status !== 'completed' || !outcome.path) {
      throw fail(outcome?.status || 'unavailable', { waitedMs: downloadMs, ...(outcome?.maxBytes ? { maxBytes: outcome.maxBytes } : {}) });
    }
    const bytes = await fs.readFile(outcome.path);
    const size = imagePixelSize(bytes);
    if (!size) throw fail('not_an_image', { name: path.basename(outcome.path) });
    return {
      path: outcome.path,
      name: path.basename(outcome.path),
      mime: size.mime,
      bytes: bytes.length,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      width: size.width,
      height: size.height,
      downloadMs
    };
  }

  async function downloadImages(ctx, { answerRef, outDir, maxImages, imageCount }) {
    await ctx.emitProgress({ phase: 'saving_images' });
    const saved = [];
    const failureData = () => ({ imagesShown: imageCount, savedImages: saved.map((image) => image.name) });
    if (!imageCount) throw geminiError('image_download_failed', { reason: 'image_missing', ...failureData() });
    const limit = Math.max(1, Math.floor(Number(maxImages) || 6));
    for (let index = 0; index < Math.min(imageCount, limit); index += 1) {
      ctx.throwIfStopRequested();
      saved.push(await downloadImage(ctx, { answerRef, index, outDir, failureData: failureData() }));
    }
    return { images: saved, imagesShown: imageCount };
  }

  return Object.freeze({
    enableTool,
    confirmToolStillOn,
    toolShown: (ctx) => confirmedMarks.get(ctx) || null,
    imageModelFromTurnText: geminiImageModelFromTurnText,
    downloadImage,
    downloadImages
  });
}
