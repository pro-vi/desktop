import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ONESHOT_ERRORS, OneShotController, imagePixelSize } from '../oneshot-engine.mjs';
import { geminiAdapter, geminiImageModelFromTurnText } from '../oneshot-sites/gemini.mjs';
import { kimiAdapter } from '../oneshot-sites/kimi.mjs';
import { createFakePage, el, FAST_TIMINGS as FAST } from './fixtures/oneshot-fake-dom.mjs';

const sel = (anchorId) => geminiAdapter.profile.selectorsFor(anchorId)[0];

// The "Upload & tools" menu on the signed-in Ultra page, 2026-12-09.
const TOOL_MENU = ['Upload files', 'Add from Drive', 'More uploads', 'Search Google', 'Create image', 'Create video', 'Create music', 'Canvas', 'More tools'];

// A baseline JPEG: SOI, an APP0 segment, then a start-of-frame with the size.
function jpegBytes(width, height) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9
  ]);
}

function pngBytes(width, height) {
  const buffer = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buffer, 0);
  buffer.writeUInt32BE(13, 8);
  buffer.write('IHDR', 12, 'latin1');
  buffer.writeUInt32BE(width, 16);
  buffer.writeUInt32BE(height, 20);
  return buffer;
}

// An image Gemini drew: the page shows a preview (pageWidth) and the
// full-size download is a file of its own size (fileWidth), as on 2026-12-09.
const LOADED = Object.freeze({ loaded: true, download: true, pageWidth: 1344, pageHeight: 756, fileWidth: 2688, fileHeight: 1512 });

// Gemini's image answer as read on 2026-12-09: a progress line naming the
// model, then a full-size control before the image has loaded, then the
// loaded image with the stop control gone and the answer bar shown.
const IMAGE_TIMELINE = [
  // The live line showed for about 26 s; the hold outlasts the send check's reads.
  { stop: true, progress: 'Creating your image with Nano Banana 3', holdMs: 40 },
  { stop: true, progress: 'Refining the light' },
  { stop: true, images: [{ loaded: false, download: true }] },
  { stop: false, idle: true, progress: null, images: [LOADED] }
];

function renderTurn(state, turn) {
  const children = [];
  if (turn.progress) children.push(el('div', { text: `${turn.progress}\n` }));
  const images = (turn.images || []).map((image, index) => {
    const rect = { x: 200, y: 50 + index * 260, w: 400, h: 200 };
    return el('single-image', {
      matches: [sel('image-output')],
      children: [
        el('img', {
          matches: [sel('image-output-img')],
          attrs: { src: image.loaded ? `blob:https://gemini.google.com/${turn.id}-${index}` : '' },
          props: { naturalWidth: image.loaded ? image.pageWidth : 0, naturalHeight: image.loaded ? image.pageHeight : 0, complete: true },
          rect
        }),
        ...(image.download ? [el('button', {
          matches: [sel('image-download')],
          attrs: { 'aria-label': 'Download full size image' },
          rect: { x: 560, y: rect.y + 10, w: 32, h: 32 },
          hidden: !!image.hoverOnly && !state.hovering,
          onClick: () => state.onDownloadClick(turn, index)
        })] : [])
      ]
    });
  });
  children.push(el('message-content', {
    children: [el('div', { matches: [sel('answer-body')], children: [...images, ...(turn.text ? [turn.text] : [])] })]
  }));
  if (turn.idle) children.push(el('message-actions', { matches: [sel('idle-signal')], text: 'Good response' }));
  return el('model-response', { matches: [sel('assistant-turn')], children });
}

