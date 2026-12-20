import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { ChromeCdpBrowserBackend } from '../chrome-cdp-backend.mjs';
import { ProviderCore } from '../provider-core.mjs';
import { geminiAdapter } from '../providers/gemini/adapter.mjs';
import { geminiImageModelFromTurnText } from '../providers/gemini/images.mjs';
import { createFakePage, el, FAST_TIMINGS as FAST } from './fixtures/provider-fake-dom.mjs';

const branch = (anchorId, kind) => geminiAdapter.profile.anchors.get(anchorId).branches.find((item) => item.kind === kind)?.selector;

const TOOLS = {
  react: ['Upload files', 'Add from Drive', 'More uploads', 'Search Google', 'Create images', 'Create videos', 'Create music', 'Canvas'],
  angular: ['Upload files', 'Add from Drive', 'More uploads', 'Search Google', 'Create image', 'Create video', 'Create music', 'Canvas', 'More tools']
};
const isImageTool = (label) => /^Create images?$/.test(label);

// A baseline JPEG: SOI, an APP0 segment, then a start-of-frame with the size.
function jpegBytes(width, height) {
  return Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
    0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9
  ]);
}

// The page shows a smaller preview than the file it saves.
const LOADED = Object.freeze({ loaded: true, download: true, pageWidth: 1344, pageHeight: 756, fileWidth: 2720, fileHeight: 1530 });
const DRAWING = { stop: true, progress: 'Creating your image with Nano Banana 3', holdMs: 40 };
const IMAGE_TIMELINE = [
  DRAWING,
  { stop: true, progress: 'Refining the light' },
  // The full-size control shows before the image has loaded.
  { stop: true, images: [{ ...LOADED, loaded: false }] },
  { stop: false, idle: true, progress: null, images: [LOADED] }
];
const ANSWER_ID = '25fe1542ccb90fae';
const SIGNED_PREVIEW = 'https://lh3.googleusercontent.com/gg/AIJ2gl-preview=s1344-rj?sig=abcdef123456';

function renderImages(state, turn, kind) {
  return (turn.images || []).map((image, index) => {
    const rect = { x: 200, y: 50 + index * 260, w: 400, h: 200 };
    const img = el('img', {
      matches: kind === 'legacy' ? [branch('image-output-img', kind)] : [],
      attrs: { src: image.loaded ? SIGNED_PREVIEW : '', alt: ', AI generated' },
      props: { naturalWidth: image.loaded ? image.pageWidth : 0, naturalHeight: image.loaded ? image.pageHeight : 0, complete: true },
      rect
    });
    const hidden = !!image.hoverOnly && !state.hovering;
    const control = { x: 560, y: rect.y + 10, w: 32, h: 32 };
    if (kind === 'legacy') {
      return el('single-image', {
        matches: [branch('image-output', kind)],
        children: [img, ...(image.download ? [el('button', { matches: [branch('image-download', kind)], rect: control, hidden, onClick: () => state.save(turn, index) })] : [])]
      });
    }
    // The React page: the image's controls sit beside it, and saving is behind its menu.
    return el('div', {
      children: [img, ...(image.download ? [el('div', {
        children: [el('button', { matches: [branch('image-menu-button', kind)], rect: control, hidden, onClick: () => { state.menu = { image: index, turn }; } })]
      })] : [])]
    });
  });
}

function renderAnswer(state, turn, kind) {
  const progress = turn.progress ? [el('div', { text: `${turn.progress}\n` })] : [];
  const images = renderImages(state, turn, kind);
  const edit = el('button', { text: 'Edit' });
  const text = turn.text ? [el('p', { text: turn.text })] : [];
  if (kind === 'canonical') {
    return el('section', {
      matches: [branch('assistant-turn', kind), branch('turn-status', kind), ...(turn.idle ? [branch('idle-signal', kind)] : [])],
      attrs: { 'data-turn-status': turn.idle ? 'settled' : 'streaming' },
      children: [...progress, ...images, edit, ...text]
    });
  }
  return el('model-response', {
    matches: [branch('assistant-turn', kind)],
    children: [
      ...progress,
      el('message-content', { children: [el('div', { matches: [branch('answer-body', kind)], children: [...images, edit, ...text] })] }),
      ...(turn.idle ? [el('message-actions', { matches: [branch('idle-signal', kind)], text: 'Good response' })] : [])
    ]
  });
}

