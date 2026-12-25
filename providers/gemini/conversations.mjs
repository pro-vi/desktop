import { conversationListError } from '../../provider-errors.mjs';
import { sanitizeBrowserText } from '../../privacy-projection.mjs';
import { locationFromConversationUrl } from './location.mjs';

// Reads the list of chats in Gemini's sidebar. It types nothing and opens no chat.
// Its one click is on the sidebar's own switch, when a closed sidebar shows no chat,
// and it puts the sidebar back.
//
// No one has recorded the signed-in sidebar for this reader. The forms it reads are
// the ones in public code on 2026-12-24:
//   a [data-test-id="conversation"] element that names the chat in `jslog`, as
//     "c_<id>" (revivalstack/ai-chat-exporter, reference-html-dom/gemini-sidebar.html);
//   the same element around a link to /app/<id> or /gem/<gem>/<id>, or with
//     `data-conversation-id` on it or on its link (Nagi-ovo/voyager,
//     nativeConversationIds.ts and selector-data/sidebar.json);
//   a plain link to /app/<id> inside the navigation
//     (hirakujira/AI-Chat-Bulk-Deleter, src/selectors.js).
// sho7650/obsidian-AI-exporter (e2e/tools/gemini-pick-url.ts) met rows that name no
// chat at all, only a click handler. Those are refused, with a report of what the
// page holds.

const STEADY_READS = 3;

// Places whose links are not the sidebar's: messages, the composer and overlays.
const MESSAGES = ['user-query', 'model-response', 'form', 'dialog', '[role="dialog"]', '[role="menu"]', '[role="textbox"]', '[contenteditable="true"]'];
const NOT_SIDEBAR = [...MESSAGES, 'main', '[role="main"]'];

// The structure report shows these as they are. In any other value, words that the
// element also shows as text are left out, because a value can be made from a title.
const KNOWN_TEST_IDS = [
  'conversation', 'conversation-title', 'all-conversations', 'conversations-list', 'overflow-container',
  'chats-expandable-section', 'notebooks-expandable-section', 'new-chat-button', 'side-nav-menu-button',
  'side-nav-sparkle-button', 'actions-menu-button', 'show-more-button', 'load-more-button',
  'gems-side-nav-entry-button', 'prompt-input', 'bard-mode-menu-button'
];
const KNOWN_PATH_PARTS = [
  'app', 'u', 'gem', 'gems', 'share', 'sharing', 'settings', 'search', 'view', 'create', 'edit', 'library',
  'notebook', 'notebooks', 'mystuff', 'saved-info', 'scheduled', 'updates', 'apps', 'extensions', 'download'
];