function renderImagePage(state) {
  const rows = [];
  if (state.trafficText) rows.push(el('div', { text: 'Our systems have detected unusual traffic from your computer network.' }));
  for (const turn of state.turns) {
    rows.push(turn.role === 'user'
      ? el('user-query', { matches: [sel('user-turn')], text: turn.text })
      : renderTurn(state, turn));
  }
  if (state.noComposer) return rows;
  const toolOn = state.imageTool;
  rows.push(el('div', {
    matches: [sel('composer'), sel('composer-placeholder')],
    attrs: { 'data-placeholder': toolOn && !state.placeholderStuck ? 'Describe your image' : 'Ask Gemini' },
    text: state.composerText,
    rect: { x: 100, y: 600, w: 400, h: 40 }
  }));
  if (toolOn) {
    rows.push(el('button', { matches: [sel('image-tool-chip')], attrs: { 'aria-label': 'Deselect Images' }, rect: { x: 140, y: 650, w: 100, h: 36 } }));
  }
  if (state.composerText.trim()) {
    rows.push(el('button', {
      matches: [sel('send-button')],
      rect: { x: 520, y: 600, w: 30, h: 30 },
      onClick: () => {
        state.turns.push({ role: 'user', text: state.composerText });
        state.composerText = '';
        state.stop = true;
        state.sent += 1;
      }
    }));
  }
  if (state.stop) rows.push(el('button', { matches: [sel('stop-button')], rect: { x: 560, y: 600, w: 30, h: 30 } }));
  rows.push(el('button', {
    matches: [sel('upload-menu-button')],
    rect: { x: 60, y: 650, w: 32, h: 32 },
    // A minimized Chrome window takes no clicks (Chrome 158.0.8127.108, 2026-12-09).
    onClick: () => {
      if (state.visibilityState === 'hidden') return;
      state.menu = state.menu === 'tools' ? null : 'tools';
      state.inputsCreated = true;
    }
  }));
  if (state.menu === 'tools') {
    state.toolMenu.forEach((label, i) => rows.push(el('gem-menu-item', {
      matches: [sel('tool-menu-item')],
      attrs: label === 'Create image' ? { role: 'menuitemcheckbox', 'aria-checked': String(state.imageTool) } : { role: 'menuitem' },
      rect: { x: 60, y: 200 + i * 36, w: 224, h: 36 },
      text: label,
      onClick: () => {
        if (label === 'Create image' && state.dropItemClicks > 0) {
          state.dropItemClicks -= 1;
          state.droppedClicks += 1;
          return;
        }
        if (label === 'Create image') {
          state.toolClicks += 1;
          state.imageTool = !state.imageTool;
          state.onToolOn?.(state);
        }
        state.menu = null;
      }
    })));
  }
  if (state.inputsCreated) {
    rows.push(el('input', {
      attrs: { type: 'file' },
      matches: [sel('file-input')],
      hidden: true,
      props: {
        multiple: true,
        set files(list) {
          for (const file of list) state.chips.push(file.name);
          if (state.toolOffOnFiles) state.imageTool = false;
        }
      }
    }));
  }
  // An image chip shows a thumbnail and no text; its tooltip names the file.
  state.chips.forEach((name, i) => {
    rows.push(el('uploader-file-preview', {
      matches: [sel('attachment-item')],
      children: [el('div', { matches: ['[aria-describedby]'], attrs: { 'aria-describedby': `cdk-describedby-message-${i}` }, children: [el('img', { rect: { x: 100 + i * 60, y: 560, w: 48, h: 48 } })] })]
    }));
    rows.push(el('div', { attrs: { id: `cdk-describedby-message-${i}` }, text: name, hidden: true }));
  });
  return rows;
}