function renderPage(state) {
  const react = state.ui === 'react';
  const kind = react ? 'canonical' : 'legacy';
  const rows = state.exchanges.map((exchange) => el('div', {
    matches: [branch('exchange', 'canonical')],
    attrs: { id: exchange.id },
    children: [
      el('div', { matches: [branch('user-turn', kind)], text: exchange.prompt }),
      ...(exchange.turn ? [renderAnswer(state, exchange.turn, kind)] : [])
    ]
  }));
  const wording = state.imageTool && !state.wordingStuck ? 'Describe your image' : 'Ask Gemini';
  rows.push(el('div', {
    matches: [branch('composer', kind), branch('composer-placeholder', kind)],
    attrs: react ? { 'aria-label': wording } : { 'data-placeholder': wording },
    text: state.composerText,
    rect: { x: 100, y: 600, w: 400, h: 40 }
  }));
  if (state.imageTool && !state.noChip) {
    rows.push(el('button', { matches: [branch('image-tool-chip', 'legacy')], attrs: { 'aria-label': 'Deselect Images' }, rect: { x: 140, y: 650, w: 100, h: 36 } }));
  }
  if (state.composerText.trim()) {
    rows.push(el('button', {
      matches: [branch('send-button', 'legacy')],
      rect: { x: 520, y: 600, w: 30, h: 30 },
      onClick: () => {
        state.exchanges.push({ id: ANSWER_ID, prompt: state.composerText });
        state.composerText = '';
        state.stop = true;
        state.sent += 1;
      }
    }));
  }
  if (state.stop) rows.push(el('button', { matches: [branch('stop-button', 'legacy')], rect: { x: 560, y: 600, w: 30, h: 30 } }));
  rows.push(el('button', {
    matches: [branch('tools-menu-button', kind)],
    rect: { x: 60, y: 650, w: 32, h: 32 },
    onClick: () => {
      // A minimized Chrome window takes no clicks.
      if (state.visibilityState === 'hidden') return;
      state.menu = state.menu === 'tools' ? null : 'tools';
      state.inputCreated = true;
    }
  }));
  const menu = (children) => el('div', { children: [el('div', { matches: [branch('menu', kind)], children })] });
  if (state.menu === 'tools') {
    rows.push(menu(state.tools.map((label, i) => el(react ? 'div' : 'gem-menu-item', {
      matches: [branch('tool-menu-item', kind)],
      attrs: isImageTool(label) ? { role: 'menuitemcheckbox', 'aria-checked': String(state.imageTool && !state.neverChecked) } : { role: 'menuitem' },
      rect: { x: 60, y: 200 + i * 36, w: 224, h: 36 },
      text: label,
      onClick: () => {
        if (isImageTool(label)) {
          if (state.dropItemClicks > 0) {
            state.dropItemClicks -= 1;
            return;
          }
          state.toolClicks += 1;
          state.imageTool = !state.imageTool;
          // A checkbox item can leave its menu open.
          if (state.menuStaysOpen) return;
        }
        state.menu = null;
      }
    }))));
  }
  if (state.menu?.turn) {
    const { turn, image } = state.menu;
    rows.push(menu(state.imageMenu.map((label, i) => el('div', {
      matches: [branch('image-menu-item', kind)],
      attrs: { role: 'menuitem' },
      rect: { x: 600, y: 60 + i * 36, w: 200, h: 36 },
      text: label,
      onClick: () => {
        state.menu = null;
        if (/^Download/.test(label)) state.save(turn, image, label);
      }
    }))));
  }
  if (state.inputCreated) {
    rows.push(el('input', {
      attrs: { type: 'file' },
      matches: [branch('file-input', kind)],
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
      matches: [branch('attachment-item', kind)],
      children: [el('div', { matches: ['[aria-describedby]'], attrs: { 'aria-describedby': `tooltip-${i}` } })]
    }));
    rows.push(el('div', { attrs: { id: `tooltip-${i}` }, text: name, hidden: true }));
  });
  return rows;
}

