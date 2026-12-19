import { revalidationMatchesFileDescriptor } from '../../conversation-artifact-contract.mjs';
import { identityFromOwnedLocation, sameConversationIdentity } from '../../conversation-identity.mjs';
import { captureAnswer as convertLastAnswer } from '../../page-script.mjs';
import { assertNoForbiddenSecrets, redactStrings, sanitizeBrowserText } from '../../privacy-projection.mjs';
import { normalizeToolUse } from '../../provider-core.mjs';
import {
  TRANSCRIPT_TURN_MAX_TEXT_CHARS,
  deriveWindowComplete,
  normalizeLiveCaptureV2
} from '../../transcript-contract.mjs';
import { locationFromConversationUrl } from './location.mjs';
import { geminiError, waitFor } from './picker.mjs';

const DEFAULT_TAIL_TURNS = 10;
const HISTORY_TIMEOUT_MS = 60_000;

// Citation chips opened per answer to read their sources; a longer answer's
// remaining chips stay without a link.
const MAX_CITATION_CHIPS = 40;

const NOT_EXPANDED = 'historical_turn_not_expanded';

// A message's id, from the exchange the server named and the message's role.
// The wait's proof and the transcript's turns must give the same one.
export function messageIdFor(exchangeId, role) {
  return exchangeId ? `${exchangeId}:${role}` : null;
}

