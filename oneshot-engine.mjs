import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { completionEvidenceFor } from './chatgpt-completion-evidence.mjs';
import { freshRunAttempt, recordSendAcknowledged, recordSendGesture, stampRunFailure } from './run-failure.mjs';
import {
  captureAnswer,
  focusComposer,
  injectFiles,
  locateImageDownload,
  pageScript,
  readAttachments,
  readComposer,
  readLastUserAttachments,
  readLastUserText,
  readPageState,
  readPageText,
  readSendButton,
  readTurns
} from './oneshot-page-scripts.mjs';

// One fresh chat, one prompt, one answer, on a site described by an adapter
// (ADR 0017). ChatGPT keeps its own controller; this engine serves the sites
// whose adapters are registered in oneshot-sites/index.mjs.

const DEFAULT_TIMINGS = Object.freeze({
  pollMs: 500,
  // The answer text must hold still this long, with no stop control showing
  // and the turn's idle signal present.
  stableMs: 3_000,
  sendAckMs: 8_000,
  // Kimi keeps Send disabled while it processes attached files after typing.
  sendEnableMs: 60_000,
  uploadMs: 120_000,
  navigationMs: 30_000,
  promptDeliveryMs: 2_000,
  uiCheckMs: 5_000,
  // How long an adapter waits for a menu it opened to show its options.
  menuMs: 3_000,
  // How long an adapter waits for a page control (a mode picker) to render
  // after the composer is ready: a fresh chat draws it a moment later.
  controlMs: 10_000,
  // The caller's timeoutMs is a soft deadline: past it the run keeps waiting
  // while the page shows a stop control, up to this ceiling. Kimi's K2.8 Preview worked on one eight-file review for
  // over 30 minutes on 2026-11-18.
  hardResponseMs: 2 * 60 * 60_000,
  // Past the soft deadline, a finished turn (idle signal, answer text) gets
  // this long to settle; only a showing stop control holds the run longer.
  idleSettleMs: 30_000,
  // How long one generated image's full-size download may take after its
  // control is clicked; Gemini's can take longer than 30 s (ADR 0019).
  imageDownloadMs: 120_000
});

const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
// A full-size Gemini image was 2.7 to 3.9 MB on 2026-12-09.
const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const MIME_BY_EXTENSION = Object.freeze({
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.doc': 'application/msword',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp'
});

// A menu that never opens on a hidden tab is the window, not the site.
const hiddenWindowNote = (d) => (d?.pageVisibility === 'hidden' ? ' The tab\'s window was hidden, and a minimized Chrome window takes no clicks: show the tab.' : '');

// A site generates images only when its adapter can turn its image tool on
// and read it back.
export const adapterGeneratesImages = (adapter) =>
  typeof adapter?.enableImageTool === 'function' && typeof adapter?.readImageTool === 'function';

// The engine's own error codes, with the HTTP status and run outcome detail
// each one gets; a code's label is its entry in the run failure registry
// (run-failure.mjs). A code raised after Send, or after the page took part of
// the prompt, records the chat's URL.
export const ONESHOT_ERRORS = Object.freeze({
  mode_intent_unsupported: {
    status: 400,
    detail: (d) => `${d?.vendorId || 'This site'} has no mode intent "${d?.modeIntent || ''}"${Array.isArray(d?.supported) ? ` (supported: ${d.supported.join(', ')})` : ''}. No prompt was sent.`
  },
  oneshot_location_unsupported: {
    status: 400,
    detail: (d) => `${d?.vendorId || 'This site'} runs every query in a fresh chat; ${(d?.fields || []).join(', ') || 'a chat location'} cannot be used. No prompt was sent.`
  },
  image_generation_unsupported: { status: 400, detail: (d) => `${d?.vendorId || 'This site'} runs text queries only. No prompt was sent.` },
  image_download_unsupported: {
    status: 400,
    detail: (d) => (d?.generatesImages
      ? `${d?.vendorId || 'This site'} saves its images during the image run (agentify_image_gen); its tab has no latest-image download.`
      : `${d?.vendorId || 'This site'} does not generate images; its tab has no latest-image download.`)
  },
  image_tool_not_found: {
    status: 409,
    detail: (d) => `The page offered no image tool${d?.reason === 'tools_button_missing' ? ' (no tools button)' : ''}. No prompt was sent.`
  },
  image_tool_not_confirmed: {
    status: 409,
    detail: (d) => (d?.reason === 'tools_menu_not_opened'
      ? `The tools menu did not open when clicked.${hiddenWindowNote(d)} No prompt was sent.`
      : `The page did not show the image tool as on${d?.stage === 'before_send' ? ' when the prompt was ready to send' : ''}.${hiddenWindowNote(d)} No prompt was sent.`)
  },
  image_not_generated: {
    status: 409,
    imageDebug: true,
    detail: (d) => `The provider answered with text and no image${d?.preview ? `: "${d.preview}"` : ''}. No image was saved.`
  },
  image_download_failed: {
    status: 409,
    imageDebug: true,
    detail: (d) => {
      const seconds = Math.round((d?.limitMs || 0) / 1000);
      const cause = d?.reason === 'timeout'
        ? `The full-size image did not arrive within ${seconds} s of clicking its download control.`
        : d?.reason === 'capture_busy'
          ? `Another tab's download held the browser's download folder for ${seconds} s, so the full-size image was not requested.`
          : `The full-size image could not be saved (${d?.reason || 'unknown'}).`;
      return `${cause} No image was saved as the run's output.`;
    }
  },
  oneshot_send_unsupported: { status: 400, detail: (d) => `${d?.vendorId || 'This site'} answers one query per fresh chat; use agentify_query. Nothing was sent.` },
  attachment_unreadable: { status: 400, attachment: true, detail: (d) => `An attachment could not be read from disk${d?.file ? `: ${d.file}` : ''}. No prompt was sent.` },
  attachment_too_large: { status: 400, attachment: true, detail: () => 'The attachments exceed the size limit. No prompt was sent.' },
  mode_intent_unavailable: {
    status: 409,
    detail: (d) => `The page did not confirm mode "${d?.modeIntent || ''}" (${d?.reason || 'unconfirmed'}).${hiddenWindowNote(d)} No prompt was sent.`
  },
  fresh_chat_unavailable: { status: 409, detail: (d) => (d?.reason === 'draft_attachments' ? 'The new chat still held files from an earlier draft, and they could not be removed. No prompt was sent.' : 'The provider did not open an empty chat. No prompt was sent.') },
  attachment_input_missing: { status: 409, attachment: true, detail: () => 'No file input was found on the page. No prompt was sent.' },
  attachment_not_shown: { status: 409, attachment: true, detail: (d) => `The page did not show exactly the attached files as uploaded${d?.stage === 'before_send' ? ' when the prompt was ready to send' : ''}. No prompt was sent.` },
  prompt_sent_early: { status: 409, detail: () => 'The page sent part of the prompt before typing finished; the chat holds an incomplete prompt.' },
  send_refused: {
    status: 409,
    detail: (d) => `${d?.stage === 'after_send' ? 'The provider took the prompt, then refused it' : 'The provider refused the send'}${d?.notice ? `: "${d.notice}"` : ''}. No answer was produced.`
  },
  send_unconfirmed: {
    status: 409,
    detail: () => 'Send was clicked, but the page showed no new user turn or stop control in time. The prompt may have reached the provider.'
  },
  click_target_missing: { status: 409, detail: () => 'A control the run needed had no size on the page. No prompt was sent.' },
  answer_capture_failed: { status: 409, detail: () => 'The answer finished but could not be read from the page.' },
  provider_response_error: { status: 409, detail: () => 'The provider showed an error in place of an answer.' }
});

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function namedError(message, data = null) {
  const error = new Error(message);
  if (data) error.data = data;
  return error;
}