function makeImagePage({ timeline = IMAGE_TIMELINE, toolMenu = TOOL_MENU } = {}) {
  const state = {
    toolMenu, imageTool: false, menu: null, inputsCreated: false, toolClicks: 0, hovering: false,
    dropItemClicks: 0, droppedClicks: 0,
    composerText: '', turns: [], chips: [], stop: false, sent: 0,
    timeline: timeline.map((step) => ({ ...step })), stepStartedAt: null, nextTurn: 1,
    captures: [], downloadClicks: [], pendingDownload: null, downloadNever: false
  };
  const page = createFakePage({
    state,
    render: renderImagePage,
    url: 'https://gemini.google.com/app',
    onNavigate: (next, fake) => {
      fake.state.turns = [];
      if (fake.state.rateChecked) fake.url = 'https://www.google.com/sorry/index?continue=https://gemini.google.com/app';
    },
    // After Send, each read of the turns plays the current step on the new
    // answer turn; a step with holdMs stays current that long.
    onEvaluate: (js, fake) => {
      const s = fake.state;
      if (!js.includes('function readTurns(') || !s.sent || !s.timeline.length) return;
      const step = s.timeline[0];
      s.stepStartedAt ??= Date.now();
      if ('stop' in step) s.stop = step.stop;
      if (!step.pending) {
        let turn = s.turns.findLast((item) => item.role === 'assistant' && item.id !== 'stale');
        if (!turn) {
          turn = { role: 'assistant', id: `t${s.nextTurn++}` };
          s.turns.push(turn);
        }
        for (const key of ['progress', 'images', 'idle', 'text']) if (key in step) turn[key] = step[key];
      }
      if (s.timeline.length > 1 && Date.now() - s.stepStartedAt >= (step.holdMs || 0)) {
        s.timeline.shift();
        s.stepStartedAt = null;
      }
    }
  });
  page.insertText = ((insertText) => async (text) => {
    if (state.toolOffOnType) state.imageTool = false;
    await insertText(text);
  })(page.insertText);
  // The pointer over an image shows its controls, as Gemini's hover does;
  // the images sit at y 50-250 and 310-510, clear of the composer's controls.
  page.moveMouse = ((moveMouse) => async (x, y) => {
    state.hovering = x >= 200 && x <= 600 && ((y >= 50 && y <= 250) || (y >= 310 && y <= 510));
    await moveMouse(x, y);
  })(page.moveMouse);
  // The browser backend's download capture: the next completed download lands
  // in outDir, or the capture times out.
  page.beginDownloadCapture = ({ timeoutMs, outDir, maxBytes }) => {
    state.captures.push({ outDir, timeoutMs, maxBytes });
    // Another tab's download held the browser's folder for the whole limit.
    if (state.downloadBusy) return { ready: Promise.resolve(false), outcome: Promise.resolve({ status: 'busy' }), cancel: () => {} };
    let resolveOutcome;
    const outcome = new Promise((resolve) => { resolveOutcome = resolve; });
    const timer = setTimeout(() => resolveOutcome({ status: 'timeout' }), timeoutMs);
    state.pendingDownload = async (name, bytes) => {
      clearTimeout(timer);
      const filePath = path.join(outDir, name);
      await fs.writeFile(filePath, bytes);
      resolveOutcome({ status: 'completed', path: filePath, name });
    };
    return {
      ready: Promise.resolve(true),
      outcome,
      cancel: () => {
        state.captures.at(-1).cancelled = true;
        clearTimeout(timer);
        resolveOutcome({ status: 'cancelled' });
      }
    };
  };
  state.onDownloadClick = (turn, index) => {
    const image = turn.images[index];
    state.downloadClicks.push({ turn: turn.id, index, loaded: image.loaded, stop: state.stop });
    if (!state.downloadNever) void state.pendingDownload?.(`Gemini_Generated_Image_${turn.id}_${index}.jpeg`, jpegBytes(image.fileWidth, image.fileHeight));
  };
  return { state, page };
}

const imageController = (page, extra = {}) => new OneShotController({ page, adapter: geminiAdapter, timings: FAST, ...extra });

async function outDir() {
  return await fs.mkdtemp(path.join(os.tmpdir(), 'oneshot-gemini-image-'));
}