// The helpers every Gemini page function shares. It runs inside the page and
// may use only its arguments and page globals.
function geminiTurnDom(a, h, convertAnswer) {
  const tagOf = (node) => String(node.tagName || '').toLowerCase();
  const clean = (text) => String(text || '').replace(/\s+/g, ' ').trim();
  const isServerId = (value) => /^[0-9a-f]{16}$/.test(value);

  // The server names a question-and-answer pair on the element around it.
  const exchangeIdOf = (node) => {
    for (let current = node; current; current = current.parentElement) {
      const id = String(current.getAttribute?.('id') || '');
      if (isServerId(id) && h.matchesAny(current, a.exchange)) return id;
    }
    return null;
  };

  // Document order: where two chains of ancestors part, by the place among
  // the children there. A long conversation keeps its turns under one parent,
  // so each parent's children are numbered once.
  const places = new Map();
  const placeOf = (node) => {
    const parent = node.parentElement;
    if (!places.has(parent)) places.set(parent, new Map(Array.from(parent.children, (child, place) => [child, place])));
    return places.get(parent).get(node);
  };
  const chainOf = (node) => {
    const chain = [];
    for (let current = node; current?.parentElement; current = current.parentElement) chain.push(current);
    return chain.reverse();
  };
  const inDocumentOrder = (left, right) => {
    const parted = left.chain.findIndex((node, depth) => node !== right.chain[depth]);
    if (parted === -1 || parted >= right.chain.length) return left.chain.length - right.chain.length;
    return placeOf(left.chain[parted]) - placeOf(right.chain[parted]);
  };
  const turns = () => [
    ...h.all(a.userTurn).map((node) => ({ role: 'user', node })),
    ...h.all(a.assistantTurn).map((node) => ({ role: 'assistant', node }))
  ].map((turn) => ({ ...turn, chain: chainOf(turn.node) })).sort(inDocumentOrder);

  // The assistant turn a reference means: the one of its exchange when it
  // names one, and then none if that is gone; else the one at its index among
  // the answers, or the last.
  const assistantTurn = (ref) => {
    const nodes = h.all(a.assistantTurn);
    if (ref?.exchangeId) return nodes.find((node) => exchangeIdOf(node) === ref.exchangeId) || null;
    return nodes[ref?.index ?? nodes.length - 1] || null;
  };

  // The React page states a turn's status on the turn itself; the Angular
  // page shows an action bar inside a finished one.
  const statesStatus = (node) => h.matchesAny(node, a.turnStatus);
  const statusOf = (node) => ({
    status: node.getAttribute('data-turn-status'),
    idle: h.matchesAny(node, a.idle) || (!statesStatus(node) && h.all(a.idle, node).some(h.visible)),
    error: h.matchesAny(node, a.answerError) || h.all(a.answerError, node).some(h.visible)
  });

  // Text on the page that is not part of a message: controls, icon-font names
  // and lines meant for screen readers only.
  const isChrome = (node) => {
    if (tagOf(node) === 'button' || h.matchesAny(node, a.icon) || node.getAttribute?.('role') === 'button') return true;
    if (h.matchesAny(node, a.answerExclude) || h.matchesAny(node, a.answerSkip)) return true;
    const style = window.getComputedStyle(node);
    if (style.display === 'none' || style.visibility === 'hidden' || /symbols|icons/i.test(String(style.fontFamily || ''))) return true;
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.width <= 1 && rect.height > 0 && rect.height <= 1;
  };

  // The text a person reads, without what isSkipped names. Blocks start new
  // lines, and an answer's paragraphs are a blank line apart. A prompt is
  // shown one paragraph per typed line, so there they are not.
  const plainText = (root, { isSkipped = isChrome, paragraphs = true } = {}) => {
    const LINE = '\u0001';
    const BLANK = '\u0002';
    const walk = (node, keepsSpace) => {
      if (node.nodeType === 3) return keepsSpace ? String(node.textContent || '') : String(node.textContent || '').replace(/\s+/g, ' ');
      if (node.nodeType !== 1 || isSkipped(node)) return '';
      if (tagOf(node) === 'br') return '\n';
      const style = window.getComputedStyle(node);
      const keeps = style.whiteSpace ? /^(pre|break-spaces)/.test(style.whiteSpace) : tagOf(node) === 'pre';
      const text = Array.from(node.childNodes).map((child) => walk(child, keeps)).join('');
      if (/^(inline|contents)/.test(String(style.display || ''))) return text;
      const edge = paragraphs && /^(p|pre|h[1-6])$/.test(tagOf(node)) ? BLANK : LINE;
      return `${edge}${text}${edge}`;
    };
    return walk(root, false)
      .replace(/[ \t]*[\u0001\u0002](?:[ \t]*[\u0001\u0002])*[ \t]*/g, (edges) => (edges.includes(BLANK) ? '\n\n' : '\n'))
      .trim();
  };

  // No answer element has been seen on the page whose turns state their
  // status, so there the turn itself is the answer.
  const answerBodies = (turn) => {
    const bodies = h.all(a.answerBody, turn).filter((node) => !h.insideAny(node, a.answerExclude, turn));
    return bodies.length || !statesStatus(turn) ? bodies : [turn];
  };

  // Images Gemini drew, told apart from any other picture in an answer by the
  // page's own image controls. On the React page each image has an overflow
  // menu, and the image is the nearest one that shares only that control.
  const generatedImages = (turn) => {
    const controls = h.all(a.imageMenuButton, turn);
    if (controls.length) {
      return controls.map((menuButton) => {
        for (let holder = menuButton.parentElement; holder; holder = holder.parentElement) {
          if (h.all(a.imageMenuButton, holder).length > 1) break;
          const img = h.all(['img'], holder)[0];
          if (img) return { item: holder === turn ? null : holder, img, menuButton };
          if (holder === turn) break;
        }
        return { item: null, img: null, menuButton };
      });
    }
    return h.all(a.imageOutput, turn).map((item) => ({ item, img: h.all(a.imageOutputImg, item)[0] || null, menuButton: null }));
  };
  const imageFacts = ({ item, img, menuButton }) => {
    const width = Number(img?.naturalWidth || 0);
    return {
      loaded: !!img && !!String(img.getAttribute('src') || '').trim() && !!img.complete && width > 0,
      width,
      height: Number(img?.naturalHeight || 0),
      downloadable: !!menuButton || (!!item && h.all(a.imageDownload, item).length > 0)
    };
  };

  // The shared converter reads the page's last answer. Here it is given one
  // turn at a time, with that turn's own body, and without page chrome or the
  // generated images, which are files and not text. Citation chips give their
  // links only when the caller opened them: a chip opened once keeps its
  // links on the page, and a later reading must not depend on that.
  const convert = (turn, { withCitations }) => {
    const bodies = answerBodies(turn);
    const images = new Set(generatedImages(turn).flatMap(({ img, item, menuButton }) => [img, menuButton ? null : item]).filter(Boolean));
    const skipped = new Map();
    const skips = (node) => {
      if (!skipped.has(node)) {
        skipped.set(node, isChrome(node) || images.has(node) || (!withCitations && h.matchesAny(node, a.citation)));
      }
      return skipped.get(node);
    };
    const scoped = {
      ...h,
      all: (selectors, root) => {
        if (selectors === a.assistantTurn) return [turn];
        if (selectors === a.answerBody && root === turn) return bodies;
        return h.all(selectors, root);
      },
      matchesAny: (node, selectors) => h.matchesAny(node, selectors) || (selectors === a.answerSkip && skips(node))
    };
    const answer = convertAnswer(a, scoped);
    return { ...answer, plain: bodies.map((body) => plainText(body, { isSkipped: skips })).join('\n\n') };
  };

  const sentFiles = (turn) => {
    const nodes = h.all(a.turnAttachmentItem, turn);
    return nodes.filter((node) => !nodes.some((other) => other !== node && other.contains(node)));
  };
  const userText = (turn) => {
    const files = new Set(sentFiles(turn));
    return plainText(turn, { isSkipped: (node) => files.has(node) || isChrome(node), paragraphs: false });
  };

  // Whether a turn shows its message yet, and not only its controls.
  const holdsMessage = ({ role, node }) => (role === 'user'
    ? !!userText(node) || sentFiles(node).length > 0
    : answerBodies(node).some((body) => plainText(body)) || generatedImages(node).length > 0);

  return {
    clean, exchangeIdOf, turns, assistantTurn, statusOf, plainText, answerBodies,
    generatedImages, imageFacts, convert, sentFiles, userText, holdsMessage
  };
}