// Runs in the page. With `press`, clicks the sidebar's switch first: 'open' unless the
// page says that the sidebar is open, 'back' in any case. With `report`, adds a
// description of the page's structure that holds no text, address or whole attribute.
export function readSidebar(a, h) {
  const each = (selectors, root = document) => Array.from(root.querySelectorAll(selectors.join(', ')));
  const attr = (node, name) => String(node.getAttribute(name) || '');
  const below = (node, selectors) => h.insideAny(node, selectors);
  const chain = (node) => {
    const out = [];
    for (let at = node; at; at = at.parentElement) out.push(at);
    return out;
  };
  const inSidebar = (node) => {
    const nearest = chain(node).find((at) => h.matchesAny(at, a.sidebar) || h.matchesAny(at, a.notSidebar));
    return !!nearest && h.matchesAny(nearest, a.sidebar);
  };
  const distinct = (values) => [...new Set(values)];
  const oneLine = (value) => String(value || '').replace(/[\s\u0000-\u001f\u007f]+/g, ' ').trim();

  // A digit and eight characters keep words such as /app/download out. The caller
  // checks the pattern of location.mjs on top.
  const chatId = (value) => {
    const id = String(value || '').replace(/^c_/, '');
    return /^(?=.*\d)[A-Za-z0-9][A-Za-z0-9_-]{7,127}$/.test(id) ? id : null;
  };
  const sameSite = (node) => {
    try {
      const url = new URL(attr(node, 'href'), location.href);
      return url.protocol === 'https:' && url.hostname === location.hostname ? url : null;
    } catch {
      return null;
    }
  };
  const chatLink = (node) => {
    if (!node.hasAttribute('href')) return null;
    const match = /^(?:\/u\/(\d+))?\/(?:app|gem\/[^/]+)\/([^/]+)\/?$/.exec(sameSite(node)?.pathname || '');
    const id = chatId(match?.[2]);
    return id ? { id, slot: match[1] ?? null } : null;
  };

  const isButton = (node) => /button$/i.test(node.tagName) || attr(node, 'role') === 'button';
  const isIcon = (node) => /icon$/i.test(node.tagName) || node.hasAttribute('fonticon') || node.hasAttribute('data-mat-icon-name') ||
    /(?:^|[\s-])(?:symbols|mat-icon|material-icons)/.test(attr(node, 'class'));
  const opensMenu = (node) => isButton(node) && [node, ...node.querySelectorAll('*')].some((inner) => inner.hasAttribute('aria-haspopup'));
  const isSkipped = (node) => /^(?:svg|style|script|template|time)$/i.test(node.tagName) || isIcon(node) || opensMenu(node);
  const wordsOf = (root) => {
    const pieces = [];
    const walk = (node) => {
      for (const child of Array.from(node.childNodes || [])) {
        if (child.nodeType === 3) pieces.push(oneLine(child.textContent));
        else if (child.nodeType === 1 && !isSkipped(child)) walk(child);
      }
    };
    walk(root);
    const shown = pieces.filter(Boolean);
    // An icon drawn from its name, in an element that does not say so.
    const words = shown.filter((piece) => !/^[a-z]+(?:_[a-z0-9]+)+$/.test(piece));
    return oneLine((words.length ? words : shown).join(' '));
  };

  const isRowHost = (node) => h.matchesAny(node, a.chatRow);
  const rowNodes = () => {
    const out = [];
    for (const node of each([...a.chatRow, 'a[href]'])) {
      if (below(node, a.messages)) continue;
      if (isRowHost(node)) {
        // Of rows inside one another, the innermost is the chat.
        if (!Array.from(node.querySelectorAll('*')).some(isRowHost)) out.push(node);
      } else if (chatLink(node) && inSidebar(node) && !below(node, a.chatRow)) {
        out.push(node);
      }
    }
    return out;
  };

  const markedPinned = (row, parts) => {
    const namesPin = (node) => ['data-test-id', 'storagekey', 'class'].some((name) => /(?:^|[\s_-])pinned(?:$|[\s_-])/i.test(attr(node, name)));
    const around = chain(row);
    const end = around.findIndex((node) => h.matchesAny(node, a.sidebar));
    if (around.slice(0, end < 0 ? 1 : end).some(namesPin)) return true;
    return parts.some((node) => {
      if (node === row) return false;
      const steps = chain(node);
      // A button that pins a chat carries the same icon as a pinned chat.
      if (steps.slice(0, steps.indexOf(row)).some(isButton)) return false;
      const icon = attr(node, 'fonticon') || attr(node, 'data-mat-icon-name') || (isIcon(node) ? oneLine(node.textContent) : '');
      return namesPin(node) || /^(?:push_pin|keep)(?:_fill(?:ed)?)?$/.test(icon);
    });
  };

  const readRow = (row) => {
    const parts = [row, ...row.querySelectorAll('*')];
    const links = parts.map(chatLink).filter(Boolean);
    const linkIds = distinct(links.map((link) => link.id));
    const otherIds = distinct(parts.flatMap((node) => [
      chatId(attr(node, 'data-conversation-id')),
      ...[...attr(node, 'jslog').matchAll(/(?:^|[^A-Za-z0-9])(c_[A-Za-z0-9_-]+)/g)].map((match) => chatId(match[1]))
    ]).filter(Boolean));
    const ids = linkIds.length ? linkIds : otherIds;
    // Two chats named in one row, or a link and an attribute that disagree, name none.
    const agreed = ids.length === 1 && (!otherIds.length || otherIds.includes(ids[0]));
    const titled = parts.filter((node) => h.matchesAny(node, a.chatTitle)).map(wordsOf).find(Boolean);
    const labelled = parts.filter((node) => node === row || node.hasAttribute('href'))
      .map((node) => oneLine(attr(node, 'aria-label') || attr(node, 'title'))).find(Boolean);
    const time = parts.find((node) => /^time$/i.test(node.tagName) && Number.isFinite(Date.parse(attr(node, 'datetime'))));
    return {
      id: agreed ? ids[0] : null,
      slot: agreed ? links[0]?.slot ?? null : null,
      title: (titled || wordsOf(row) || labelled || '').slice(0, 4000) || null,
      pinned: markedPinned(row, parts),
      date: time ? new Date(attr(time, 'datetime')).toISOString() : null,
      shown: h.visible(row)
    };
  };

  const toggles = () => distinct(each(a.sidebarToggle)
    .filter((node) => !below(node, a.messages))
    .map((node) => (/^button$/i.test(node.tagName) ? node : node.querySelector('button')))
    .filter((node) => node && h.visible(node)));
  const sidebarState = (toggle) => {
    const expanded = toggle && attr(toggle, 'aria-expanded');
    if (expanded === 'true' || /^close /i.test(attr(toggle || document.body, 'aria-label')) || each(['.side-nav-open']).length) return 'open';
    if (expanded === 'false' || /^open /i.test(attr(toggle || document.body, 'aria-label'))) return 'closed';
    return 'unknown';
  };

  let pressed = false;
  if (a.press) {
    const toggle = toggles()[0];
    if (toggle && (a.press === 'back' || sidebarState(toggle) !== 'open')) {
      toggle.click();
      pressed = true;
    }
    return { pressed };
  }

  const nodes = rowNodes();
  const rows = nodes.filter((node) => !node.hasAttribute('hidden') && attr(node, 'aria-hidden') !== 'true').map(readRow);
  const regions = each(a.sidebar).filter((node) => !below(node, a.messages));
  const shownRegions = regions.filter(h.visible);
  const lists = each(a.chatList).filter((node) => !below(node, a.messages));
  // A closed menu is no folded section.
  const foldedIn = (roots) => roots.flatMap((root) => each(['[aria-expanded="false"]'], root))
    .filter((node) => !node.hasAttribute('aria-haspopup') && !opensMenu(node)).length;
  const toggle = toggles()[0] || null;

  // Whether the rows stand in a box that scrolls. Null when no such box is found.
  const scrolls = (() => {
    const boxes = chain(nodes.at(-1)?.parentElement).filter((node) => /auto|scroll/.test(String(window.getComputedStyle(node).overflowY || '')));
    return boxes.length ? boxes.some((box) => box.scrollHeight > box.clientHeight + 1) : null;
  })();
  const isMore = (node) => h.matchesAny(node, a.chatListMore);
  const itemsIn = (list) => each(['a[href]', 'button', 'li', '[role="button"]', '[role="link"]', '[role="listitem"]', '[jslog]', '[data-test-id]'], list)
    .filter((node) => !node.hasAttribute('aria-expanded') && !isMore(node));
  const state = {
    onSite: location.hostname === a.host,
    slot: /^\/u\/(\d+)(?:\/|$)/.exec(location.pathname)?.[1] ?? null,
    readyState: String(document.readyState || ''),
    composer: !!h.first(a.composer),
    signInLink: location.hostname === 'accounts.google.com' || each(['a[href^="https://accounts.google.com/ServiceLogin"]', 'a[href^="https://accounts.google.com/v3/signin"]'])
      .some((node) => h.visible(node) && !below(node, a.messages)),
    signedIn: each(['a[href^="https://accounts.google.com/SignOutOptions"]']).length > 0,
    rows,
    loading: shownRegions.some((region) => each(['[role="progressbar"]', 'mat-spinner', 'mat-progress-spinner', '[aria-busy="true"]'], region).some(h.visible)),
    more: each(a.chatListMore).some(h.visible),
    folded: foldedIn(lists) > 0,
    scrolls,
    listIsEmpty: lists.length > 0 && lists.every((list) => !itemsIn(list).length) && lists.some((list) => chain(list).some((node) => h.matchesAny(node, a.sidebar) && h.visible(node))),
    sidebar: sidebarState(toggle),
    hasToggle: !!toggle,
    // Compared before and after the click, to know whether it changed anything.
    view: JSON.stringify([rows.some((row) => row.shown), toggle && attr(toggle, 'aria-expanded'), toggle && attr(toggle, 'aria-label'), each(['.side-nav-open']).length, shownRegions.length])
  };
  if (!a.report) return state;

  const ID_WORD = '<id>';
  const counted = (values, max) => {
    const counts = new Map();
    for (const value of values) if (value) counts.set(value, (counts.get(value) || 0) + 1);
    return [...counts].sort((x, y) => y[1] - x[1]).slice(0, max).map(([value, count]) => `${value} x${count}`);
  };
  const tagOf = (node) => (/^[a-z][a-z0-9-]{0,40}$/i.test(node.tagName) ? node.tagName.toLowerCase() : '<other>');
  const looksLikeId = (word) => /\d.*\d.*\d.*\d/.test(word) || (word.length >= 8 && /\d/.test(word));
  const testIdOf = (node) => {
    const value = attr(node, 'data-test-id');
    if (!value || a.knownTestIds.includes(value)) return value;
    if (!/^[a-z0-9_:. -]{1,80}$/i.test(value)) return '<other>';
    const shown = new Set(oneLine([node.textContent, attr(node, 'aria-label'), attr(node, 'title')].join(' ')).toLowerCase().split(/[^\p{L}\p{N}]+/u));
    return value.split(/([-_:. ]+)/).map((word) => (looksLikeId(word) ? ID_WORD : shown.has(word.toLowerCase()) && /\w/.test(word) ? '<text>' : word)).join('');
  };
  const attributeNames = (node) => node.getAttributeNames().map((name) => {
    const plain = name.replace(/^_ng(host|content)-.*$/, '_ng$1');
    return /^[a-z_:@*([.#][\w:.()[\]-]{0,40}$/i.test(plain) && !looksLikeId(plain) ? plain : '<other>';
  });
  const linkShape = (node) => {
    if (!node.hasAttribute('href')) return null;
    const url = sameSite(node);
    if (!url) return '<other site>';
    return `/${url.pathname.split('/').filter(Boolean).map((part) => (a.knownPathParts.includes(part) ? part
      : /^\d{1,2}$/.test(part) ? '<n>' : chatId(part) ? ID_WORD : '<other>')).join('/')}`;
  };
  // Which attributes hold something shaped like a chat id, and in which form.
  const idsIn = (node) => attributeNames(node).map((name, index) => {
    if (name === 'href' || name === '<other>') return null;
    const value = attr(node, node.getAttributeNames()[index]);
    return /(?:^|[^A-Za-z0-9])c_[0-9a-f]{12,}/i.test(value) ? `${name}=c_<id>` : /(?:^|[^A-Za-z0-9])[0-9a-f]{16}(?:$|[^A-Za-z0-9])/i.test(value) ? `${name}=<id>` : null;
  });
  const all = each(['*'], document.body).filter((node) => !below(node, a.messages) && !/^(?:script|style|path)$/i.test(node.tagName)).slice(0, 20_000);
  const groups = [];
  for (const parent of all) {
    const byTag = new Map();
    for (const child of Array.from(parent.children)) byTag.set(tagOf(child), [...(byTag.get(tagOf(child)) || []), child]);
    for (const [tag, items] of byTag) if (items.length > 1) groups.push({ parent, tag, items, near: inSidebar(parent) });
  }
  groups.sort((x, y) => Number(y.near) - Number(x.near) || y.items.length - x.items.length);
  const linksAnywhere = all.filter(chatLink);
  return {
    ...state,
    structure: {
      page: /^(?:\/u\/\d+)?\/app\/?$/.test(location.pathname) ? 'start' : /^(?:\/u\/\d+)?\/(?:app|gem\/[^/]+)\/[^/]+/.test(location.pathname) ? 'chat' : 'other',
      framework: each(['[ng-version]']).length ? 'angular' : all.some((node) => Object.keys(node).some((name) => name.startsWith('__react'))) ? 'react' : null,
      readyState: state.readyState,
      composer: state.composer,
      sidebar: state.sidebar,
      sidebarSwitch: state.hasToggle,
      navigationRegions: regions.length,
      navigationRegionsShown: shownRegions.length,
      chatLists: lists.length,
      foldedSections: foldedIn(regions),
      rows: nodes.length,
      rowsShown: rows.filter((row) => row.shown).length,
      rowsWithTitle: rows.filter((row) => row.title).length,
      rowsWithId: rows.filter((row) => row.id).length,
      chatLinksInNavigation: linksAnywhere.filter(inSidebar).length,
      chatLinksElsewhere: linksAnywhere.filter((node) => !inSidebar(node)).length,
      shadowRoots: all.filter((node) => node.shadowRoot).length,
      frames: each(['iframe']).length,
      idFound: linksAnywhere.length > 0 || all.some((node) => idsIn(node).some(Boolean)),
      idAttributes: counted(all.flatMap(idsIn), 12),
      linkShapes: counted(all.map(linkShape), 15),
      testIds: counted(all.map(testIdOf), 40),
      repeated: groups.slice(0, 4).map(({ parent, tag, items, near }) => {
        const inside = items.slice(0, 5).flatMap((item) => [item, ...item.querySelectorAll('*')]);
        return {
          in: tagOf(parent),
          item: `${tag} x${items.length}`,
          inNavigation: near,
          shown: items.filter(h.visible).length,
          withText: items.filter((item) => oneLine(item.textContent)).length,
          attributes: distinct(items.slice(0, 5).flatMap(attributeNames)).slice(0, 20),
          tagsInside: distinct(inside.map(tagOf)).slice(0, 20),
          attributesInside: distinct(inside.flatMap(attributeNames)).slice(0, 30)
        };
      })
    }
  };
}

// The row's own link decides the account. A row that names only the chat belongs to
// the account the page is on.
function chatUrlOf(row, pageSlot) {
  const slot = row.slot ?? pageSlot;
  try {
    return locationFromConversationUrl(`https://gemini.google.com${slot === null ? '' : `/u/${slot}`}/app/${row.id}`).conversationUrl;
  } catch {
    return null;
  }
}

// The chats in the page's order. A row that shows a chat but names none keeps its
// place, so that the rows after it are not taken for the first.
export function chatsFrom(state) {
  const rows = state.rows.map((row) => ({ ...row, chatUrl: row.id ? chatUrlOf(row, state.slot) : null }));
  const shownIds = new Set(rows.filter((row) => row.shown && row.chatUrl).map((row) => row.chatUrl));
  const lastNamed = rows.findLastIndex((row) => row.chatUrl);
  const seen = new Set();
  const placed = rows.filter((row, index) => {
    // An unnamed row that is hidden, or empty after the last named one, is a place
    // the page has not filled.
    if (!row.chatUrl) return row.shown && (row.title !== null || index < lastNamed);
    // A second copy of the list can stand hidden beside the one on show.
    if (seen.has(row.chatUrl) || (!row.shown && shownIds.has(row.chatUrl))) return false;
    seen.add(row.chatUrl);
    return true;
  });
  const marksPins = placed.some((row) => row.pinned);
  const conversations = [];
  const unreadablePositions = [];
  placed.forEach((row, index) => {
    const position = index + 1;
    if (!row.chatUrl) return unreadablePositions.push(position);
    conversations.push({
      position,
      // Without a mark on any row, the page does not say.
      pinned: marksPins ? row.pinned : null,
      title: sanitizeBrowserText(row.title || '') || null,
      chatUrl: row.chatUrl,
      ...(row.date ? { date: row.date } : {})
    });
  });
  return { conversations, unreadablePositions, unfilled: rows.some((row) => !row.chatUrl && row.title === null) };
}

export function createGeminiConversations({ selectors, startUrl }) {
  const args = Object.freeze({
    ...selectors,
    host: 'gemini.google.com',
    messages: [...MESSAGES, ...selectors.userTurn, ...selectors.assistantTurn],
    notSidebar: [...NOT_SIDEBAR, ...selectors.userTurn, ...selectors.assistantTurn],
    knownTestIds: KNOWN_TEST_IDS,
    knownPathParts: KNOWN_PATH_PARTS
  });

  // `reload` opens Gemini's start page first, for a tab that may show an old list.
  async function list(ctx, { reload = false } = {}) {
    const waitMs = ctx.timings.conversationListMs;
    const deadline = Date.now() + waitMs;
    // A page that is still loading can refuse a script.
    const tryRead = (extra = {}) => ctx.evalScript(readSidebar, { ...args, ...extra }).catch(() => null);
    const refuse = async (code, data = {}) => {
      const structure = code === 'conversations_not_loaded' || code === 'conversations_page_changed' ? (await tryRead({ report: true }))?.structure : null;
      throw conversationListError(code, { vendorId: 'gemini', tabId: ctx.tabId, ...data, ...(structure ? { structure } : {}) });
    };

    if (reload) {
      try {
        await ctx.core.navigate(startUrl);
      } catch {
        await refuse('conversations_not_loaded', { reason: 'page_did_not_open' });
      }
    }

    let state = null;
    let viewBefore = null;
    let previous = null;
    let steady = 0;
    let login = 0;
    // Counted from the start and again from the click, so that a machine too slow for
    // the time limit still gives the page a fair look.
    let reads = 0;
    try {
      for (;;) {
        ctx.assertAttemptActive();
        state = await tryRead();
        reads += 1;
        const chats = state?.onSite ? chatsFrom(state) : null;
        const reading = JSON.stringify([state?.sidebar, state?.loading, state?.rows]);
        steady = state && reading === previous ? steady + 1 : 1;
        previous = reading;
        const late = Date.now() >= deadline && reads >= 2 * STEADY_READS;
        if (chats?.conversations.length) {
          const { conversations } = chats;
          // Pinned chats can show before the others do.
          const isWhole = !state.loading && !chats.unreadablePositions.length &&
            conversations.some((chat) => chat.title) && conversations.some((chat) => chat.pinned !== true);
          if (late || (isWhole && steady >= STEADY_READS)) return listed(state, chats);
        } else {
          const challenge = await ctx.core.detectChallenge().catch(() => null);
          if (challenge?.kind === 'captcha' || challenge?.kind === 'ui') await refuse('conversations_page_blocked', { kind: challenge.kind });
          login = challenge?.kind === 'login' || state?.signInLink ? login + 1 : 0;
          if (login >= STEADY_READS) await refuse('conversations_signed_out');
          if (late) return await settleWithoutRows({ state, chats, refuse, waitMs });
        }
        const showsTitles = chats?.conversations.some((chat) => chat.title);
        // In a language other than English the page may not say that its sidebar is
        // open, and this click would close it. So it comes later there.
        const isDue = state?.sidebar === 'closed' || Date.now() >= deadline - waitMs / 2;
        if (!showsTitles && viewBefore === null && isDue && steady >= STEADY_READS && state.onSite && state.hasToggle && state.readyState === 'complete' && !login) {
          viewBefore = state.view;
          reads = 0;
          if ((await tryRead({ press: 'open' }))?.pressed === false) viewBefore = '';
        }
        await ctx.sleep(ctx.timings.pollMs);
      }
    } finally {
      // Only what this call opened is closed again.
      if (viewBefore) {
        const now = await tryRead();
        if (now?.onSite && now.view !== viewBefore) await tryRead({ press: 'back' });
      }
    }
  }

  function listed(state, { conversations, unreadablePositions, unfilled }) {
    return {
      status: 'listed',
      accountIndex: Number(state.slot ?? 0),
      conversations,
      unreadablePositions,
      mayBeIncomplete: state.scrolls !== false || state.more || state.loading || state.folded || unfilled ||
        !conversations.some((chat) => chat.pinned !== true)
    };
  }

  // No chat could be read in the time given. An empty list counts as "no chats" only
  // when a signed-in page shows the list and nothing in it.
  async function settleWithoutRows({ state, chats, refuse, waitMs }) {
    const waited = { waitedMs: waitMs };
    if (!state) return await refuse('conversations_not_loaded', { reason: 'page_unreadable', ...waited });
    if (!state.onSite) return await refuse('conversations_not_loaded', { reason: 'other_site', ...waited });
    if (state.readyState !== 'complete' || state.loading) return await refuse('conversations_not_loaded', { reason: 'still_loading', ...waited });
    if (chats.unreadablePositions.length) return await refuse('conversations_page_changed', { reason: 'rows_without_links' });
    if (chats.unfilled) return await refuse('conversations_not_loaded', { reason: 'rows_empty', ...waited });
    if (state.listIsEmpty && state.signedIn && state.sidebar !== 'closed' && !state.folded && !state.more) {
      return { status: 'no_chats', accountIndex: Number(state.slot ?? 0), conversations: [], unreadablePositions: [], mayBeIncomplete: false };
    }
    if (state.sidebar === 'closed') return await refuse('conversations_page_changed', { reason: 'sidebar_closed' });
    return await refuse('conversations_page_changed', { reason: 'no_rows_found' });
  }

  return Object.freeze({ list });
}