test('oneshot-gemini-image: the tool is turned on and confirmed, the loaded image is saved full size, and its pixel size comes from the file', async () => {
  const { state, page } = makeImagePage();
  const dir = await outDir();
  const result = await imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: dir, timeoutMs: 2_000 });
  assert.equal(state.toolClicks, 1);
  assert.equal(state.turns[0].text, 'a red bicycle');
  assert.equal(result.meta.completionEvidence.source, 'image-output');
  assert.deepEqual(result.meta.imageTool, { shown: { placeholder: 'Describe your image', chip: 'Deselect Images' } });
  // The full-size control showed while the stop control did; the click came after.
  assert.deepEqual(state.downloadClicks, [{ turn: 't1', index: 0, loaded: true, stop: false }]);
  assert.equal(result.meta.images.length, 1);
  const [image] = result.meta.images;
  assert.equal(path.dirname(image.path), dir);
  assert.equal(image.name, 'Gemini_Generated_Image_t1_0.jpeg');
  assert.deepEqual([image.width, image.height, image.mime], [2688, 1512, 'image/jpeg']);
  assert.equal(image.bytes, (await fs.stat(image.path)).size);
  assert.match(image.sha256, /^[0-9a-f]{64}$/);
  assert.equal(result.meta.answerSettings.imageModel, 'Nano Banana 3');
  assert.equal(result.meta.answerSettings.imageModelSource, 'answer-progress-label');
  assert.equal(result.text, `![Gemini_Generated_Image_t1_0.jpeg](<${image.path}>)`);
  assert.equal(state.captures[0].timeoutMs, FAST.imageDownloadMs);
});

test('oneshot-gemini-image: a finished-looking turn whose image has not loaded does not complete', async () => {
  const { state, page } = makeImagePage({
    timeline: [
      { stop: true, progress: 'Creating your image with Nano Banana 3' },
      // No stop control, the answer bar showing, the full-size control present: only the image is missing.
      { stop: false, idle: true, images: [{ loaded: false, download: true }], holdMs: 80 },
      { stop: false, idle: true, progress: null, images: [LOADED] }
    ]
  });
  const result = await imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 });
  assert.deepEqual(state.downloadClicks.map((click) => click.loaded), [true]);
  assert.equal(result.meta.images[0].width, 2688);
});

test('oneshot-gemini-image: an image still on screen from before Send is not taken for the answer', async () => {
  const { state, page } = makeImagePage({
    // Right after Send no stop control shows yet, so only the new-turn rule
    // keeps the finished image on screen from being taken.
    timeline: [{ pending: true, stop: false, holdMs: 80 }, ...IMAGE_TIMELINE]
  });
  // A finished image turn shows up after the fresh chat was checked and before
  // the pre-send count, as a previous chat's answer still drawn would.
  state.onToolOn = (s) => s.turns.push({ role: 'assistant', id: 'stale', idle: true, images: [{ ...LOADED, fileWidth: 1024, fileHeight: 1024 }] });
  const result = await imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 });
  assert.deepEqual(state.downloadClicks.map((click) => click.turn), ['t1']);
  assert.equal(result.meta.images[0].width, 2688);
});

test('oneshot-gemini-image: a click on Create image that the page drops is made once more, and two dropped clicks fail', async () => {
  const once = makeImagePage();
  once.state.dropItemClicks = 1;
  const result = await imageController(once.page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 });
  assert.deepEqual([once.state.droppedClicks, once.state.toolClicks], [1, 1]);
  assert.equal(result.meta.images.length, 1);

  const always = makeImagePage();
  always.state.dropItemClicks = 5;
  await assert.rejects(
    imageController(always.page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 }),
    (error) => error.message === 'image_tool_not_confirmed' && error.data.stage === 'enable' && error.data.reason === 'click_not_applied'
  );
  assert.equal(always.state.droppedClicks, 2);
  assert.equal(always.state.sent, 0);
});