// A page function that also gets the helpers above. Page functions travel to
// the page as source text, so the helpers are written into that text.
export function geminiPageFunction(fn) {
  const source = `(a, h) => {
    const convertAnswer = ${convertLastAnswer.toString()};
    const dom = (${geminiTurnDom.toString()})(a, h, convertAnswer);
    return (${fn.toString()})(a, h, dom);
  }`;
  return Object.freeze({ toString: () => source });
}

// The conversation's outline: which turns are in the page and whether more
// history can load above them. It asks for lazy images so their sizes can be
// read, and moves the scroll position only when told to.
const readHistory = geminiPageFunction((a, h, dom) => {
  const turns = dom.turns();
  const first = turns[0]?.node || null;
  let scroller = null;
  for (let node = first?.parentElement; node && !scroller; node = node.parentElement) {
    const overflow = String(window.getComputedStyle(node).overflowY || '');
    const scrolls = node === document.scrollingElement || !/^(visible|hidden|clip)$/.test(overflow);
    if (scrolls && node.scrollHeight > node.clientHeight + 1) scroller = node;
  }
  const fromBottom = scroller ? scroller.scrollHeight - scroller.scrollTop : 0;
  if (scroller && a.scrollTo === 'top') scroller.scrollTop = 0;
  if (scroller && Number.isFinite(a.scrollTo)) scroller.scrollTop = scroller.scrollHeight - a.scrollTo;
  let imagesPending = 0;
  for (const turn of turns.filter((item) => item.role === 'assistant')) {
    for (const { img } of dom.generatedImages(turn.node)) {
      if (!img || img.complete) continue;
      img.loading = 'eager';
      imagesPending += 1;
    }
  }
  return {
    keys: turns.map((turn) => `${dom.exchangeIdOf(turn.node) || ''}:${turn.role}`),
    hasMessage: turns.some(dom.holdsMessage),
    scrollable: !!scroller,
    atTop: !scroller || scroller.scrollTop < 1,
    fromBottom,
    imagesPending
  };
});

// Whether the page draws. A minimized window does not, and then it neither
// hears a scroll nor loads the older turns a scroll asks for.
function drawsFrame(a) {
  return new Promise((resolve) => {
    const giveUp = setTimeout(() => resolve(false), a.waitMs);
    requestAnimationFrame(() => {
      clearTimeout(giveUp);
      resolve(true);
    });
  });
}

const readConversation = geminiPageFunction((a, h, dom) => {
  const turns = dom.turns();
  let start = a.tailTurns === null ? 0 : Math.max(0, turns.length - a.tailTurns);
  // A window that would open on an answer also takes the question before it.
  if (start > 0 && turns[start].role === 'assistant') start -= 1;
  const latest = h.all(a.latestExchange)[0] || null;
  return {
    stopVisible: !!h.first(a.stop),
    latestExchangeId: latest ? dom.exchangeIdOf(latest) : null,
    start,
    turns: turns.slice(start).map(({ role, node }) => {
      const base = { role, exchangeId: dom.exchangeIdOf(node) };
      if (role === 'user') {
        return {
          ...base,
          text: dom.userText(node),
          files: dom.sentFiles(node).map((file) => {
            const aria = dom.clean(file.getAttribute('aria-label'));
            const fromViewAria = /^view\s+file\s+/i.test(aria) ? aria.replace(/^view\s+file\s+/i, '').trim() : '';
            return {
              name: dom.clean(fromViewAria || h.textOf(file) || aria || file.getAttribute('title')).slice(0, 300)
            };
          })
        };
      }
      return {
        ...base,
        ...dom.statusOf(node),
        text: dom.convert(node, { withCitations: a.withCitations }).markdown || '',
        images: dom.generatedImages(node).map(dom.imageFacts)
      };
    })
  };
});

const readAnswer = geminiPageFunction((a, h, dom) => {
  const turn = dom.assistantTurn(a.answerRef);
  if (!turn) return { found: false, reason: 'assistant_turn_missing' };
  return { exchangeId: dom.exchangeIdOf(turn), ...dom.convert(turn, { withCitations: true }) };
});

// Chips in the answer only: one inside the thinking area, or with no size, is
// skipped rather than clicked.
const locateCitation = geminiPageFunction((a, h, dom) => {
  const turn = dom.assistantTurn(a.answerRef);
  const chips = turn ? h.all(a.citation, turn) : [];
  const chip = chips[a.index];
  if (!chip || h.insideAny(chip, a.answerExclude, turn)) return { count: chips.length, rect: null };
  const button = h.all(a.citationButton, chip)[0] || chip;
  button.scrollIntoView?.({ block: 'center' });
  return { count: chips.length, rect: h.visible(button) ? h.rectOf(button) : null };
});