function letterCore(text) {
  return String(text || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

function clipText(value, max = 160) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// The same comparison the ChatGPT controller makes before send: exact for a
// textarea value, whitespace-folded for rendered rich text. Returns null when
// the composer holds the prompt, else the prompt_staging_failed detail.
export function compareStagedPrompt(expected, staged, { usesValue = false } = {}) {
  const normalize = usesValue
    ? (text) => String(text || '').replace(/\r\n?/g, '\n')
    : (text) => String(text || '').replace(/\s+/gu, ' ').trim();
  const want = normalize(expected);
  const got = normalize(staged);
  if (got === want) return null;
  let at = 0;
  while (at < want.length && want[at] === got[at]) at += 1;
  let line = 1;
  if (usesValue) {
    line = want.slice(0, at + 1).split('\n').length;
  } else {
    let start = 0;
    const lines = String(expected || '').split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const part = normalize(lines[i]);
      if (!part) continue;
      line = i + 1;
      if (at < start + part.length) break;
      start += part.length + 1;
    }
  }
  return {
    expectedChars: String(expected || '').length,
    stagedChars: String(staged || '').length,
    // Quote only the caller's prompt: the composer may hold a draft from elsewhere.
    firstDifference: { at, line, expected: want.slice(at, at + 60) },
    // Characters the composer holds after the complete prompt, else 0.
    trailingExtra: got.startsWith(want) ? got.length - want.length : 0
  };
}

// Each prompt line's letters and digits must appear in the user turn the site
// recorded (ADR 0014). Reports; never fails the run.
export function promptDeliveryFor(prompt, recorded) {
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
    firstMissingLine: missing.length ? clipText(missing[0].text) : null,
    firstMissingLineNumber: missing[0]?.lineNumber ?? null,
    lastMissingLineNumber: missing.at(-1)?.lineNumber ?? null,
    missingLines: missing.slice(0, 10).map(({ text }) => clipText(text))
  };
}

// What the run can say about its mode once the answer is in: unverified when
// the page's setting could not be read, and downgraded when the page shows a
// different model after the answer than it confirmed before Send.
export function modeVerificationFor({ mode, modeApplied, answerSettings }) {
  if (answerSettings?.unreadReason) {
    return { modeVerification: 'unverified', modeVerificationReason: answerSettings.unreadReason };
  }
  // Each adapter names the selection it made (Kimi's model, Gemini's picker
  // option); a model line the page rewrites, such as Gemini's quota notice,
  // is not a change of selection.
  const before = modeApplied?.shown?.selection ?? modeApplied?.shown?.model ?? null;
  const after = answerSettings?.selection ?? answerSettings?.model ?? null;
  if (mode && before && after && before !== after) {
    return {
      modeVerification: 'unverified',
      modeVerificationReason: 'mode_changed_after_send',
      degradedFrom: { modeIntent: mode.intent, shownBeforeSend: before, shownAfterAnswer: after }
    };
  }
  return {};
}

// The pixel size a saved image file declares in its header, for JPEG, PNG
// and WebP; null for any other file. Read from the saved bytes, never from
// the page, whose preview can be smaller than the file.
export function imagePixelSize(b) {
  if (b.length >= 24 && b.readUInt32BE(0) === 0x89504e47 && b.toString('latin1', 12, 16) === 'IHDR') {
    return { mime: 'image/png', width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  }
  if (b.length >= 30 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = b.toString('latin1', 12, 16);
    if (chunk === 'VP8 ') return { mime: 'image/webp', width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L') {
      const [b0, b1, b2, b3] = [b[21], b[22], b[23], b[24]];
      return { mime: 'image/webp', width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) };
    }
    if (chunk === 'VP8X') return { mime: 'image/webp', width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    return null;
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    // Walk the segments to the first start-of-frame marker, which holds the size.
    const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    let at = 2;
    while (at + 3 < b.length) {
      if (b[at] !== 0xff) return null;
      const marker = b[at + 1];
      if (marker === 0xff) { at += 1; continue; }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) { at += 2; continue; }
      if (startOfFrame.has(marker)) {
        if (at + 8 >= b.length) return null;
        return { mime: 'image/jpeg', width: b.readUInt16BE(at + 7), height: b.readUInt16BE(at + 5) };
      }
      at += 2 + b.readUInt16BE(at + 2);
    }
  }
  return null;
}

// Citation and panel sources are listed under the answer; inline links are
// already in its text. Returns the Markdown with that list appended.
export function appendSourcesSection(markdown, sources) {
  const listed = (sources || []).filter((source) => source.kinds.includes('citation') || source.kinds.includes('panel'));
  if (!listed.length) return markdown;
  const lines = listed.map((source) => (source.url
    ? `${source.index}. [${source.title || source.url}](${source.url})`
    : `${source.index}. ${source.title || source.file} (attached file)`));
  return `${markdown}\n\n## Sources\n\n${lines.join('\n')}`;
}

// Tool use is what the page showed of the model's searches and the pages it
// read, never its reasoning text. A step's kind is "search" when the adapter
// knows the step was a web search. Three states stay apart: "shown" with the
// steps in page order, "none" when the page showed no tool use, and "unread"
// with a reason when the adapter could not read it; "unread" never carries an
// empty list that would read as "none".
export function normalizeToolUse(read) {
  const text = (value) => (typeof value === 'string' && value.trim() ? value.replace(/\s+/g, ' ').trim() : null);
  if (read?.state === 'none') return { state: 'none', reason: null, steps: [] };
  if (read?.state !== 'shown') return { state: 'unread', reason: text(read?.reason) || 'tool_use_unread', steps: null };
  const steps = (Array.isArray(read.steps) ? read.steps : []).map((step) => ({
    tool: text(step?.tool) || 'unknown',
    title: text(step?.title),
    kind: text(step?.kind),
    count: Number.isFinite(step?.count) ? step.count : null,
    pages: (Array.isArray(step?.pages) ? step.pages : [])
      .filter((page) => text(page?.url))
      .map((page) => ({ url: text(page.url), title: text(page.title), site: text(page.site) }))
  }));
  if (!steps.length) return { state: 'unread', reason: 'tool_use_shown_without_steps', steps: null };
  return { state: 'shown', reason: null, steps };
}

// Counts over normalized tool use; unread tool use has no counts.
export function toolUseCounts({ state, reason, steps }) {
  if (!steps) return { state, reason, stepCount: null, searchCount: null, pageCount: null };
  return {
    state,
    reason,
    stepCount: steps.length,
    searchCount: steps.filter((step) => step.kind === 'search').length,
    pageCount: steps.reduce((sum, step) => sum + step.pages.length, 0)
  };
}