function makeImagePage({ ui = 'react', timeline = IMAGE_TIMELINE, ...overrides } = {}) {
  const state = {
    ui, tools: TOOLS[ui], imageMenu: ['Copy image', 'Download preview', 'Download full size'],
    imageTool: false, menu: null, inputCreated: false, toolClicks: 0, dropItemClicks: 0, hovering: false,
    composerText: '', selectAll: false, exchanges: [], chips: [], stop: false, sent: 0,
    timeline: timeline.map((step) => ({ ...step })), stepStartedAt: null,
    captures: [], saves: [], pendingDownload: null,
    ...overrides
  };
  const page = createFakePage({
    state,
    render: renderPage,
    url: 'https://gemini.google.com/app',
    onNavigate: () => { state.exchanges = []; },
    // After Send, each reading of the turns plays the current step of the
    // answer; a step with holdMs stays that long.
    onEvaluate: (js) => {
      if (!js.includes('lastUserExchangeId') || !state.sent) return;
      const step = state.timeline[0];
      const exchange = state.exchanges.at(-1);
      exchange.turn ||= {};
      // A pause during one page read must not consume the entire drawing
      // step before the first answer poll can observe the model label.
      const observedAt = Date.now();
      state.stepStartedAt ??= observedAt;
      state.stop = step.stop;
      for (const key of ['progress', 'images', 'idle', 'text']) if (key in step) exchange.turn[key] = step[key];
      if (state.timeline.length > 1 && observedAt - state.stepStartedAt >= (step.holdMs || 0)) {
        state.timeline.shift();
        state.stepStartedAt = null;
      }
    }
  });
  page.insertText = ((insertText) => async (text) => {
    if (state.toolOffOnType) state.imageTool = false;
    await insertText(text);
  })(page.insertText);
  page.moveMouse = async (x, y) => { state.hovering = x >= 200 && x <= 600 && ((y >= 50 && y <= 250) || (y >= 310 && y <= 510)); };
  // The browser backend's download capture: the next completed download lands
  // in outDir, or the capture times out.
  page.beginDownloadCapture = ({ timeoutMs, outDir, maxBytes }) => {
    const entry = { timeoutMs, maxBytes };
    state.captures.push(entry);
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
        entry.cancelled = true;
        clearTimeout(timer);
        resolveOutcome({ status: 'cancelled' });
      }
    };
  };
  state.save = (turn, index, label = null) => {
    const image = turn.images[index];
    state.saves.push({ index, label, loaded: image.loaded, stop: state.stop });
    if (!state.downloadNever) void state.pendingDownload?.(`Gemini_Generated_Image_${index}.jpeg`, state.savedBytes || jpegBytes(image.fileWidth, image.fileHeight));
  };
  return { state, page };
}

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gemini-adapter-images-'));
test.after(async () => await fs.rm(root, { recursive: true, force: true }));
const outDir = () => fs.mkdtemp(path.join(root, 'out-'));

async function draw(page, options = {}) {
  const core = new ProviderCore({ page, adapter: geminiAdapter, timings: FAST });
  return await core.query({ prompt: 'a red bicycle', imageGeneration: true, imageOutDir: await outDir(), timeoutMs: 2_000, ...options });
}

function assertNothingTyped(state) {
  assert.equal(state.composerText, '');
  assert.equal(state.sent, 0);
  assert.equal(state.menu, null);
}