test('oneshot-gemini-image: a menu without Create image fails as image_tool_not_found before the composer is touched', async () => {
  const { state, page } = makeImagePage({ toolMenu: TOOL_MENU.filter((label) => label !== 'Create image') });
  await assert.rejects(
    imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 }),
    (error) => error.message === 'image_tool_not_found' && error.data.reason === 'menu_item_missing' && error.data.items.includes('Search Google')
  );
  assert.equal(state.menu, null);
  assert.equal(state.composerText, '');
  assert.equal(state.sent, 0);
});

test('oneshot-gemini-image: a tools menu that never opens on a hidden window is reported as such, not as a missing tool', async () => {
  const { state, page } = makeImagePage();
  state.visibilityState = 'hidden';
  await assert.rejects(
    imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 }),
    (error) => error.message === 'image_tool_not_confirmed' && error.data.reason === 'tools_menu_not_opened' && error.data.pageVisibility === 'hidden'
  );
  assert.equal(state.composerText, '');
  assert.equal(state.sent, 0);
});

test('oneshot-gemini-image: a tool the composer does not show as on fails as image_tool_not_confirmed before typing', async () => {
  const { state, page } = makeImagePage();
  state.placeholderStuck = true;
  await assert.rejects(
    imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 }),
    (error) => error.message === 'image_tool_not_confirmed' && error.data.stage === 'enable' &&
      error.data.shown.placeholder === 'Ask Gemini' && error.data.shown.chip === 'Deselect Images'
  );
  assert.equal(state.composerText, '');
  assert.equal(state.sent, 0);
});

test('oneshot-gemini-image: a tool that an upload turns off fails before typing', async () => {
  const dir = await outDir();
  const reference = path.join(dir, 'reference.jpeg');
  await fs.writeFile(reference, jpegBytes(2688, 1512));
  const { state, page } = makeImagePage();
  state.toolOffOnFiles = true;
  await assert.rejects(
    imageController(page).query({ prompt: 'same subject, new pose', attachments: [reference], imageGeneration: true, imageOutDir: dir, timeoutMs: 2_000 }),
    (error) => error.message === 'image_tool_not_confirmed' && error.data.stage === 'before_typing'
  );
  assert.equal(state.composerText, '');
  assert.equal(state.sent, 0);
});

test('oneshot-gemini-image: a tool that is off when the prompt is ready fails before Send', async () => {
  const { state, page } = makeImagePage();
  state.toolOffOnType = true;
  await assert.rejects(
    imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 }),
    (error) => error.message === 'image_tool_not_confirmed' && error.data.stage === 'before_send'
  );
  assert.equal(state.sent, 0);
});

test('oneshot-gemini-image: a reference image chip named only by its tooltip is matched, and the image request goes on', async () => {
  const dir = await outDir();
  const reference = path.join(dir, 'reference.jpeg');
  await fs.writeFile(reference, jpegBytes(2688, 1512));
  const { state, page } = makeImagePage();
  const result = await imageController(page).query({ prompt: 'same subject, new pose', attachments: [reference], imageGeneration: true, imageOutDir: dir, timeoutMs: 2_000 });
  assert.deepEqual(state.chips, ['reference.jpeg']);
  assert.deepEqual(result.meta.attachments.map((item) => [item.name, item.matchedBy]), [['reference.jpeg', 'name']]);
  assert.equal(result.meta.images.length, 1);
});

test('oneshot-gemini-image: a text answer with no image fails as image_not_generated and keeps the text', async () => {
  const refusal = 'I can\'t create that image. Could you describe the scene another way?';
  const { state, page } = makeImagePage({
    timeline: [
      { stop: true, progress: 'Creating your image with Nano Banana 3' },
      { stop: false, idle: true, progress: null, text: refusal }
    ]
  });
  await assert.rejects(
    imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 }),
    (error) => error.message === 'image_not_generated' && error.data.answerText === refusal &&
      error.data.conversationUrl === 'https://gemini.google.com/app'
  );
  assert.equal(state.downloadClicks.length, 0);
});