// The composer must show exactly the request's files, each one uploaded. A
// chip names a file by its full name; else by the file's stem with its
// extension shown as a word (Kimi and Gemini drop the extension from the name
// and show it apart); else by the stem alone, when no other expected file
// shares it; else by a name shortened in the middle. A name or stem counts
// only as a whole token, and longer names claim chips first, so report.pdf
// never takes the chip of q3-report.pdf. A chip is used for one file at most,
// and a chip no file claims is unexpected.
const TYPE_WORDS = new Set(Object.keys(MIME_BY_EXTENSION).map((ext) => ext.slice(1)));
const NAME_CHAR = 'a-z0-9_.\\-';

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchAttachments(expected, after) {
  const items = (Array.isArray(after?.items) ? after.items : []).map((item) => ({ ...item, text: String(item.text || '').toLowerCase() }));
  const used = new Set();
  const parts = (name) => {
    const lower = name.toLowerCase();
    const dot = lower.lastIndexOf('.');
    return dot > 0 ? { stem: lower.slice(0, dot), ext: lower.slice(dot + 1) } : { stem: lower, ext: '' };
  };
  const whole = (needle) => new RegExp(`(^|[^${NAME_CHAR}])${escapeRegExp(needle)}($|[^${NAME_CHAR}])`);
  const report = expected.map((file) => ({ ...file, matchedBy: null, pending: false }));
  const longestFirst = [...report].sort((a, b) => b.name.length - a.name.length);
  const claim = (entry, accept, how) => {
    if (entry.matchedBy) return;
    const index = items.findIndex((item, i) => !used.has(i) && accept(item.text));
    if (index === -1) return;
    used.add(index);
    entry.matchedBy = how;
    entry.pending = !!items[index].pending;
  };
  for (const entry of longestFirst) {
    const name = whole(entry.name.toLowerCase());
    claim(entry, (text) => name.test(text), 'name');
  }
  for (const entry of longestFirst) {
    const { stem, ext } = parts(entry.name);
    if (stem.length < 4 || !/^[a-z0-9]+$/.test(ext)) continue;
    const stemWord = whole(stem);
    claim(entry, (text) => stemWord.test(text) && text.split(/\s+/).includes(ext), 'stem-and-extension');
  }
  for (const entry of longestFirst) {
    const { stem } = parts(entry.name);
    if (stem.length < 4 || report.some((other) => other !== entry && parts(other.name).stem === stem)) continue;
    const stemWord = whole(stem);
    claim(entry, (text) => stemWord.test(text), 'stem');
  }
  // Gemini shortens a long name in the middle ("doc_02_ban..._statement").
  // Such a chip names a file only when its two ends fit that file's stem and
  // no other expected file's, and no other word in the chip names another
  // file type.
  const shortenedFits = (text, entry) => {
    const { stem, ext } = parts(entry.name);
    const tokens = text.split(/\s+/).filter(Boolean);
    return tokens.some((token, i) => {
      const cut = /^(.+?)(?:\.\.\.|…)(.+)$/.exec(token);
      if (!cut) return false;
      const [, head, tail] = cut;
      if (head.length + tail.length < 6 || !stem.startsWith(head) || !stem.endsWith(tail)) return false;
      if (tokens.some((other, j) => j !== i && TYPE_WORDS.has(other) && other !== ext)) return false;
      return !report.some((other) => other !== entry && parts(other.name).stem.startsWith(head) && parts(other.name).stem.endsWith(tail));
    });
  };
  for (const entry of longestFirst) claim(entry, (text) => shortenedFits(text, entry), 'shortened-name');
  const unexpected = items.filter((item, i) => !used.has(i)).map((item) => item.text);
  return {
    done: report.every((entry) => entry.matchedBy && !entry.pending) && !unexpected.length,
    report,
    unexpected,
    anyPending: items.some((item) => item.pending)
  };
}

// The image model as the page named it while drawing, or why it is unread.
function imageModelFields(imageModel) {
  return imageModel
    ? { imageModel, imageModelSource: 'answer-progress-label' }
    : { imageModel: null, imageModelSource: null, imageModelUnreadReason: 'not_shown' };
}

export class OneShotController {
  constructor({
    page,
    adapter,
    vendorId = null,
    vendorName = null,
    onBlocked = null,
    onUnblocked = null,
    timings = {}
  } = {}) {
    for (const hook of ['freshChatUrl', 'applyMode', 'readAnswerSettings']) {
      if (typeof adapter?.[hook] !== 'function') throw namedError('oneshot_adapter_invalid', { missing: hook });
    }
    if (!adapter.profile) throw namedError('oneshot_adapter_invalid', { missing: 'profile' });
    this.page = page;
    this.adapter = adapter;
    this.vendorId = vendorId || adapter.vendorId;
    this.vendorName = vendorName || adapter.vendorName || null;
    this.onBlocked = onBlocked;
    this.onUnblocked = onUnblocked;
    this.timings = Object.freeze({ ...DEFAULT_TIMINGS, ...timings });
    this.exclusiveTail = Promise.resolve();
    this.blocked = false;
    this.currentRun = null;
    const sel = (anchorId) => adapter.profile.selectorsFor(anchorId);
    this.selectors = Object.freeze({
      composer: sel('composer'),
      send: sel('send-button'),
      sendDisabled: sel('send-disabled'),
      stop: sel('stop-button'),
      fileInput: sel('file-input'),
      attachmentItem: sel('attachment-item'),
      attachmentArea: sel('attachment-area'),
      turnAttachmentItem: sel('turn-attachment-item'),
      attachmentPending: sel('attachment-pending'),
      attachmentError: sel('attachment-error'),
      userTurn: sel('user-turn'),
      assistantTurn: sel('assistant-turn'),
      answerBody: sel('answer-body'),
      answerExclude: sel('answer-exclude'),
      answerSkip: sel('answer-skip'),
      answerError: sel('answer-error'),
      codeLanguage: sel('code-language'),
      citation: sel('citation'),
      sourceItem: sel('source-item'),
      signedOut: sel('signed-out-marker'),
      termsGate: sel('terms-gate'),
      idle: sel('idle-signal'),
      notice: sel('blocking-notice'),
      sourcePanel: sel('source-panel'),
      imageOutput: sel('image-output'),
      imageOutputImg: sel('image-output-img'),
      imageDownload: sel('image-download')
    });
  }