for (const ui of ['react', 'angular']) {
  test(`gemini images (${ui} page): the tool is turned on, the loaded image is saved full size, and its size comes from the file`, async () => {
    const { state, page } = makeImagePage({ ui });
    const dir = await outDir();
    const result = await draw(page, { imageOutDir: dir });
    assert.equal(state.toolClicks, 1);
    assert.equal(state.exchanges[0].prompt, 'a red bicycle');
    assert.deepEqual(result.meta.imageTool, { shown: { placeholder: 'Describe your image', chip: 'Deselect Images' } });
    assert.equal(result.meta.completionEvidence.source, 'image-output');
    assert.equal(result.meta.submissionStage, 'answer_qualified');
    // The control showed while the image was still loading; the click came after.
    assert.deepEqual(state.saves, [{ index: 0, label: ui === 'react' ? 'Download full size' : null, loaded: true, stop: false }]);
    assert.equal(state.menu, null);
    const [image] = result.meta.images;
    assert.equal(image.path, path.join(dir, 'Gemini_Generated_Image_0.jpeg'));
    assert.deepEqual([image.width, image.height, image.mime], [2720, 1530, 'image/jpeg']);
    assert.equal(image.bytes, (await fs.stat(image.path)).size);
    assert.match(image.sha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(result.meta.answerSettings, { imageModel: 'Nano Banana 3', imageModelSource: 'answer-progress-label' });
    assert.equal(result.meta.providerMessageId, `${ANSWER_ID}:assistant`);
    // Neither the preview's signed address nor the "Edit" control is answer text.
    assert.equal(result.text, `![Gemini_Generated_Image_0.jpeg](<${image.path}>)`);
    assert.equal(state.captures[0].timeoutMs, FAST.imageDownloadMs);
  });

  test(`gemini images (${ui} page): words without an image fail as image_not_generated and keep the words`, async () => {
    const refusal = 'I can\'t create that image. Could you describe the scene another way?';
    const { state, page } = makeImagePage({ ui, timeline: [DRAWING, { stop: false, idle: true, progress: null, text: refusal }] });
    await assert.rejects(draw(page), (error) => error.code === 'image_not_generated' && error.data.answerText === refusal &&
      error.data.imageModel === 'Nano Banana 3' && error.submissionStage === 'answer_identified');
    assert.equal(state.captures.length, 0);
  });

  test(`gemini images (${ui} page): a settled turn whose image has not loaded is not complete`, async () => {
    const { state, page } = makeImagePage({
      ui,
      timeline: [DRAWING, { stop: false, idle: true, progress: null, images: [{ ...LOADED, loaded: false }], holdMs: 80 }, { stop: false, images: [LOADED] }]
    });
    await draw(page);
    assert.deepEqual(state.saves.map((save) => save.loaded), [true]);
  });

  test(`gemini images (${ui} page): a dropped click on the tool is made once more, and two dropped clicks fail before typing`, async () => {
    const once = makeImagePage({ ui, dropItemClicks: 1 });
    assert.equal((await draw(once.page)).meta.images.length, 1);
    assert.equal(once.state.toolClicks, 1);
    const always = makeImagePage({ ui, dropItemClicks: 5 });
    await assert.rejects(draw(always.page), (error) => error.code === 'image_tool_not_confirmed' && error.data.reason === 'click_not_applied');
    assert.equal(always.state.dropItemClicks, 3);
    assertNothingTyped(always.state);
  });

  test(`gemini images (${ui} page): a menu without the tool, and wording that never changes, fail before typing`, async () => {
    const missing = makeImagePage({ ui, tools: TOOLS[ui].filter((label) => !isImageTool(label)) });
    await assert.rejects(draw(missing.page), (error) => error.code === 'image_tool_not_found' && error.data.reason === 'menu_item_missing' && error.data.items.includes('Search Google'));
    assertNothingTyped(missing.state);
    const stuck = makeImagePage({ ui, wordingStuck: true });
    await assert.rejects(draw(stuck.page), (error) => error.code === 'image_tool_not_confirmed' && error.data.stage === 'enable' && error.data.shown.placeholder === 'Ask Gemini');
    assertNothingTyped(stuck.state);
  });

  test(`gemini images (${ui} page): every image is saved up to maxImages, each by its own control`, async () => {
    const timeline = [DRAWING, { stop: false, idle: true, progress: null, images: [LOADED, { ...LOADED, fileWidth: 1536, fileHeight: 2048 }] }];
    const all = makeImagePage({ ui, timeline });
    assert.deepEqual((await draw(all.page)).meta.images.map((image) => [image.width, image.height]), [[2720, 1530], [1536, 2048]]);
    const capped = makeImagePage({ ui, timeline });
    const one = await draw(capped.page, { maxImages: 1 });
    assert.deepEqual([one.meta.images.length, one.meta.imagesShown], [1, 2]);
  });

  test(`gemini images (${ui} page): a control that shows only under the pointer is clicked after hovering its image`, async () => {
    const { state, page } = makeImagePage({ ui, timeline: [DRAWING, { stop: false, idle: true, progress: null, images: [{ ...LOADED, hoverOnly: true }] }] });
    assert.equal((await draw(page)).meta.images[0].height, 1530);
    assert.equal(state.saves.length, 1);
  });
}

test('gemini images: without the chip, the tool\'s checked state in the menu is the second mark', async () => {
  for (const menuStaysOpen of [false, true]) {
    const { state, page } = makeImagePage({ noChip: true, menuStaysOpen });
    const result = await draw(page);
    assert.deepEqual(result.meta.imageTool.shown, { placeholder: 'Describe your image', chip: null, menuItemChecked: true });
    assert.equal(state.toolClicks, 1);
  }
});

test('gemini images: the composer\'s wording alone does not prove the tool is on', async () => {
  const { state, page } = makeImagePage({ noChip: true, neverChecked: true });
  await assert.rejects(draw(page), (error) => error.code === 'image_tool_not_confirmed' && error.data.stage === 'enable' &&
    error.data.shown.placeholder === 'Describe your image' && error.data.shown.chip === null);
  assertNothingTyped(state);
});

test('gemini images: a tool that is already on is not clicked off', async () => {
  const { state, page } = makeImagePage({ imageTool: true });
  await draw(page);
  assert.equal(state.toolClicks, 0);
});

test('gemini images: a tools menu that stays shut on a hidden tab says the tab is hidden', async () => {
  const { state, page } = makeImagePage({ visibilityState: 'hidden' });
  await assert.rejects(draw(page), (error) => error.code === 'image_tool_not_confirmed' && error.data.reason === 'tools_menu_not_opened' && error.data.pageVisibility === 'hidden');
  assertNothingTyped(state);
});

test('gemini images: a tool turned off by an upload or by typing stops the send', async () => {
  const reference = path.join(await outDir(), 'reference.jpeg');
  await fs.writeFile(reference, jpegBytes(2720, 1530));
  const upload = makeImagePage({ ui: 'angular', toolOffOnFiles: true });
  await assert.rejects(draw(upload.page, { attachments: [reference] }), (error) => error.code === 'image_tool_not_confirmed' && error.data.stage === 'before_typing');
  assertNothingTyped(upload.state);
  const typing = makeImagePage({ toolOffOnType: true });
  await assert.rejects(draw(typing.page), (error) => error.code === 'image_tool_not_confirmed' && error.data.stage === 'before_send' && error.submissionStage === 'not_submitted');
  assert.equal(typing.state.sent, 0);
});

for (const [description, start, served, expected] of [
  ['default account', '/app', '/app/abcdef1010101010', '/app/abcdef1010101010'],
  ['numbered account', '/u/2/app', '/u/2/app/abcdef1010101010?view=detail#top', '/u/2/app/abcdef1010101010'],
  ['unassigned chat', '/app', '/app', null],
  ['different account', '/u/2/app', '/u/1/app/abcdef1010101010', null],
  ['unrelated page', '/app', 'https://example.org/app/abcdef1010101010', null]
]) {
  test('gemini images: text-only response preserves only its own chat URL on the ' + description, async () => {
    const site = 'https://gemini.google.com';
    const answerText = 'What color should it be?';
    const { page, state } = makeImagePage({ timeline: [DRAWING, { stop: false, idle: true, progress: null, text: answerText }] });
    page.url = site + start;
    const click = page.mouseUp.bind(page);
    page.mouseUp = async (...args) => {
      await click(...args);
      if (state.sent) page.url = new URL(served, site).href;
    };
    await assert.rejects(draw(page), (error) => {
      assert.equal(error.code, 'image_not_generated');
      assert.equal(error.data.answerText, answerText);
      assert.equal(error.data.conversationUrl ?? null, expected && site + expected);
      return true;
    });
    assert.equal(state.sent, 1);
    assert.equal(state.captures.length, 0);
  });
}

test('gemini images: a new tab still on the blank page opens the requested account slot', async () => {
  const { page, state } = makeImagePage({ imageTool: true, timeline: [{ stop: false, idle: true, text: 'Which color?' }] });
  page.url = 'about:blank';
  await assert.rejects(draw(page, { expectedProfileScopeId: 'profile-main:acct-2' }), { code: 'image_not_generated' });
  assert.deepEqual(page.navigations, ['https://gemini.google.com/u/2/app']);
  assert.equal(state.sent, 1);
});

for (const stage of ['uploading_files', 'typing_prompt']) {
  test('gemini images: check the account before ' + stage, async () => {
    const { page, state } = makeImagePage({ imageTool: true });
    page.url = 'https://gemini.google.com/u/2/app';
    const file = path.join(await outDir(), 'example.txt');
    await fs.writeFile(file, 'fixture');
    let changed = false;
    await assert.rejects(draw(page, {
      expectedProfileScopeId: 'profile-main:acct-2',
      attachments: stage === 'uploading_files' ? [file] : [],
      onProgress: async ({ phase }) => {
        if (phase !== stage) return;
        changed = true;
        page.url = 'https://gemini.google.com/u/1/app';
      }
    }), { code: 'conversation_scope_mismatch' });
    assert.equal(changed, true);
    assert.equal(state.sent, 0);
    assert.equal(state.composerText, '');
    assert.deepEqual(state.chips, []);
  });
}

for (const stage of ['sending', 'moveMouse', 'mouseDown']) {
  test('gemini images: an account switch during ' + stage + ' prevents a send', async () => {
    const { page, state } = makeImagePage({ imageTool: true });
    page.url = 'https://gemini.google.com/u/2/app';
    let sending = false;
    const switchAccount = () => { page.url = 'https://gemini.google.com/u/1/app'; };
    if (stage !== 'sending') {
      const input = page[stage].bind(page);
      page[stage] = async (...args) => {
        await input(...args);
        if (sending) switchAccount();
      };
    }
    await assert.rejects(draw(page, {
      expectedProfileScopeId: 'profile-main:acct-2',
      onProgress: async ({ phase }) => {
        if (phase !== 'sending') return;
        sending = true;
        if (stage === 'sending') switchAccount();
      }
    }), { code: 'conversation_scope_mismatch' });
    assert(sending);
    assert.equal(state.sent, 0);
  });
}

test('gemini images: a fresh unpinned request stays in the account slot that showed its composer', async () => {
  const { page, state } = makeImagePage({ imageTool: true });
  page.url = 'https://gemini.google.com/u/2/app';
  await assert.rejects(draw(page, {
    onProgress: async ({ phase }) => {
      if (phase === 'typing_prompt') page.url = 'https://gemini.google.com/u/1/app';
    }
  }), { code: 'conversation_scope_mismatch' });
  assertNothingTyped(state);
});

test('gemini images: an account change just before the browser receives files rejects the upload', async () => {
  const { page, state } = makeImagePage({ imageTool: true });
  const file = path.join(await outDir(), 'example.txt');
  await fs.writeFile(file, 'fixture');
  page.url = 'https://gemini.google.com/u/2/app';
  const evaluate = page.evaluate;
  let changed = false;
  page.evaluate = (script) => {
    if (script.includes('input.files = transfer.files')) {
      changed = true;
      page.url = 'https://gemini.google.com/u/1/app';
    }
    return evaluate(script);
  };
  await assert.rejects(draw(page, { attachments: [file], expectedProfileScopeId: 'profile-main:acct-2' }),
    { code: 'conversation_scope_mismatch' });
  assert(changed);
  assert.deepEqual(state.chips, []);
  assertNothingTyped(state);
});

for (const stage of ['focus', 'backspace', 'newline']) {
  test('gemini images: a slot change at ' + stage + ' prevents further composer input', async () => {
    const { page, state } = makeImagePage({ imageTool: true });
    page.url = 'https://gemini.google.com/u/2/app';
    const initial = page.url;
    const change = () => { page.url = 'https://gemini.google.com/u/1/app'; };
    const moved = page.moveMouse;
    page.moveMouse = async (...args) => {
      await moved(...args);
      if (stage === 'focus') change();
    };
    const sentKey = page.sendKey;
    const writes = [];
    page.sendKey = async (key, options) => {
      if (page.url !== initial) writes.push(key);
      if (key === 'Enter' && options?.modifiers?.includes('shift')) state.composerText += '\n';
      else await sentKey(key, options);
      if (stage === 'backspace' && key === 'Backspace') change();
    };
    const insert = page.insertText;
    page.insertText = async (text) => {
      if (page.url !== initial) writes.push('text');
      await insert(text);
    };
    await assert.rejects(draw(page, {
      prompt: 'red\nbicycle',
      expectedProfileScopeId: 'profile-main:acct-2',
      recordSubmission: async () => { if (stage === 'newline') change(); }
    }), { code: 'conversation_scope_mismatch' });
    assert.notEqual(page.url, initial);
    assert.deepEqual(writes, []);
    assert.equal(state.sent, 0);
  });
}

test('gemini images: a tab change after the download cannot replace the answer URL', async () => {
  const { page, state } = makeImagePage({ imageTool: true });
  const original = 'https://gemini.google.com/u/2/app/abcdef1234567890';
  page.url = 'https://gemini.google.com/u/2/app';
  const send = page.mouseUp.bind(page);
  page.mouseUp = async (...args) => {
    await send(...args);
    if (state.sent) page.url = state.saves.length ? 'https://gemini.google.com/u/1/app/abcdeffedcba1234' : original;
  };
  const result = await draw(page);
  assert.equal(state.saves.length, 1);
  assert.notEqual(page.url, original);
  assert.equal(result.meta.conversationUrl, original);
});

test('gemini images: the download window starts after the hover reveals the control', async () => {
  const { state, page } = makeImagePage({
    ui: 'angular',
    timeline: [DRAWING, { stop: false, idle: true, progress: null, images: [{ ...LOADED, hoverOnly: true }] }]
  });
  const start = page.beginDownloadCapture;
  page.beginDownloadCapture = (options) => {
    assert.equal(state.hovering, true);
    return start(options);
  };
  await draw(page);
  assert.equal(state.saves.length, 1);
});

for (const [ui, input] of [
  ['angular', 'moveMouse'], ['react', 'moveMouse'],
  ['angular', 'mouseDown'], ['react', 'mouseDown']
]) {
  test('gemini images: ' + ui + ' cancels a download when capture expires during ' + input, async () => {
    const { state, page } = makeImagePage({ ui });
    let closed = false;
    let expire;
    const original = page[input].bind(page);
    page[input] = async (...args) => {
      await original(...args);
      if (expire && (ui === 'angular' || state.menu)) expire();
    };
    page.beginDownloadCapture = () => {
      const { promise, resolve } = Promise.withResolvers();
      expire = () => { closed = true; resolve({ status: 'timeout' }); };
      return { ready: Promise.resolve(true), outcome: promise, get closed() { return closed; }, cancel: expire };
    };
    await assert.rejects(draw(page), (error) => error.code === 'image_download_failed' && error.data.reason === 'timeout');
    assert.equal(closed, true);
    assert.equal(state.saves.length, 0);
    if (input === 'mouseDown') assert.deepEqual(page.clicks.at(-1), [-1, -1]);
  });
}

test('gemini images: a reference image named only by its tooltip is matched, and the request goes on', async () => {
  const reference = path.join(await outDir(), 'reference.jpeg');
  await fs.writeFile(reference, jpegBytes(2720, 1530));
  const { page } = makeImagePage({ ui: 'angular' });
  const result = await draw(page, { attachments: [reference] });
  assert.deepEqual(result.meta.attachments.map((item) => [item.name, item.matchedBy]), [['reference.jpeg', 'name']]);
  assert.equal(result.meta.images.length, 1);
});

test('gemini images: a download that never comes, a busy folder, a file that is no image and an unknown menu each say why', async () => {
  for (const [overrides, reason] of [
    [{ downloadNever: true }, 'timeout'],
    [{ downloadBusy: true }, 'capture_busy'],
    [{ savedBytes: Buffer.from('<html>not an image</html>') }, 'not_an_image'],
    [{ imageMenu: ['Copy image', 'Report'] }, 'download_control_missing']
  ]) {
    const { state, page } = makeImagePage(overrides);
    await assert.rejects(draw(page), (error) => error.code === 'image_download_failed' && error.data.reason === reason && error.data.imagesShown === 1);
    assert.equal(state.saves.length, reason === 'capture_busy' || reason === 'download_control_missing' ? 0 : 1, reason);
    assert.equal(!!state.captures[0].cancelled, reason === 'download_control_missing', reason);
  }
});

test('gemini images: an answer that never names its model says the model was not read', async () => {
  const { page } = makeImagePage({ timeline: [{ stop: true, holdMs: 10 }, { stop: false, idle: true, images: [LOADED] }] });
  assert.deepEqual((await draw(page)).meta.answerSettings, { imageModel: null, imageModelSource: null, imageModelUnreadReason: 'not_shown' });
  assert.equal(geminiImageModelFromTurnText('Thinking\n  Creating your image with Nano Banana Pro…'), 'Nano Banana Pro');
  assert.equal(geminiImageModelFromTurnText('Gemini said\nEdit'), null);
});

// The real Chrome backend over a scripted DevTools connection. Gemini starts
// its download from an iframe in another process, so the frame's owner, not
// the frame itself, says which tab the file belongs to.
test('gemini images: a file that another tab\'s iframe starts is not taken for this answer\'s image', async () => {
  const listeners = new Map();
  let folder = null;
  let targets = 0;
  const owners = { 'IFRAME-OTHER': 'session-1', 'IFRAME-OWN': 'session-2' };
  const backend = new ChromeCdpBrowserBackend({ stateDir: root });
  backend.started = true;
  backend.client = {
    connected: true,
    ws: {},
    async send(method, params = {}, sessionId) {
      if (method === 'Target.createTarget') return { targetId: `target-${++targets}` };
      if (method === 'Target.attachToTarget') return { sessionId: `session-${targets}` };
      if (method === 'Browser.getWindowForTarget') return { windowId: targets };
      if (method === 'Browser.setDownloadBehavior') folder = params.downloadPath;
      if (method === 'DOM.getFrameOwner' && owners[params.frameId] !== sessionId) throw new Error('Frame with the given id was not found.');
      return {};
    },
    on(method, handler) {
      listeners.set(method, [...(listeners.get(method) || []), handler]);
      return () => listeners.set(method, (listeners.get(method) || []).filter((item) => item !== handler));
    }
  };
  await backend.createSession({ url: 'https://gemini.google.com/app' });
  const own = await backend.createSession({ url: 'https://gemini.google.com/app' });
  const download = async (frameId, name, bytes) => {
    for (const handler of listeners.get('Browser.downloadWillBegin') || []) handler({ guid: name, frameId, suggestedFilename: name, url: 'blob:null' });
    await fs.writeFile(path.join(folder, name), bytes);
    for (const handler of listeners.get('Browser.downloadProgress') || []) handler({ guid: name, state: 'completed', receivedBytes: bytes.length });
  };
  const capture = (timeoutMs) => ({ outDir: dir }) => own.page.beginDownloadCapture({ outDir: dir, timeoutMs });

  const foreign = makeImagePage();
  foreign.page.beginDownloadCapture = capture(200);
  foreign.state.save = () => { void download('IFRAME-OTHER', 'other.jpeg', jpegBytes(64, 64)); };
  await assert.rejects(draw(foreign.page), (error) => error.code === 'image_download_failed' && error.data.reason === 'timeout');

  const both = makeImagePage();
  both.page.beginDownloadCapture = capture(5_000);
  both.state.save = () => {
    void download('IFRAME-OTHER', 'other.jpeg', jpegBytes(64, 64)).then(() => download('IFRAME-OWN', 'own.jpeg', jpegBytes(2720, 1530)));
  };
  const result = await draw(both.page);
  assert.deepEqual(result.meta.images.map((image) => [image.name, image.width]), [['own.jpeg', 2720]]);
});