test('oneshot-gemini-image: a download that never arrives fails as image_download_failed at the time limit', async () => {
  const { state, page } = makeImagePage();
  state.downloadNever = true;
  await assert.rejects(
    imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 }),
    (error) => error.message === 'image_download_failed' && error.data.reason === 'timeout' &&
      error.data.limitMs === FAST.imageDownloadMs && error.data.imagesShown === 1 && error.data.savedImages.length === 0
  );
  assert.equal(state.downloadClicks.length, 1);
});

test('oneshot-gemini-image: a download folder another tab holds for the whole limit fails as image_download_failed before any click', async () => {
  const { state, page } = makeImagePage();
  state.downloadBusy = true;
  await assert.rejects(
    imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 }),
    (error) => error.message === 'image_download_failed' && error.data.reason === 'capture_busy' &&
      /Another tab's download held the browser's download folder/.test(ONESHOT_ERRORS.image_download_failed.detail(error.data))
  );
  assert.equal(state.downloadClicks.length, 0);
});

test('oneshot-gemini-image: a download step that throws closes its capture, so other tabs need not wait it out', async () => {
  const { state, page } = makeImagePage();
  page.mouseUp = ((mouseUp) => async (...args) => {
    if (state.phaseDownload) throw new Error('page_gone');
    return await mouseUp(...args);
  })(page.mouseUp);
  const onDownloadPhase = page.beginDownloadCapture;
  page.beginDownloadCapture = (options) => {
    state.phaseDownload = true;
    return onDownloadPhase(options);
  };
  await assert.rejects(
    imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 }),
    /page_gone/
  );
  assert.equal(state.captures.length, 1);
  assert.equal(state.captures[0].cancelled, true);
});

test('oneshot-gemini-image: a full-size control that sizes only on hover is clicked after hovering its image', async () => {
  const { state, page } = makeImagePage({
    timeline: [
      { stop: true, progress: 'Creating your image with Nano Banana 3' },
      { stop: false, idle: true, progress: null, images: [{ ...LOADED, hoverOnly: true }] }
    ]
  });
  const result = await imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 });
  assert.equal(state.downloadClicks.length, 1);
  assert.equal(result.meta.images[0].height, 1512);
});

test('oneshot-gemini-image: each image of the answer is saved up to maxImages', async () => {
  const two = [LOADED, { ...LOADED, fileWidth: 1536, fileHeight: 2048 }];
  const make = () => makeImagePage({
    timeline: [
      { stop: true, progress: 'Creating your image with Nano Banana 3' },
      { stop: false, idle: true, progress: null, images: two }
    ]
  });
  const all = make();
  const both = await imageController(all.page).query({ prompt: 'two bicycles', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 });
  assert.deepEqual(both.meta.images.map((image) => [image.width, image.height]), [[2688, 1512], [1536, 2048]]);
  assert.equal(all.state.captures.length, 2);
  const capped = make();
  const one = await imageController(capped.page).query({ prompt: 'two bicycles', imageGeneration: true, imageOutDir: await outDir(), maxImages: 1, timeoutMs: 2_000 });
  assert.equal(one.meta.images.length, 1);
  assert.equal(one.meta.imagesShown, 2);
});

test('oneshot-gemini-image: an answer that never names its model records the image model as unread', async () => {
  const { page } = makeImagePage({ timeline: [{ stop: true }, { stop: false, idle: true, images: [LOADED] }] });
  const result = await imageController(page).query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000 });
  assert.equal(result.meta.answerSettings.imageModel, null);
  assert.equal(result.meta.answerSettings.imageModelUnreadReason, 'not_shown');
});