  async #eval(fn, args = this.selectors) {
    return await this.page.evaluate(pageScript(fn, args));
  }

  // One page operation at a time, in arrival order; a failed one frees the next.
  runExclusive(fn) {
    const run = this.exclusiveTail.then(fn);
    this.exclusiveTail = run.catch(() => {});
    return run;
  }

  async navigate(url) {
    let timer = null;
    const deadline = new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(namedError('timeout_waiting_for_navigation', { timeoutMs: this.timings.navigationMs })),
        this.timings.navigationMs
      );
    });
    try {
      await Promise.race([Promise.resolve().then(() => this.page.navigate(url)), deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async getUrl() {
    return await this.page.getUrl();
  }

  async readPageText({ maxChars = 200_000 } = {}) {
    const cap = Math.max(0, Math.floor(Number(maxChars) || 0));
    const result = await this.#eval(readPageText, { maxChars: cap });
    const text = String(result?.text || '');
    const totalChars = Number.isFinite(Number(result?.totalChars)) ? Number(result.totalChars) : text.length;
    return { text, truncated: totalChars > cap, totalChars };
  }

  async detectChallenge() {
    const state = await this.#eval(readPageState);
    // A page the adapter names by URL as a challenge (Google's rate check) is
    // blocked whatever language its text is in.
    const blockedUrl = (this.adapter.blockedUrls || []).some((pattern) => pattern.test(String(state.url || '')));
    const kind = state.captcha || state.verifyText || blockedUrl
      ? 'captcha'
      : state.signedOut || state.authInput
        ? 'login'
        : state.termsGate
          ? 'ui'
          : null;
    return {
      url: state.url,
      readyState: state.readyState,
      visibility: state.visibility,
      blocked: !!kind,
      promptVisible: state.composerVisible && !kind,
      kind,
      turns: { user: state.userTurns, assistant: state.assistantTurns },
      indicators: {
        captcha: state.captcha,
        verifyText: state.verifyText,
        blockedUrl,
        signedOut: state.signedOut,
        authInput: state.authInput,
        termsGate: state.termsGate,
        rawPromptVisible: state.composerVisible
      }
    };
  }

  // Waits until the composer shows with no sign-in wall, terms gate or
  // challenge in front of it. A blocked page puts the tab in needs-attention.
  async ensureReady({ timeoutMs = 10 * 60_000 } = {}) {
    await this.#emitProgress({ phase: 'waiting_for_ready', blocked: false, blockedKind: null, blockedTitle: null });
    const start = Date.now();
    let last = null;
    while (Date.now() - start < timeoutMs) {
      this.#throwIfStopRequested();
      last = await this.detectChallenge().catch(() => null);
      if (last?.promptVisible) {
        await this.#exitBlockedStateIfNeeded();
        return last;
      }
      if (last?.blocked) {
        await this.#enterBlockedState(last);
      } else if (!this.blocked && Date.now() - start > this.timings.uiCheckMs && last?.readyState === 'complete') {
        await this.#enterBlockedState({ ...last, blocked: true, kind: 'ui' });
      }
      await sleep(this.timings.pollMs);
    }
    throw namedError('timeout_waiting_for_prompt', last);
  }

  async requestStop({ reason = 'user_stop' } = {}) {
    if (this.currentRun) {
      this.currentRun.requested = true;
      this.currentRun.requestedAt = Date.now();
      this.currentRun.reason = reason || 'user_stop';
    }
    const clicked = await this.#eval((a, h) => {
      const stop = h.first(a.stop);
      if (!stop) return false;
      stop.click();
      return true;
    }).catch(() => false);
    return { ok: true, requested: !!this.currentRun || !!clicked, clicked: !!clicked };
  }

  async query({
    prompt,
    attachments = [],
    timeoutMs = 10 * 60_000,
    onProgress = null,
    recordSubmission = null,
    modeIntent = null,
    modelIntent = null,
    imageGeneration = false,
    // Where an image run saves the full-size images it downloads.
    imageOutDir = null,
    maxImages = 6,
    recipient = undefined
  } = {}) {
    if (recipient?.kind && recipient.kind !== 'chat') throw new Error('recipient_conflict');
    if (typeof prompt !== 'string' || !prompt.trim()) throw new Error('missing_prompt');
    if (prompt.length > 200_000) throw new Error('prompt_too_large');
    if (imageGeneration && !adapterGeneratesImages(this.adapter)) {
      throw namedError('image_generation_unsupported', { vendorId: this.vendorId });
    }
    if (imageGeneration && !String(imageOutDir || '').trim()) throw namedError('image_output_dir_missing');
    if (modelIntent) {
      throw namedError('model_intent_unsupported', {
        modelIntent,
        reason: `${this.vendorName || this.vendorId} takes modeIntent only.`
      });
    }
    // An intent the adapter does not know fails here, before any page work.
    const mode = this.#resolveModeIntent(modeIntent);
    const run = { kind: 'query', requested: false, requestedAt: null, reason: null, onProgress, sendClicked: false, pageNotices: [], ...freshRunAttempt('navigate', recordSubmission) };
    this.currentRun = run;
    let sent = false;
    try {
      const freshChat = await this.#openFreshChat({ timeoutMs });
      run.step = 'mode';
      const modeApplied = mode ? await this.#applyMode(mode) : null;
      const imageTool = imageGeneration ? await this.#enableImageTool() : null;
      run.step = 'send';
      const attachmentReport = await this.#attachFiles(attachments);
      // Uploading files must not have turned the tool off before typing starts.
      if (imageTool) await this.#confirmImageTool('before_typing');
      const baseline = await this.#eval(readTurns);
      const typing = await this.#typePrompt(prompt, baseline);
      const sendDebug = await this.#clickSend(baseline, { prompt, modeApplied, attachmentReport, imageTool });
      sent = true;
      run.step = 'wait';
      const waited = await this.#waitForAnswer({ baseline, timeoutMs, image: !!imageTool });
      run.step = 'capture';
      // An image run saves its images first, while the page still shows them.
      const saved = imageTool ? await this.#downloadImages({ outDir: imageOutDir, maxImages, shown: waited.imageCount }) : null;
      // Opening citation cards only adds sources; a failure there must not
      // cost the finished answer. An image answer has none to open.
      const captureNotes = imageTool ? null : await this.#prepareCapture();
      // An image answer can hold words beside its images, and often has none.
      const capture = imageTool ? await this.#eval(captureAnswer).catch(() => null) : await this.#eval(captureAnswer);
      const markdown = capture?.found ? String(capture.markdown || '').trim() : '';
      if (!imageTool && !markdown) {
        throw namedError('answer_capture_failed', { reason: capture?.reason || 'answer_empty' });
      }
      const toolUse = await this.#readToolUse();
      const promptDelivery = await this.#readPromptDelivery(prompt);
      const attachmentDelivery = await this.#readAttachmentDelivery(attachmentReport);
      const answerSettings = { ...(await this.#readAnswerSettings()), ...(imageTool ? imageModelFields(waited.imageModel) : {}) };
      const conversationUrl = await this.getUrl().catch(() => null);
      const verification = modeVerificationFor({ mode, modeApplied, answerSettings });
      await this.#emitProgress({ phase: 'answer_captured' });
      // Angle brackets keep a path with spaces one Markdown link destination.
      const imageLines = (saved?.images || []).map((image) => `![${image.name}](<${image.path}>)`).join('\n');
      return {
        text: imageTool ? [markdown, imageLines].filter(Boolean).join('\n\n') : appendSourcesSection(capture.markdown, capture.sources),
        meta: {
          oneShot: true,
          vendorId: this.vendorId,
          completionEvidence: completionEvidenceFor(imageTool ? 'image-output' : 'assistant-node'),
          conversationUrl,
          freshChatUrl: freshChat.url,
          plainText: capture?.found ? String(capture.text || '') : '',
          sources: capture?.found && Array.isArray(capture.sources) ? capture.sources : [],
          toolUse,
          ...(saved ? { images: saved.images, imagesShown: saved.imagesShown, imageTool } : {}),
          requestedModeIntent: mode?.intent || null,
          modeApplied,
          answerSettings,
          ...verification,
          attachments: attachmentReport,
          promptDelivery,
          attachmentDelivery,
          ...(freshChat.draftAttachmentsRemoved.length ? { draftAttachmentsRemoved: freshChat.draftAttachmentsRemoved } : {}),
          ...(run.pageNotices.length ? { pageNotices: run.pageNotices } : {}),
          sendDebug: { ...sendDebug, typingAttempts: typing.attempts, ...(typing.trimmedTrailingChars ? { trimmedTrailingChars: typing.trimmedTrailingChars } : {}) },
          ...(captureNotes ? { captureNotes } : {}),
          profileContractVersion: this.adapter.profile.contractVersion
        }
      };
    } catch (error) {
      // Once Send is clicked the provider may hold the prompt; the record must
      // say where, and which notices the page showed.
      if ((sent || run.sendClicked) && error && typeof error === 'object') {
        const conversationUrl = await this.getUrl().catch(() => null);
        error.data = { ...(error.data || {}), conversationUrl: error.data?.conversationUrl || conversationUrl };
      }
      // A hidden window takes no clicks on the Chrome backend (Chrome
      // 158.0.8127.108, 2026-12-09), so a menu that never opened before Send
      // is most likely that.
      if (!run.sendClicked && run.pageVisibility === 'hidden' && error && typeof error === 'object') {
        error.data = { ...(error.data || {}), pageVisibility: 'hidden' };
      }
      if (run.pageNotices.length && error && typeof error === 'object') {
        error.data = { ...(error.data || {}), pageNotices: run.pageNotices };
      }
      throw stampRunFailure(error, run);
    } finally {
      if (this.currentRun === run) this.currentRun = null;
    }
  }

  #resolveModeIntent(modeIntent) {
    const requested = typeof modeIntent === 'string' ? modeIntent.trim() : '';
    // "none" leaves the page's selection as it is, as it does for ChatGPT.
    if (!requested || requested.toLowerCase() === 'none') return null;
    const key = requested.toLowerCase();
    // Own properties only: "constructor" must not resolve through the prototype.
    const definition = Object.hasOwn(this.adapter.modeIntents || {}, key) ? this.adapter.modeIntents[key] : null;
    if (!definition) {
      throw namedError('mode_intent_unsupported', {
        vendorId: this.vendorId,
        modeIntent: requested,
        supported: Object.keys(this.adapter.modeIntents || {})
      });
    }
    return { intent: key, ...definition };
  }

  async #openFreshChat({ timeoutMs }) {
    await this.#emitProgress({ phase: 'opening_fresh_chat' });
    const currentUrl = await this.getUrl().catch(() => '');
    const url = this.adapter.freshChatUrl(currentUrl);
    await this.navigate(url);
    const ready = await this.ensureReady({ timeoutMs });
    if (this.currentRun) this.currentRun.pageVisibility = ready.visibility;
    if (ready.turns.user || ready.turns.assistant) {
      throw namedError('fresh_chat_unavailable', {
        requestedUrl: url,
        servedUrl: ready.url,
        userTurns: ready.turns.user,
        assistantTurns: ready.turns.assistant
      });
    }
    // A refused send can leave its files in the composer as a draft that the
    // next chat shows again (Kimi did on 2026-11-18), so a fresh chat must
    // start with no attachments: the adapter may remove them, else the run stops.
    let draft = await this.#eval(readAttachments);
    const before = draft.items.map((item) => item.text);
    if (draft.items.length && typeof this.adapter.clearDraftAttachments === 'function') {
      await this.adapter.clearDraftAttachments(this.#adapterContext());
      draft = await this.#eval(readAttachments);
    }
    if (draft.items.length) {
      throw namedError('fresh_chat_unavailable', {
        requestedUrl: url,
        servedUrl: ready.url,
        reason: 'draft_attachments',
        draftAttachments: draft.items.map((item) => item.text)
      });
    }
    return { url: ready.url, draftAttachmentsRemoved: before };
  }

  // Selecting a mode must be confirmed on the page before the composer is
  // touched; anything short of that fails the run without sending, the rule
  // ADR 0005 set for ChatGPT's modelIntent.
  async #applyMode(mode) {
    this.#throwIfStopRequested();
    await this.#emitProgress({ phase: 'applying_mode', modeIntent: mode.intent });
    let applied;
    try {
      applied = await this.adapter.applyMode(this.#adapterContext(), mode);
    } catch (error) {
      if (error?.message === 'query_aborted') throw error;
      throw namedError('mode_intent_unavailable', {
        vendorId: this.vendorId,
        modeIntent: mode.intent,
        reason: error?.data?.reason || error?.message || 'mode_selection_failed',
        shown: error?.data?.shown || null,
        options: error?.data?.options || null
      });
    }
    if (!applied?.confirmed) {
      throw namedError('mode_intent_unavailable', {
        vendorId: this.vendorId,
        modeIntent: mode.intent,
        reason: 'selection_not_confirmed',
        shown: applied?.shown || null
      });
    }
    await this.#emitProgress({ phase: 'mode_intent_confirmed', modeIntent: mode.intent });
    return { intent: mode.intent, shown: applied.shown || null, label: applied.label ?? null };
  }

  // The image tool must show as on before the composer is touched; it is read
  // again before typing and just before Send.
  async #enableImageTool() {
    this.#throwIfStopRequested();
    await this.#emitProgress({ phase: 'enabling_image_tool' });
    let applied;
    try {
      applied = await this.adapter.enableImageTool(this.#adapterContext());
    } catch (error) {
      if (error?.message === 'query_aborted') throw error;
      throw namedError(error?.message === 'image_tool_not_found' ? 'image_tool_not_found' : 'image_tool_not_confirmed', {
        vendorId: this.vendorId,
        stage: 'enable',
        reason: error?.data?.reason || error?.message || null,
        ...(error?.data?.items ? { items: error.data.items } : {}),
        shown: error?.data?.shown || null
      });
    }
    if (!applied?.on) {
      throw namedError('image_tool_not_confirmed', { vendorId: this.vendorId, stage: 'enable', shown: applied?.shown || null });
    }
    await this.#emitProgress({ phase: 'image_tool_confirmed' });
    return { shown: applied.shown || null };
  }

  async #confirmImageTool(stage) {
    this.#throwIfStopRequested();
    const now = await this.adapter.readImageTool(this.#adapterContext()).catch(() => null);
    if (!now?.on) throw namedError('image_tool_not_confirmed', { vendorId: this.vendorId, stage, shown: now?.shown || null });
  }

  async #attachFiles(files) {
    if (!Array.isArray(files) || !files.length) return [];
    await this.#emitProgress({ phase: 'uploading_files' });
    const filePaths = files.map((file) => path.resolve(String(file)));
    let totalBytes = 0;
    for (const filePath of filePaths) {
      const stat = await fs.stat(filePath).catch((error) => {
        throw namedError('attachment_unreadable', { file: path.basename(filePath), code: error?.code || null });
      });
      totalBytes += stat.size;
    }
    if (totalBytes > MAX_ATTACHMENT_BYTES) throw namedError('attachment_too_large', { maxBytes: MAX_ATTACHMENT_BYTES, totalBytes });
    const prepared = [];
    for (const filePath of filePaths) {
      const bytes = await fs.readFile(filePath).catch((error) => {
        throw namedError('attachment_unreadable', { file: path.basename(filePath), code: error?.code || null });
      });
      prepared.push({
        name: path.basename(filePath),
        mime: MIME_BY_EXTENSION[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
        data: bytes.toString('base64'),
        bytes: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex')
      });
    }
    const expected = prepared.map(({ name, bytes, sha256 }) => ({ name, bytes, sha256 }));
    // An adapter may open a menu to make the input exist; it returns how to close it.
    const revealed = typeof this.adapter.revealFileInput === 'function'
      ? await this.adapter.revealFileInput(this.#adapterContext())
      : null;
    let injected = await this.#eval(injectFiles, { ...this.selectors, files: prepared.map(({ name, mime, data }) => ({ name, mime, data })) });
    if (!injected?.ok && injected?.reason === 'file_input_single') {
      for (const file of prepared) {
        injected = await this.#eval(injectFiles, { ...this.selectors, files: [{ name: file.name, mime: file.mime, data: file.data }] });
        if (!injected?.ok) break;
      }
    }
    await revealed?.close?.();
    if (!injected?.ok) {
      throw namedError('attachment_input_missing', { reason: injected?.reason || 'file_input_not_found', files: expected.map((item) => item.name) });
    }
    const start = Date.now();
    let after = null;
    let match = null;
    while (Date.now() - start < this.timings.uploadMs) {
      this.#throwIfStopRequested();
      await sleep(this.timings.pollMs);
      after = await this.#eval(readAttachments);
      const providerErrors = [
        ...(after?.errorTexts || []),
        ...(after?.items || []).filter((item) => item.error).map((item) => item.text)
      ].filter(Boolean);
      if (providerErrors.length) {
        throw namedError('attachment_upload_failed', {
          reason: 'provider_error',
          detail: clipText(providerErrors[0], 200),
          files: expected.map((item) => item.name)
        });
      }
      match = matchAttachments(expected, after);
      if (match.done) {
        await this.#emitProgress({ attachmentDebug: { stage: 'uploaded', files: match.report.map((item) => item.name) } });
        return match.report.map(({ name, bytes, sha256, matchedBy }) => ({ name, bytes, sha256, matchedBy }));
      }
    }
    if (match?.anyPending) {
      throw namedError('attachment_upload_stalled', {
        pendingText: clipText((after?.items || []).filter((item) => item.pending).map((item) => item.text).join(' | '), 200)
      });
    }
    throw namedError('attachment_not_shown', {
      expected: expected.map((item) => item.name),
      shown: (after?.items || []).map((item) => item.text),
      unexpected: match?.unexpected || []
    });
  }

  async #typePrompt(prompt, baseline) {
    this.#throwIfStopRequested();
    await this.#emitProgress({ phase: 'typing_prompt' });
    const composer = await this.#eval(readComposer);
    if (!composer?.found) throw namedError('prompt_focus_failed', { reason: 'composer_not_found' });
    await this.#clickRect(composer.rect);
    const focus = await this.#eval(focusComposer);
    if (!focus?.found) throw namedError('prompt_focus_failed', { reason: 'composer_not_found' });
    // Kimi's composer twice held the complete prompt followed by one more copy
    // of its last character (2026-11-18), in one run on both attempts; text
    // inserted through DevTools never did. Extra text after a complete prompt
    // is deleted from the end; any other mismatch gets one retype. The
    // comparison stays the gate: a mismatch left after both fails before Send.
    let mismatch = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      // Clearing removes a draft's text before the first attempt and the
      // mistyped prompt before the second.
      await this.page.sendKey('A', { modifiers: [process.platform === 'darwin' ? 'meta' : 'control'] });
      await this.page.sendKey('Backspace');
      const lines = prompt.split('\n');
      for (let i = 0; i < lines.length; i += 1) {
        this.#throwIfStopRequested();
        if (lines[i]) await this.page.insertText(lines[i]);
        if (i < lines.length - 1) {
          // Shift+Return is meant to add a line, but a page can send on it.
          await recordSendGesture(this.currentRun);
          this.#throwIfStopRequested();
          await this.page.sendKey('Return', { modifiers: ['shift'] });
        }
      }
      // Shift+Return must add a line, never send; a user turn that appeared
      // while typing means part of the prompt went out.
      const afterTyping = await this.#eval(readTurns);
      if (afterTyping.userTurns > baseline.userTurns) {
        // A new user turn is the same proof a send gets: the provider holds
        // (part of) the prompt.
        recordSendAcknowledged(this.currentRun);
        throw namedError('prompt_sent_early', { userTurns: afterTyping.userTurns, conversationUrl: await this.getUrl().catch(() => null) });
      }
      const staged = await this.#eval(readComposer);
      if (!staged?.found) throw namedError('missing_staged_prompt', { reason: 'composer_not_found' });
      mismatch = compareStagedPrompt(prompt, staged.text, { usesValue: staged.usesValue });
      if (!mismatch) return { attempts: attempt };
      if (mismatch.trailingExtra > 0) {
        const trimmed = mismatch.trailingExtra;
        for (let i = 0; i < trimmed; i += 1) await this.page.sendKey('Backspace');
        const retrimmed = await this.#eval(readComposer);
        mismatch = compareStagedPrompt(prompt, retrimmed?.text, { usesValue: retrimmed?.usesValue });
        if (!mismatch) return { attempts: attempt, trimmedTrailingChars: trimmed };
      }
    }
    throw namedError('prompt_staging_failed', mismatch);
  }

  // Run after the wait for Send to enable, right before the click: a site can
  // keep Send disabled for a minute while it reads the files (Kimi did), and
  // the composer, the picker or a chip can change in that time.
  async #recheckBeforeSend({ prompt, modeApplied, attachmentReport, imageTool = null }) {
    if (imageTool) await this.#confirmImageTool('before_send');
    const staged = await this.#eval(readComposer);
    const mismatch = compareStagedPrompt(prompt, staged?.text, { usesValue: staged?.usesValue });
    if (mismatch) throw namedError('prompt_staging_failed', { ...mismatch, stage: 'before_send' });
    if (modeApplied?.label != null && typeof this.adapter.readModeLabel === 'function') {
      const label = await this.adapter.readModeLabel(this.#adapterContext()).catch(() => null);
      if (label !== modeApplied.label) {
        throw namedError('mode_intent_unavailable', {
          vendorId: this.vendorId,
          modeIntent: modeApplied.intent,
          reason: 'mode_changed_before_send',
          shown: { label }
        });
      }
    }
    const shown = await this.#eval(readAttachments);
    const failed = (shown?.items || []).filter((item) => item.error).map((item) => item.text);
    if (failed.length || shown?.errorTexts?.length) {
      throw namedError('attachment_upload_failed', {
        reason: 'provider_error',
        stage: 'before_send',
        detail: clipText(failed[0] || shown.errorTexts[0], 200),
        files: attachmentReport.map((item) => item.name)
      });
    }
    const match = matchAttachments(attachmentReport, shown);
    if (!match.done) {
      throw namedError('attachment_not_shown', {
        stage: 'before_send',
        expected: attachmentReport.map((item) => item.name),
        missing: match.report.filter((item) => !item.matchedBy || item.pending).map((item) => item.name),
        unexpected: match.unexpected
      });
    }
  }

  async #prepareCapture() {
    if (typeof this.adapter.prepareCapture !== 'function') return null;
    try {
      return await this.adapter.prepareCapture(this.#adapterContext());
    } catch (error) {
      if (error?.message === 'query_aborted') throw error;
      return { failed: true, sourcesComplete: false, reason: error?.message || 'prepare_capture_failed' };
    }
  }

  async #clickSend(baseline, recheck) {
    this.#throwIfStopRequested();
    await this.#emitProgress({ phase: 'sending' });
    const start = Date.now();
    let send = await this.#eval(readSendButton);
    while ((!send?.found || !send.enabled) && Date.now() - start < this.timings.sendEnableMs) {
      await sleep(this.timings.pollMs);
      send = await this.#eval(readSendButton);
    }
    if (!send?.found || !send.enabled) {
      throw namedError('send_not_triggered', { sendDebug: { found: !!send?.found, enabled: !!send?.enabled, clicked: false } });
    }
    await this.#recheckBeforeSend(recheck);
    this.#throwIfStopRequested();
    await recordSendGesture(this.currentRun);
    this.#throwIfStopRequested();
    // Read after the write, so the click lands where Send is now.
    send = await this.#eval(readSendButton);
    if (!send?.found || !send.enabled) {
      throw namedError('send_not_triggered', { sendDebug: { found: !!send?.found, enabled: !!send?.enabled, clicked: false } });
    }
    await this.#clickRect(send.rect);
    if (this.currentRun) this.currentRun.sendClicked = true;
    const ackStart = Date.now();
    while (Date.now() - ackStart < this.timings.sendAckMs) {
      await sleep(this.timings.pollMs);
      // Only a new user turn or a stop control proves the send; a composer can
      // empty for a moment and refill when the provider refuses (Kimi did).
      const turns = await this.#eval(readTurns);
      if (turns.userTurns > baseline.userTurns || turns.stopVisible) {
        recordSendAcknowledged(this.currentRun);
        return { acknowledgedBy: turns.userTurns > baseline.userTurns ? 'user_turn' : 'stop_control' };
      }
      if (this.#isRefusal(turns.notice)) throw namedError('send_refused', { notice: turns.notice, stage: 'at_send' });
    }
    throw namedError('send_unconfirmed', { sendDebug: { found: true, enabled: true, clicked: true }, waitedMs: this.timings.sendAckMs });
  }

  // Complete only on an assistant node that did not exist before send, whose
  // answer text is not a progress label and has stopped changing for
  // stableMs, with no stop control showing, the turn's idle signal showing,
  // and no provider error in the turn. A missing stop control alone is not
  // proof the answer is done: a search pause can look like that.
  //
  // An image run (image) finishes instead on a new turn whose every generated
  // image has loaded and shows its full-size control, under the same rules
  // for the stop control, idle signal and stable window. A finished new turn
  // with text and no image is a refusal or a question back: it fails as
  // image_not_generated and keeps the text. The page shows a stop control and
  // a full-size control before the image has loaded (Gemini, 2026-12-09).
  async #waitForAnswer({ baseline, timeoutMs, image = false }) {
    await this.#emitProgress({ phase: 'waiting_for_response' });
    const start = Date.now();
    const hardMs = Math.max(timeoutMs, this.timings.hardResponseMs);
    let lastText = null;
    let stableSince = null;
    let last = null;
    let pastDeadline = false;
    let imageModel = null;
    // The last read that showed the provider working (a stop control).
    let lastWorkAt = start;
    while (Date.now() - start < hardMs) {
      this.#throwIfStopRequested();
      await sleep(this.timings.pollMs);
      // The turn's whole text is read only until it names the image model.
      last = await this.#eval(readTurns, image ? { ...this.selectors, withImages: true, withTurnText: !imageModel } : this.selectors);
      if (last.stopVisible) lastWorkAt = Date.now();
      const answer = last.lastAssistant;
      // A fresh chat has no assistant turn before send, so a new turn is one
      // more than the baseline count (ADR 0009's rule, without message ids).
      const isNew = !!answer && last.assistantTurns > baseline.assistantTurns;
      const text = String(answer?.answerText || '');
      // The page names the image model only while it draws (Gemini's "Creating
      // your image with …" line), so it is read on the polls of the new turn.
      if (image && isNew && answer.turnText) imageModel = this.adapter.imageModelFromTurnText?.(answer.turnText) || null;
      const images = image && isNew && Array.isArray(answer.images) ? answer.images : [];
      // Kimi took a prompt, opened a chat, then showed its capacity notice and
      // went back to an empty page (2026-11-18): no answer will come.
      if (this.#isRefusal(last.notice) && !(isNew && text.trim())) {
        throw namedError('send_refused', { notice: last.notice, stage: 'after_send' });
      }
      const pastSoftDeadline = Date.now() - start >= timeoutMs;
      if (pastSoftDeadline && !pastDeadline) {
        pastDeadline = true;
        await this.#emitProgress({ phase: 'waiting_past_deadline', softDeadlineMs: timeoutMs, hardDeadlineMs: hardMs, idleSettleMs: this.timings.idleSettleMs });
      }
      // A progress label or empty text is never a finished answer.
      const finished = isNew && !last.stopVisible && answer.idle && (images.length
        ? images.every((item) => item.loaded && item.download)
        : !this.#isProgressOnly(text));
      // What must hold still: the images' count, sizes and controls, else the text.
      const signature = images.length ? JSON.stringify(images) : text;
      if (!finished) {
        lastText = null;
        stableSince = null;
      } else if (signature !== lastText) {
        lastText = signature;
        stableSince = Date.now();
      } else if (Date.now() - stableSince >= this.timings.stableMs) {
        if (answer.error) {
          throw namedError('provider_response_error', { preview: clipText(text, 180) });
        }
        if (image && !images.length) {
          throw namedError('image_not_generated', { preview: clipText(text, 180), answerText: text.slice(0, 4000), imageModel });
        }
        return { imageModel, imageCount: images.length };
      }
      // Past the soft deadline only a showing stop control holds the run to
      // the ceiling. A finished turn gets a settle window measured from the
      // later of the deadline and the last read that showed work, so an agent
      // that works past the deadline and then finishes still has time to
      // settle (Kimi's K2.8 Preview worked for more than 30 minutes).
      if (pastSoftDeadline && !last.stopVisible) {
        const settleFrom = Math.max(start + timeoutMs, lastWorkAt);
        if (!finished || Date.now() - settleFrom >= this.timings.idleSettleMs) break;
      }
    }
    throw namedError('timeout_waiting_for_response', {
      softDeadlineMs: timeoutMs,
      waitedMs: Date.now() - start,
      assistantTurns: last?.assistantTurns ?? null,
      stopVisible: last?.stopVisible ?? null,
      idleVisible: last?.lastAssistant?.idle ?? null,
      answerChars: String(last?.lastAssistant?.answerText || '').length,
      ...(image ? { images: last?.lastAssistant?.images || [], imageModel } : {})
    });
  }

  // Saves each generated image of the finished answer through the page's own
  // full-size download, then reads its pixel size from the saved bytes.
  async #downloadImages({ outDir, maxImages, shown }) {
    await this.#emitProgress({ phase: 'saving_images' });
    const limit = Math.max(1, Math.floor(Number(maxImages) || 6));
    const saved = [];
    const fail = (reason, extra = {}) => namedError('image_download_failed', {
      reason,
      limitMs: this.timings.imageDownloadMs,
      imagesShown: shown,
      savedImages: saved.map((item) => item.name),
      ...extra
    });
    if (!shown) throw fail('image_missing');
    if (typeof this.page.beginDownloadCapture !== 'function') throw fail('capture_unavailable');
    await fs.mkdir(outDir, { recursive: true });
    for (let index = 0; index < Math.min(shown, limit); index += 1) {
      this.#throwIfStopRequested();
      const capture = this.page.beginDownloadCapture({ timeoutMs: this.timings.imageDownloadMs, outDir, maxBytes: MAX_IMAGE_BYTES });
      if (!(await capture.ready)) {
        throw fail((await capture.outcome)?.status === 'busy' ? 'capture_busy' : 'capture_unavailable', { index });
      }
      let outcome;
      let downloadMs;
      // An open capture holds the browser's download folder, which other tabs
      // wait for: a step that throws must not leave it open.
      try {
        const usable = (value) => value?.found && value.rect?.w > 0 && value.rect?.h > 0;
        let target = await this.#eval(locateImageDownload, { ...this.selectors, index });
        // A site can give the control its size only while the image is hovered.
        if (!usable(target) && target?.image) {
          await this.#hoverRect(target.image);
          await sleep(Math.min(300, this.timings.menuMs));
          target = await this.#eval(locateImageDownload, { ...this.selectors, index });
        }
        if (!usable(target)) throw fail('download_control_missing', { index });
        const clickedAt = Date.now();
        await this.#clickRect(target.rect);
        outcome = await capture.outcome;
        downloadMs = Date.now() - clickedAt;
      } finally {
        if (!outcome) {
          capture.cancel?.();
          await capture.outcome;
        }
      }
      if (outcome?.status !== 'completed' || !outcome.path) throw fail(outcome?.status || 'unavailable', { index, waitedMs: downloadMs });
      const bytes = await fs.readFile(outcome.path);
      const size = imagePixelSize(bytes);
      if (!size) throw fail('not_an_image', { index, name: path.basename(outcome.path) });
      saved.push({
        path: outcome.path,
        name: path.basename(outcome.path),
        mime: size.mime,
        bytes: bytes.length,
        sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
        width: size.width,
        height: size.height,
        downloadMs
      });
    }
    return { images: saved, imagesShown: shown };
  }

  // Only a notice the adapter names as a refusal ends a run; any other notice
  // (an offer, a survey) is recorded and the run goes on.
  #isRefusal(notice) {
    if (!notice) return false;
    if ((this.adapter.refusalNotices || []).some((pattern) => pattern.test(notice))) return true;
    const notes = this.currentRun?.pageNotices;
    if (notes && !notes.includes(notice) && notes.length < 10) notes.push(notice);
    return false;
  }

  #isProgressOnly(text) {
    const normalized = String(text || '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/[.…]+$/u, '');
    if (!normalized) return true;
    return (this.adapter.progressLabels || []).includes(normalized);
  }

  async #readPromptDelivery(prompt) {
    let timer = null;
    const recorded = await Promise.race([
      this.#eval(readLastUserText).catch(() => null),
      new Promise((resolve) => { timer = setTimeout(() => resolve(null), this.timings.promptDeliveryMs); })
    ]).finally(() => clearTimeout(timer));
    return promptDeliveryFor(prompt, recorded);
  }

  // The files the site shows in the recorded user turn, matched against the
  // request. A report like prompt delivery: a turn whose file cards the
  // profile cannot find is "not checked", never "missing".
  async #readAttachmentDelivery(attachmentReport) {
    if (!attachmentReport.length) return { checked: false, reason: 'no_attachments' };
    if (!this.selectors.turnAttachmentItem.length) return { checked: false, reason: 'profile_has_no_turn_files' };
    const shown = await this.#eval(readLastUserAttachments).catch(() => null);
    if (!shown?.items?.length) return { checked: false, reason: 'no_file_cards_in_turn' };
    const match = matchAttachments(attachmentReport, shown);
    return {
      checked: true,
      complete: match.done,
      missing: match.report.filter((item) => !item.matchedBy).map((item) => item.name),
      unexpected: match.unexpected
    };
  }

  // Read after the answer is captured, so opening tool-use expanders cannot
  // change the answer text.
  async #readToolUse() {
    if (typeof this.adapter.readToolUse !== 'function') {
      return normalizeToolUse({ state: 'unread', reason: 'adapter_has_no_tool_use_reader' });
    }
    try {
      return normalizeToolUse(await this.adapter.readToolUse(this.#adapterContext()));
    } catch (error) {
      if (error?.message === 'query_aborted') throw error;
      return normalizeToolUse({ state: 'unread', reason: error?.message || 'tool_use_read_failed' });
    }
  }

  // What the page shows as the model and mode once the answer is in. The
  // reading never comes from the request; an unreadable page says why.
  async #readAnswerSettings() {
    try {
      const shown = await this.adapter.readAnswerSettings(this.#adapterContext());
      const model = typeof shown?.model === 'string' && shown.model.trim() ? shown.model.trim() : null;
      const mode = typeof shown?.mode === 'string' && shown.mode.trim() ? shown.mode.trim() : null;
      return {
        model,
        mode,
        ...(typeof shown?.selection === 'string' && shown.selection.trim() ? { selection: shown.selection.trim() } : {}),
        source: shown?.source || null,
        unreadReason: model || mode ? null : shown?.unreadReason || 'not_shown'
      };
    } catch (error) {
      return { model: null, mode: null, source: null, unreadReason: error?.message || 'read_failed' };
    }
  }

  #adapterContext() {
    return {
      evaluate: async (fn, args) => await this.#eval(fn, args),
      selectorsFor: (anchorId) => this.adapter.profile.selectorsFor(anchorId),
      click: async (rect) => await this.#clickRect(rect),
      pressKey: async (key, options) => await this.page.sendKey(key, options),
      hover: async (rect) => await this.#hoverRect(rect),
      // Reads until accept() holds or timeoutMs passes; returns the last reading.
      waitFor: async (read, accept, timeoutMs = this.timings.menuMs) => {
        const start = Date.now();
        let value = await read();
        while (!accept(value) && Date.now() - start < timeoutMs) {
          this.#throwIfStopRequested();
          await sleep(Math.min(250, this.timings.pollMs));
          value = await read();
        }
        return value;
      },
      closeMenus: async () => {
        await this.page.sendKey('Escape');
        await sleep(Math.min(150, this.timings.menuMs));
      },
      sleep,
      timings: this.timings,
      throwIfStopRequested: () => this.#throwIfStopRequested(),
      getUrl: async () => await this.getUrl()
    };
  }

  async #hoverRect(rect) {
    await this.page.moveMouse(Math.floor(rect.x + rect.w / 2), Math.floor(rect.y + rect.h / 2));
  }

  async #clickRect(rect) {
    if (!rect || !(rect.w > 0) || !(rect.h > 0)) throw namedError('click_target_missing', { rect: rect || null });
    const x = Math.floor(rect.x + rect.w / 2);
    const y = Math.floor(rect.y + rect.h / 2);
    await this.#hoverRect(rect);
    await this.page.mouseDown(x, y, { button: 'left', clickCount: 1 });
    await this.page.mouseUp(x, y, { button: 'left', clickCount: 1 });
  }

  #throwIfStopRequested() {
    if (!this.currentRun?.requested) return;
    throw namedError('query_aborted', {
      reason: this.currentRun.reason || 'user_stop',
      requestedAt: this.currentRun.requestedAt || null
    });
  }

  async #emitProgress(patch) {
    if (!this.currentRun?.onProgress || !patch || typeof patch !== 'object') return;
    try {
      await this.currentRun.onProgress({ ...patch });
    } catch {}
  }

  async #enterBlockedState(state) {
    if (this.blocked) return;
    this.blocked = true;
    await this.#emitProgress({ phase: 'awaiting_user', blocked: true, blockedKind: state?.kind || 'blocked' });
    await this.onBlocked?.(state);
  }

  async #exitBlockedStateIfNeeded() {
    if (!this.blocked) return;
    this.blocked = false;
    await this.#emitProgress({ blocked: false, blockedKind: null, blockedTitle: null });
    await this.onUnblocked?.();
  }
}