// Copies the open source card's links onto the chip, where the converter reads
// them. It does so only when the card reads the same as the caller's previous
// reading (a.expect), so a card that still shows the previous chip's links for
// a moment is not taken for this chip's.
const stampCitation = geminiPageFunction((a, h, dom) => {
  const links = h.all(a.sourceCardLink).filter(h.visible).map((link) => ({ url: link.getAttribute('href'), title: dom.clean(h.textOf(link)) }));
  // A citation of an attached file shows the file's name and no link.
  if (!links.length) {
    for (const name of h.all(a.sourceCardFile).filter(h.visible).map((node) => dom.clean(h.textOf(node))).filter(Boolean)) links.push({ file: name, title: name });
  }
  if (a.countOnly) return { links: links.length };
  const signature = JSON.stringify(links);
  const turn = dom.assistantTurn(a.answerRef);
  const chip = turn ? h.all(a.citation, turn)[a.index] : null;
  if (!chip || !links.length || signature !== a.expect) return { links: links.length, stamped: 0, signature };
  chip.setAttribute('data-provider-sources', signature);
  return { links: links.length, stamped: links.length, signature };
});

// What the answer shows of Gemini's tool use: the sites in its sources list
// and the web pages its opened citation chips name. A thinking panel is not
// read, because its text is reasoning.
const readToolSurfaces = geminiPageFunction((a, h, dom) => {
  const turn = dom.assistantTurn(a.answerRef);
  if (!turn) return { found: false };
  const list = h.all(a.sourcesList, turn)[0] || null;
  const cited = [];
  for (const chip of h.all(a.citation, turn)) {
    for (const source of JSON.parse(chip.getAttribute('data-provider-sources') || '[]')) {
      // A text fragment (#:~:text=) only highlights a passage; the page is the same.
      const url = String(source?.url || '').replace(/#:~:.*$/, '');
      if (/^https?:\/\//i.test(url) && !cited.some((page) => page.url === url)) cited.push({ url, title: source.title || null });
    }
  }
  return {
    found: true,
    sourcesList: !!list,
    thoughts: h.all(a.thoughtsPanel, turn).length > 0,
    links: list ? Array.from(list.querySelectorAll('a[href]')).map((link) => ({
      url: link.getAttribute('href'),
      title: dom.clean(h.textOf(link))
    })) : [],
    cited
  };
});

export function createGeminiCapture({ profile, selectors, images }) {
  const readOutline = (ctx, scrollTo = null) => ctx.evalScript(readHistory, { ...selectors, scrollTo });

  // The sent turn's file markup counts as known only once a selector for it
  // was seen on a real page; a guessed one can miss files, so finding none
  // proves nothing.
  const sentFilesKnown = (profile.anchors.get('turn-attachment-item')?.branches || [])
    .some((branch) => branch.source !== 'guess');

  async function readConversationIdentity(ctx, options = {}) {
    const url = await ctx.page.getUrl();
    let location;
    try {
      location = locationFromConversationUrl(url);
    } catch {
      throw geminiError('not_canonical', { reason: 'conversation_url_required' });
    }
    const effectiveProfileScopeId = options?.identity?.profileScopeId || options?.profileScopeId || ctx.profileNamespace;
    return { identity: identityFromOwnedLocation(effectiveProfileScopeId, location), documentUrl: location.conversationUrl };
  }

  // Scrolls to the top until no older turn loads for the stable window: the
  // page says nothing when it has no more, so the first turn shown is taken
  // for the conversation's first only then. It also checks that every turn
  // seen on the way is still in the page: a page that drops turns as it
  // scrolls would otherwise give a conversation with a hole in it.
  async function loadWholeHistory(ctx, { timeoutMs }) {
    const start = Date.now();
    const before = await readOutline(ctx);
    const seen = new Set(before.keys);
    let most = before.keys.length;
    let outline = before;
    let heldSince = null;
    let afterFrame = false;
    let settled = !before.scrollable;
    while (!settled && Date.now() - start < timeoutMs) {
      ctx.throwIfStopRequested();
      const requestedAt = Date.now();
      // A busy renderer can still be loading older turns when the timer
      // expires. Read again after it draws, without resetting scrollTop.
      const next = await readOutline(ctx, afterFrame ? null : 'top');
      if (!next.atTop || heldSince === null || next.keys.join() !== outline.keys.join()) {
        heldSince = next.atTop ? Date.now() : null;
        afterFrame = false;
      } else if (afterFrame) {
        settled = true;
      } else if (requestedAt - heldSince >= ctx.timings.stableMs) {
        afterFrame = await ctx.evalScript(drawsFrame, { waitMs: Math.min(1_000, ctx.timings.controlMs) });
        if (!afterFrame) break;
      }
      outline = next;
      for (const key of next.keys) seen.add(key);
      most = Math.max(most, next.keys.length);
      if (!settled) await ctx.sleep(Math.min(250, ctx.timings.pollMs));
    }
    const now = new Set(outline.keys);
    return {
      reachedTop: settled,
      continuous: outline.keys.length === most && [...seen].every((key) => now.has(key)),
      restore: before.scrollable ? () => readOutline(ctx, before.fromBottom) : async () => {}
    };
  }

  // Opens each citation chip of one answer, one at a time, and keeps its
  // links on the chip.
  async function expandCitations(ctx, answerRef) {
    const locate = (index) => ctx.evalScript(locateCitation, { ...selectors, answerRef, index });
    const openLinks = () => ctx.evalScript(stampCitation, { ...selectors, answerRef, countOnly: true });
    const { count: citations } = await locate(0);
    const opened = Math.min(citations, MAX_CITATION_CHIPS);
    let stamped = 0;
    let skipped = 0;
    for (let index = 0; index < opened; index += 1) {
      ctx.throwIfStopRequested();
      await locate(index);
      await ctx.sleep(Math.min(100, ctx.timings.menuMs));
      const { rect } = await locate(index);
      if (!rect) {
        skipped += 1;
        continue;
      }
      // A card still open from the previous chip would be read as this one's.
      if ((await openLinks()).links > 0) {
        return { citations, opened: index, stamped, skipped, stopped: 'card_still_open', sourcesComplete: false };
      }
      await ctx.clickRect(rect);
      let expect = null;
      const result = await waitFor(ctx, async () => {
        const value = await ctx.evalScript(stampCitation, { ...selectors, answerRef, index, expect });
        expect = value.signature ?? null;
        return value;
      }, (value) => value.stamped > 0);
      if (result.stamped > 0) stamped += 1;
      await ctx.page.sendKey('Escape');
      await waitFor(ctx, openLinks, (value) => value.links === 0, { stoppable: false });
    }
    return { citations, opened, stamped, skipped, sourcesComplete: stamped === opened - skipped && citations <= MAX_CITATION_CHIPS };
  }

  // Only adds sources; a failure here must not cost the finished answer.
  async function expandCitationsSafely(ctx, answerRef) {
    try {
      return await expandCitations(ctx, answerRef);
    } catch (error) {
      if (error?.message === 'query_aborted') throw error;
      return { failed: true, sourcesComplete: false, reason: error?.message || 'citations_not_read' };
    }
  }

  async function readToolUse(ctx, answerRef) {
    try {
      const shown = await ctx.evalScript(readToolSurfaces, { ...selectors, answerRef });
      if (!shown.found) return { state: 'unread', reason: 'assistant_turn_missing' };
      const steps = [];
      if (shown.links.length) steps.push({ tool: 'sources_list', title: 'Sources', count: shown.links.length, pages: shown.links });
      if (shown.cited.length) steps.push({ tool: 'cited_pages', title: 'Cited pages', count: shown.cited.length, pages: shown.cited });
      if (steps.length) return { state: 'shown', steps };
      if (shown.thoughts) return { state: 'unread', reason: 'thinking_panel_not_read' };
      return shown.sourcesList ? { state: 'none' } : { state: 'unread', reason: 'sources_list_missing' };
    } catch (error) {
      return { state: 'unread', reason: error?.message || 'tool_use_read_failed' };
    }
  }

  function userFiles(turn) {
    return turn.files.map((file, index) => ({
      kind: 'file',
      name: sanitizeBrowserText(file.name).trim() || `attachment-${index + 1}`,
      occurrenceWithinMessage: index,
      provenance: 'dom',
      downloadStatus: 'unverified'
    }));
  }

  // The page names a generated image only when it is saved, so the descriptor
  // has a name of its own; the image's size is what tells a replaced image
  // apart from the one recorded.
  function generatedFiles(turn) {
    return turn.images.map((image, index) => ({
      kind: 'image',
      name: `gemini-image-${index + 1}`,
      width: image.width || null,
      height: image.height || null,
      occurrenceWithinMessage: index,
      provenance: 'dom',
      downloadStatus: image.loaded && image.downloadable ? 'downloadable' : 'unverified'
    }));
  }

  function filesState(turn) {
    if (turn.role === 'user') {
      if (!sentFilesKnown) return 'enumeration_unverified';
      return turn.files.length ? 'observed' : 'verified_empty';
    }
    // Files other than generated images have not been seen on a live answer,
    // so an answer with none listed is not proved to have none.
    if (!turn.images.length) return 'enumeration_unverified';
    return turn.images.every((image) => image.loaded) ? 'observed' : 'partial_unavailable';
  }

  // The page's turns as the transcript contract's raw turns, newest kept when
  // the byte budget runs out.
  function projectTurns(pageTurns, { maxCaptureBytes }) {
    const seenIds = new Set();
    const rows = [];
    let unreadable = 0;
    let clipped = false;
    let branchVerified = true;
    for (const turn of pageTurns) {
      let text = sanitizeBrowserText(turn.text).trim();
      if (!text && turn.images?.length) text = turn.images.map(() => '[Generated image]').join('\n');
      if (!text && turn.files?.length) text = '[Attached files]';
      if (!text) {
        unreadable += 1;
        continue;
      }
      if (text.length > TRANSCRIPT_TURN_MAX_TEXT_CHARS) {
        text = text.slice(0, TRANSCRIPT_TURN_MAX_TEXT_CHARS);
        clipped = true;
      }
      let providerMessageId = messageIdFor(turn.exchangeId, turn.role);
      // Two turns of one role in an exchange are two versions of it, and the
      // page does not say which one the conversation continues from.
      if (providerMessageId && seenIds.has(providerMessageId)) {
        providerMessageId = null;
        branchVerified = false;
      }
      const question = messageIdFor(turn.exchangeId, 'user');
      rows.push({
        filesState: filesState(turn),
        raw: {
          providerMessageId,
          exchangeId: turn.exchangeId,
          parentTurnId: turn.role === 'assistant' && seenIds.has(question) ? `provider:${question}` : null,
          role: turn.role,
          text,
          attachments: turn.role === 'user' ? userFiles(turn) : [],
          artifacts: turn.role === 'assistant' ? generatedFiles(turn) : []
        }
      });
      if (providerMessageId) seenIds.add(providerMessageId);
    }
    let dropped = 0;
    if (maxCaptureBytes !== null) {
      let bytes = rows.reduce((sum, row) => sum + Buffer.byteLength(row.raw.text), 0);
      while (bytes > maxCaptureBytes && rows.length > 1) {
        bytes -= Buffer.byteLength(rows.shift().raw.text);
        dropped += 1;
      }
      clipped ||= bytes > maxCaptureBytes;
    }
    if (dropped && rows[0].raw.parentTurnId) rows[0].raw.parentTurnId = null;
    return { rows, dropped, unreadable, branchVerified, byteBudgetExceeded: clipped || dropped > 0 };
  }

  async function captureConversation(ctx, {
    mode = 'full',
    tailTurns = DEFAULT_TAIL_TURNS,
    maxCaptureBytes = null,
    expandHistoricalInteractive = false,
    timeoutMs = HISTORY_TIMEOUT_MS,
    identity: requestedIdentity = null,
    profileScopeId = null
  } = {}) {
    const effectiveProfileScopeId = requestedIdentity?.profileScopeId || profileScopeId || ctx.profileNamespace;
    const { identity, documentUrl } = await readConversationIdentity(ctx, {
      identity: requestedIdentity,
      profileScopeId: effectiveProfileScopeId
    });
    const outline = () => readOutline(ctx);
    // A page that just loaded can show its turns before their text.
    const shown = await waitFor(ctx, outline, (value) => value.hasMessage, { timeoutMs: ctx.timings.controlMs });
    if (!shown.hasMessage) {
      throw geminiError('conversation_capture_timeout', {
        reason: shown.keys.length ? 'conversation_message_text_unavailable' : 'conversation_messages_not_found'
      });
    }

    const history = mode === 'full' ? await loadWholeHistory(ctx, { timeoutMs }) : null;
    let page;
    let expansions = null;
    try {
      // Sizes of images that load late are part of their file keys.
      await waitFor(ctx, outline, (value) => value.imagesPending === 0, { timeoutMs: ctx.timings.controlMs });
      const read = (withCitations) => ctx.evalScript(readConversation, {
        ...selectors,
        tailTurns: mode === 'tail' ? Math.max(1, Math.floor(Number(tailTurns) || DEFAULT_TAIL_TURNS)) : null,
        withCitations
      });
      page = await read(false);
      if (expandHistoricalInteractive) {
        expansions = [];
        const answers = page.turns.filter((turn) => turn.role === 'assistant');
        const before = (await outline()).keys.filter((key) => key.endsWith(':assistant')).length - answers.length;
        for (const [index, turn] of answers.entries()) {
          expansions.push(await expandCitationsSafely(ctx, { exchangeId: turn.exchangeId, index: before + index }));
        }
        page = await read(true);
      }
    } finally {
      await history?.restore().catch(() => {});
    }

    const after = await readConversationIdentity(ctx, {
      identity,
      profileScopeId: effectiveProfileScopeId
    }).catch(() => null);
    if (!after || !sameConversationIdentity(identity, after.identity)) {
      throw geminiError('conversation_navigation_changed', { reason: 'conversation_changed_during_capture' });
    }

    const { rows, dropped, unreadable, branchVerified, byteBudgetExceeded } = projectTurns(page.turns, { maxCaptureBytes });
    if (!rows.length) throw geminiError('conversation_capture_timeout', { reason: 'conversation_message_text_unavailable' });
    const last = page.turns.at(-1);
    const completeness = {
      // Without scrolling, only a page with nothing to scroll shows its top.
      topBoundaryVerified: page.start === 0 && dropped === 0 && (history ? history.reachedTop : !shown.scrollable),
      // The newest turn is a finished answer, and the page agrees it is newest.
      bottomBoundaryVerified: !page.stopVisible && last.role === 'assistant' && last.idle &&
        (page.latestExchangeId === null || page.latestExchangeId === last.exchangeId),
      branchVerified,
      continuityVerified: unreadable === 0 && (!history || history.continuous),
      byteBudgetExceeded,
      // The page is read whole; there are no pages of results to follow.
      paginationMetadataValid: true
    };
    const complete = deriveWindowComplete(completeness);
    const { turns } = normalizeLiveCaptureV2({ identity, rawTurns: rows.map((row) => row.raw) });
    const citations = (expansions || []).reduce((sum, item) => sum + (item.citations || 0), 0);
    const captured = {
      complete,
      completeness,
      // A partial window's places are its own, never the conversation's.
      turns: complete ? turns : turns.map((turn, windowOrdinal) => ({ ...turn, ordinal: null, windowOrdinal })),
      filesStateByTurn: Object.fromEntries(turns.map((turn, index) => [turn.turnId, rows[index].filesState])),
      captureSource: 'dom',
      sources: !expansions
        ? { state: 'partial', reason: NOT_EXPANDED }
        : !expansions.every((item) => item.sourcesComplete)
          ? { state: 'partial', reason: 'citations_not_all_read' }
          : { state: citations ? 'complete' : 'none', reason: null },
      toolUse: { state: 'unread', reason: NOT_EXPANDED },
      documentUrl,
      capturedAt: new Date().toISOString()
    };
    assertNoForbiddenSecrets(captured, { field: 'geminiConversation' });
    return captured;
  }

  // The finished answer of the running query: its Markdown, its citation links
  // when expandCitations is set, and, for an image run, its saved images.
  async function captureAnswer(ctx, {
    waited = null,
    imageGeneration = false,
    imageOutDir = null,
    maxImages,
    expandCitations: withCitations = false
  } = {}) {
    const answerRef = { exchangeId: waited?.turnProof?.exchangeId ?? null };
    // Images are saved first, while the page still shows them.
    const saved = imageGeneration
      ? await images.downloadImages(ctx, { answerRef, outDir: imageOutDir, maxImages, imageCount: waited?.state?.lastAssistant?.images?.length ?? 0 })
      : null;
    const captureNotes = withCitations && !imageGeneration ? await expandCitationsSafely(ctx, answerRef) : null;
    const read = () => ctx.evalScript(readAnswer, { ...selectors, answerRef });
    // An image answer can hold words beside its images, and often has none.
    const answer = imageGeneration ? await read().catch(() => null) : await read();
    const markdown = answer?.found ? sanitizeBrowserText(answer.markdown).trim() : '';
    if (!imageGeneration && !markdown) {
      throw geminiError('answer_capture_failed', { reason: answer?.reason || 'answer_empty' });
    }
    const sources = answer?.found ? redactStrings(answer.sources) : [];
    const exchangeId = answer?.exchangeId ?? answerRef.exchangeId;
    const imageModel = waited?.state?.imageModel ?? null;
    // Angle brackets keep a path with spaces one Markdown link destination.
    const imageLines = (saved?.images || []).map((image) => `![${image.name}](<${image.path}>)`).join('\n');
    const plainText = answer?.found ? sanitizeBrowserText(answer.plain) : '';
    return {
      markdown: [markdown, imageLines].filter(Boolean).join('\n\n'),
      text: plainText,
      sources,
      meta: {
        exchangeId,
        providerMessageId: messageIdFor(exchangeId, 'assistant'),
        plainText,
        sources,
        toolUse: redactStrings(normalizeToolUse(await readToolUse(ctx, answerRef))),
        ...(captureNotes ? { captureNotes } : {}),
        ...(saved ? {
          images: saved.images,
          imagesShown: saved.imagesShown,
          imageTool: { shown: images.toolShown(ctx) },
          answerSettings: imageModel
            ? { imageModel, imageModelSource: 'answer-progress-label' }
            : { imageModel: null, imageModelSource: null, imageModelUnreadReason: 'not_shown' }
        } : {}),
        profileContractVersion: profile.contractVersion
      }
    };
  }

  function changed(reason, extra = {}) {
    return geminiError('conversation_changed', { reason, ...extra });
  }

  // Finds the recorded file in the conversation as it is now, which is read
  // again unless the caller just read it. Anything that no longer matches what
  // the key was made from is refused.
  async function findLiveFile(ctx, {
    artifactKey,
    turnId = null,
    descriptor = null,
    identity: expectedIdentity = null,
    profileScopeId = null,
    conversation = null
  }) {
    const effectiveProfileScopeId = expectedIdentity?.profileScopeId || profileScopeId || ctx.profileNamespace;
    const { identity, documentUrl } = await readConversationIdentity(ctx, {
      identity: expectedIdentity,
      profileScopeId: effectiveProfileScopeId
    }).catch((error) => {
      if (error?.code === 'conversation_scope_mismatch') {
        throw changed('conversation_identity_mismatch', { artifactKey });
      }
      throw changed('conversation_not_open', { artifactKey });
    });
    if (expectedIdentity && !sameConversationIdentity(expectedIdentity, identity)) {
      throw changed('conversation_identity_mismatch', { artifactKey });
    }
    const { turns } = conversation || await captureConversation(ctx, {
      mode: 'full',
      identity: expectedIdentity,
      profileScopeId: effectiveProfileScopeId
    });
    const owner = turns.find((turn) => (turnId ? turn.turnId === turnId : [...turn.attachments, ...turn.artifacts].some((file) => file.fileKey === artifactKey)));
    if (!owner) throw changed(turnId ? 'owning_turn_missing' : 'artifact_key_not_live', { artifactKey, turnId });
    if (owner.attachments.some((file) => file.fileKey === artifactKey)) {
      throw geminiError('capability_unsupported', { capability: 'conversationArtifacts', reason: 'user_attachment_download_unverified', artifactKey });
    }
    const live = owner.artifacts.find((file) => file.fileKey === artifactKey);
    if (!live || (descriptor && !revalidationMatchesFileDescriptor(descriptor, live))) {
      throw changed('asset_fingerprint_changed', { artifactKey, turnId: owner.turnId });
    }
    const answers = turns.filter((turn) => turn.role === 'assistant');
    return {
      identity, documentUrl, owner, live,
      turnIndex: turns.indexOf(owner),
      answerRef: { exchangeId: owner.exchangeId, index: answers.indexOf(owner) }
    };
  }

  // Saves one recorded generated image. The recorded file must be the live one
  // when the conversation is read, and again at the moment of the click.
  async function downloadConversationArtifact(ctx, { descriptor = null, artifactKey = descriptor?.fileKey, outDir, timeoutMs, maxBytes, ...expected } = {}) {
    const { identity, documentUrl, owner, live, turnIndex, answerRef } = await findLiveFile(ctx, { ...expected, descriptor, artifactKey });
    const saved = await images.downloadImage(ctx, {
      answerRef,
      index: live.occurrenceWithinMessage,
      outDir,
      timeoutMs: timeoutMs || undefined,
      maxBytes: maxBytes || undefined,
      verify: async (target) => {
        const now = await readConversationIdentity(ctx, { identity }).catch(() => null);
        if (!now || !sameConversationIdentity(now.identity, identity)) throw changed('conversation_identity_mismatch', { artifactKey });
        if ((target.width || null) !== live.width || (target.height || null) !== live.height) {
          throw changed('asset_fingerprint_changed', { artifactKey, turnId: owner.turnId });
        }
      }
    });
    return {
      ...saved,
      artifactKey,
      descriptor: live,
      provenance: {
        schemaVersion: 2,
        artifactKey,
        conversationUrl: documentUrl,
        ...identity,
        turnId: owner.turnId,
        providerMessageId: owner.identity.providerMessageId ?? null,
        providerTurnIndex: turnIndex,
        exchangeId: owner.exchangeId,
        occurrenceWithinMessage: live.occurrenceWithinMessage,
        assetFingerprint: live.assetFingerprint,
        name: live.name,
        kind: live.kind
      }
    };
  }

  const FAILED_REASONS = { timeout: 'timeout', interrupted: 'interrupted', not_an_image: 'artifact_invalid' };

  // Several recorded files, each with its own outcome.
  async function downloadConversationArtifacts(ctx, {
    artifactKeys = [],
    outDir,
    maxFiles = 6,
    maxBytesPerFile,
    timeoutMs,
    identity = null,
    profileScopeId = null
  } = {}) {
    const keys = [...new Set(Array.from(artifactKeys, String))].slice(0, Math.max(0, Number(maxFiles) || 0));
    if (!keys.length) return [];
    const effectiveProfileScopeId = identity?.profileScopeId || profileScopeId || ctx.profileNamespace;
    const conversation = await captureConversation(ctx, {
      mode: 'full',
      identity,
      profileScopeId: effectiveProfileScopeId
    }).catch(() => null);
    const outcomes = [];
    for (const artifactKey of keys) {
      ctx.throwIfStopRequested();
      if (!conversation) {
        outcomes.push({ status: 'download_failed', artifactKey, reason: 'capture_unavailable' });
        continue;
      }
      try {
        const saved = await downloadConversationArtifact(ctx, {
          artifactKey,
          identity,
          profileScopeId: effectiveProfileScopeId,
          conversation,
          outDir,
          timeoutMs,
          maxBytes: maxBytesPerFile
        });
        outcomes.push({
          status: 'downloaded',
          artifactKey,
          filePath: saved.path,
          originalName: saved.name,
          mime: saved.mime,
          bytes: saved.bytes,
          sha256: saved.sha256,
          width: saved.width,
          height: saved.height,
          provenance: saved.provenance
        });
      } catch (error) {
        if (error?.code === 'conversation_changed') outcomes.push({ status: 'conversation_changed', artifactKey });
        else if (error?.code === 'capability_unsupported') outcomes.push({ status: 'unsupported', artifactKey, kind: 'file' });
        else if (error?.data?.reason === 'size_limit_exceeded') outcomes.push({ status: 'size_limit_exceeded', artifactKey, maxBytes: error.data.maxBytes });
        else if (error?.code === 'image_download_failed') {
          outcomes.push({ status: 'download_failed', artifactKey, reason: FAILED_REASONS[error.data.reason] || 'download_unavailable' });
        } else throw error;
      }
    }
    return outcomes;
  }

  return Object.freeze({ captureConversation, captureAnswer, downloadConversationArtifact, downloadConversationArtifacts });
}