test('oneshot-gemini-image: Google\'s rate-check URL is a blocked page, whatever its text', async () => {
  const { state, page } = makeImagePage();
  state.rateChecked = true;
  state.noComposer = true;
  const blocked = [];
  const controller = imageController(page, { onBlocked: async (st) => blocked.push(st.kind) });
  await assert.rejects(
    controller.query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 120 }),
    (error) => error.message === 'timeout_waiting_for_prompt' && error.data.kind === 'captcha' && error.data.indicators.blockedUrl === true
  );
  assert.deepEqual(blocked, ['captcha']);
  assert.equal(state.toolClicks, 0);
});

test('oneshot-gemini-image: a page showing Google\'s unusual-traffic text is a blocked page', async () => {
  const { state, page } = makeImagePage();
  state.trafficText = true;
  state.noComposer = true;
  const blocked = [];
  const controller = imageController(page, { onBlocked: async (st) => blocked.push(st.kind) });
  await assert.rejects(
    controller.query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 120 }),
    (error) => error.message === 'timeout_waiting_for_prompt' && error.data.kind === 'captcha' && error.data.indicators.verifyText === true
  );
  assert.deepEqual(blocked, ['captcha']);
});

test('oneshot-gemini-image: Kimi still refuses image requests before any page work', async () => {
  const { page } = makeImagePage();
  const controller = new OneShotController({ page, adapter: kimiAdapter, timings: FAST });
  await assert.rejects(
    controller.query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 200 }),
    (error) => error.message === 'image_generation_unsupported' && error.data.vendorId === 'kimi'
  );
  assert.equal(page.evaluations.length, 0);
});

test('oneshot-gemini-image: the image model is read from the progress line only', () => {
  assert.equal(geminiImageModelFromTurnText('Creating your image with Nano Banana 3\nGemini said'), 'Nano Banana 3');
  assert.equal(geminiImageModelFromTurnText('Thinking\n  Creating your image with Nano Banana Pro…'), 'Nano Banana Pro');
  assert.equal(geminiImageModelFromTurnText('Gemini said\nEdit'), null);
  assert.equal(geminiImageModelFromTurnText(''), null);
});

test('oneshot-gemini-image: imagePixelSize reads JPEG, PNG and WebP headers and rejects other bytes', () => {
  assert.deepEqual(imagePixelSize(jpegBytes(2720, 1530)), { mime: 'image/jpeg', width: 2720, height: 1530 });
  assert.deepEqual(imagePixelSize(pngBytes(1254, 1254)), { mime: 'image/png', width: 1254, height: 1254 });
  const vp8x = Buffer.alloc(30);
  vp8x.write('RIFF', 0, 'latin1');
  vp8x.write('WEBP', 8, 'latin1');
  vp8x.write('VP8X', 12, 'latin1');
  vp8x.writeUIntLE(1999, 24, 3);
  vp8x.writeUIntLE(999, 27, 3);
  assert.deepEqual(imagePixelSize(vp8x), { mime: 'image/webp', width: 2000, height: 1000 });
  const webp = (chunk, fill) => {
    const bytes = Buffer.alloc(30);
    bytes.write('RIFF', 0, 'latin1');
    bytes.write('WEBP', 8, 'latin1');
    bytes.write(chunk, 12, 'latin1');
    fill(bytes);
    return bytes;
  };
  // Lossy: 14-bit width and height at offsets 26 and 28.
  assert.deepEqual(imagePixelSize(webp('VP8 ', (b) => { b.writeUInt16LE(1344, 26); b.writeUInt16LE(756, 28); })), { mime: 'image/webp', width: 1344, height: 756 });
  // Lossless: width-1 and height-1 packed in 14 bits each from offset 21.
  const packed = (1344 - 1) | ((756 - 1) << 14);
  assert.deepEqual(imagePixelSize(webp('VP8L', (b) => { b.writeUInt32LE(packed, 21); })), { mime: 'image/webp', width: 1344, height: 756 });
  assert.equal(imagePixelSize(Buffer.from('<html>not an image</html>')), null);
  assert.equal(imagePixelSize(Buffer.from([0xff, 0xd8, 0xff])), null);
});
