import { conversationListError } from '../../provider-errors.mjs';
import { sanitizeBrowserText } from '../../privacy-projection.mjs';
import { locationFromConversationUrl } from './location.mjs';

// Reads the list of chats in Gemini's sidebar. It types nothing and opens no chat.
// Its one click is on the sidebar's own switch, when the page says that the sidebar is
// closed and no chat can be read in it. It puts the sidebar back.
//
// What the page does not say is refused, never guessed: a wrong "latest chat" or a
// wrong "no chats" costs the caller more than a refusal, and a refusal carries a
// report that says what to add here.
//
// The live page on 2026-12-25 had 30 [data-test-id="conversation"] rows, each with one
// link to /app/<id> and the same id in one `data-conversation-id`. The other forms it
// reads are the ones in public code on 2026-12-24:
//   a [data-test-id="conversation"] element that names the chat in `jslog`, as
//     "c_<id>" (revivalstack/ai-chat-exporter, reference-html-dom/gemini-sidebar.html);
//   the same element around a link to /app/<id> or /gem/<gem>/<id>, or with
//     `data-conversation-id` on it or on its link (Nagi-ovo/voyager,
//     nativeConversationIds.ts and selector-data/sidebar.json);
//   a plain link to /app/<id> (hirakujira/AI-Chat-Bulk-Deleter, src/selectors.js),
//     here only inside a list of chats: elsewhere in the navigation it can be anything.
// sho7650/obsidian-AI-exporter (e2e/tools/gemini-pick-url.ts) met rows that name no
// chat at all, only a click handler. Those are refused, with a report of what the
// page holds.

const STEADY_READS = 3;

// How old this tool's own page may be before it is loaded again. Google answers a quick
// series of loads with a check that a person must pass (BLOCKED_URLS in adapter.mjs), and
// a page that is still loading would never finish if each call began it anew.
const FRESH_MS = 60_000;
const LOADING_FRESH_MS = 120_000;

// Refusals about a page that cannot be described, or that is not Gemini's.
const NO_REPORT = ['page_did_not_open', 'page_unreadable', 'other_site'];

const isStartPage = (url) => /^https:\/\/gemini\.google\.com(?:\/u\/\d+)?\/(?:app\/?)?(?:[?#]|$)/.test(String(url || ''));

// Places whose links are not the sidebar's: messages, the composer and overlays.
const MESSAGES = ['user-query', 'model-response', 'form', 'dialog', '[role="dialog"]', '[role="menu"]', '[role="textbox"]', '[contenteditable="true"]'];
const NOT_SIDEBAR = [...MESSAGES, 'main', '[role="main"]'];

// The structure report prints only names from these lists. A page can build any other
// name from a chat's title or from the person's name, so those are only counted.
const KNOWN_TEST_IDS = [
  'conversation', 'conversation-title', 'conversation-list', 'conversation-item', 'conversation-link', 'conversations',
  'all-conversations', 'conversations-list', 'overflow-container', 'recent-conversations', 'recent-chats', 'recents',
  'pinned-conversations', 'pinned-chats', 'chat', 'chats', 'chat-item', 'chat-list', 'chat-history', 'history',
  'history-item', 'history-list', 'chats-expandable-section', 'notebooks-expandable-section', 'gems-expandable-section',
  'expandable-section', 'new-chat-button', 'side-nav', 'side-nav-content', 'side-nav-menu-button',
  'side-nav-sparkle-button', 'side-nav-toggle', 'sidebar', 'sidebar-toggle', 'nav-list-item', 'actions-menu-button',
  'show-more-button', 'show-less-button', 'load-more-button', 'see-all-button', 'view-all-button', 'pin-icon',
  'pin-button', 'gems-side-nav-entry-button', 'search-button', 'settings-button', 'prompt-input',
  'bard-mode-menu-button', 'empty-state', 'loading', 'skeleton'
];
const KNOWN_ATTRIBUTES = [
  'id', 'class', 'style', 'href', 'target', 'rel', 'role', 'title', 'name', 'type', 'value', 'tabindex', 'dir', 'lang',
  'hidden', 'disabled', 'inert', 'slot', 'part', 'src', 'alt', 'width', 'height', 'jslog', 'jsaction', 'jscontroller',
  'jsname', 'jsdata', 'jsmodel', 'data-test-id', 'data-testid', 'data-conversation-id', 'data-chat-id', 'data-thread-id',
  'data-item-id', 'data-node-id', 'data-id', 'data-key', 'data-ref', 'data-value', 'data-url', 'data-href', 'data-index',
  'data-item-index', 'data-active', 'data-selected', 'data-state', 'data-ved', 'data-hveid', 'data-mat-icon-name',
  'data-mat-icon-type', 'fonticon', 'storagekey', 'routerlink', 'routerlinkactive', 'ng-version', 'ng-reflect-router-link',
  'mat-button', 'mat-icon-button', 'mat-list-item', 'mat-ripple-loader-class-name', 'mattooltip', 'aria-label',
  'aria-labelledby', 'aria-describedby', 'aria-hidden', 'aria-expanded', 'aria-haspopup', 'aria-controls', 'aria-current',
  'aria-selected', 'aria-busy', 'aria-disabled', 'aria-pressed', 'aria-level', 'aria-setsize', 'aria-posinset'
];
const KNOWN_PATH_PARTS = [
  'app', 'u', 'gem', 'gems', 'share', 'sharing', 'settings', 'search', 'view', 'create', 'edit', 'library',
  'notebook', 'notebooks', 'mystuff', 'saved-info', 'scheduled', 'updates', 'apps', 'extensions', 'download'
];

// Runs in the page. `press: 'open'` clicks the sidebar's switch if the page says that
// the sidebar is closed, and returns how the sidebar stood. `press: 'back'` clicks it
// if the sidebar no longer stands as in `view`. Neither clicks after `before`: a page
// that hung can run this long after its caller gave up. `report` adds a description of
// the page's structure.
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

  // Gemini's ids are 16 hexadecimal digits. The pattern in location.mjs allows more, and
  // words such as /app/gemini-3-launch fit that.
  const chatId = (value) => {
    const id = String(value || '').replace(/^c_/, '');
    return /^[0-9a-f]{12,64}$/.test(id) ? id : null;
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

  // A copy of the list can stand beside the window instead of being hidden.
  const isInWindow = (node) => {
    const box = node.getBoundingClientRect();
    return !window.innerWidth || (box.left + box.width > 0 && box.left < window.innerWidth);
  };
  const isOnShow = (node, parts = [node]) => parts.some((part) => h.visible(part) && isInWindow(part)) && !h.isOccluded(node);

  const isRowHost = (node) => h.matchesAny(node, a.chatRow);
  const rowNodes = () => each([...a.chatRow, 'a[href]']).filter((node) => {
    if (!inSidebar(node) || below(node, a.messages)) return false;
    // One element for each chat: the innermost host, or the link when it is around the
    // host or stands alone.
    if (isRowHost(node)) return !chain(node).slice(1).some(chatLink) && !Array.from(node.querySelectorAll('*')).some(isRowHost);
    return !!chatLink(node) && !below(node, a.chatRow) && (below(node, a.chatList) || each(a.chatRow, node).length > 0);
  });

  const markedPinned = (row, parts, isShown) => {
    const namesPin = (node) => ['data-test-id', 'storagekey', 'class'].some((name) => /(?<!(?:^|[\s_-])(?:non?|not|un)[_-])(?<=^|[\s_-])pinned(?=$|[\s_-])/i.test(attr(node, name)));
    const around = chain(row);
    const end = around.findIndex((node) => h.matchesAny(node, a.sidebar));
    if (around.slice(0, end < 0 ? 1 : end).some(namesPin)) return true;
    return parts.some((node) => {
      if (node === row) return false;
      const steps = chain(node).slice(0, chain(node).indexOf(row));
      // A button that pins a chat carries the same icon as a pinned chat, and a row can
      // hold the icon out of sight. In a closed sidebar no icon is in sight.
      if (steps.some((step) => isButton(step) || step.hasAttribute('hidden') || window.getComputedStyle(step).display === 'none')) return false;
      if (isShown && !h.visible(node)) return false;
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
    const isShown = isOnShow(row, parts);
    const time = parts.find((node) => /^time$/i.test(node.tagName) && Number.isFinite(Date.parse(attr(node, 'datetime'))));
    return {
      id: agreed ? ids[0] : null,
      slot: agreed ? links[0]?.slot ?? null : null,
      title: (titled || wordsOf(row) || labelled || '').slice(0, 4000) || null,
      pinned: markedPinned(row, parts, isShown),
      date: time ? new Date(attr(time, 'datetime')).toISOString() : null,
      shown: isShown
    };
  };

  const switches = () => distinct(each(a.sidebarToggle)
    .filter((node) => !below(node, a.messages))
    .map((node) => (/^button$/i.test(node.tagName) ? node : node.querySelector('button')))
    .filter((node) => node && h.visible(node)));
  const saysOpen = (node) => attr(node, 'aria-expanded') === 'true' || /^close /i.test(attr(node, 'aria-label'));
  const saysClosed = (node) => attr(node, 'aria-expanded') === 'false' || /^open /i.test(attr(node, 'aria-label'));
  const sidebarState = () => {
    const isOpen = switches().some(saysOpen) || each(['.side-nav-open']).length > 0;
    const isClosed = switches().some(saysClosed);
    return isOpen === isClosed ? 'unknown' : isOpen ? 'open' : 'closed';
  };

  const nodes = rowNodes();
  const read = nodes.map(readRow);
  // A page can keep a second copy of the list out of sight. The largest element around a
  // hidden row that holds no row on show is a copy when it names a chat that is on show.
  // Any other hidden row may be a chat that only stands there.
  const shownNodes = nodes.filter((node, index) => read[index].shown);
  const shownIds = read.filter((row) => row.shown && row.id).map((row) => row.id);
  const isInCopy = (row) => {
    const path = chain(row);
    const block = path[path.findIndex((at) => shownNodes.some((other) => at.contains(other))) - 1];
    return !!block && nodes.some((other, index) => block.contains(other) && shownIds.includes(read[index].id));
  };
  const rows = read.map((row, index) => ({ ...row, isCopy: !row.shown && isInCopy(nodes[index]) }));
  const isStray = (node) => inSidebar(node) && !below(node, a.messages) && !nodes.some((row) => row.contains(node));
  const regions = each(a.sidebar).filter((node) => !below(node, a.messages));
  const shownRegions = regions.filter(h.visible);
  const view = JSON.stringify([
    sidebarState(),
    switches().map((node) => [attr(node, 'aria-expanded'), attr(node, 'aria-label')]),
    rows.some((row) => row.shown),
    regions.map((node) => (h.visible(node) ? Math.round(node.getBoundingClientRect().width) : 0))
  ]);

  if (a.press) {
    const isClosed = sidebarState() === 'closed';
    const isDue = Date.now() < a.before && (a.press === 'back' ? view !== a.view && !(isClosed && !rows.some((row) => row.shown)) : isClosed);
    const target = isDue && (switches().find(a.press === 'back' ? saysOpen : saysClosed) || switches()[0]);
    if (target) target.click();
    return { pressed: !!target, view };
  }

  const lists = each(a.chatList).filter((node) => inSidebar(node) && !below(node, a.messages));
  // A closed menu is no folded section.
  const foldedIn = (roots) => roots.flatMap((root) => each(['[aria-expanded="false"]'], root))
    .filter((node) => !node.hasAttribute('aria-haspopup') && !opensMenu(node) && !switches().includes(node)).length;

  // Whether the rows stand in a box that scrolls. Null when no such box is on show.
  const scrolls = (() => {
    const boxes = chain(nodes.at(-1)?.parentElement).filter((node) => node.clientHeight > 0 && /auto|scroll/.test(String(window.getComputedStyle(node).overflowY || '')));
    return boxes.length ? boxes.some((box) => box.scrollHeight > box.clientHeight + 1) : null;
  })();
  // Nothing at all, not even a word or an unknown element, stands in any list.
  const holdsNothing = (list) => !oneLine(list.textContent) && each(['*'], list).every((node) => lists.some((other) => node.contains(other)));
  const state = {
    onSite: location.hostname === a.host,
    isErrorPage: location.protocol === 'chrome-error:',
    // A question can stand on the start page before its chat has an address, or in a
    // chat that gets none. Loading the page again would lose it.
    page: /^(?:\/u\/\d+)?\/(?:app\/?)?$/.test(location.pathname) ? (h.first(a.userTurn) ? 'chat' : 'start') : /^(?:\/u\/\d+)?\/(?:app|gem\/[^/]+)\/[^/]+/.test(location.pathname) ? 'chat' : 'other',
    ageMs: Math.max(0, Math.round(Date.now() - performance.timeOrigin)),
    loadTookMs: Math.round(performance.getEntriesByType('navigation')[0]?.loadEventEnd || 0),
    slot: /^\/u\/(\d+)(?:\/|$)/.exec(location.pathname)?.[1] ?? null,
    readyState: String(document.readyState || ''),
    composer: !!h.first(a.composer),
    // Text alone proves no draft: the prompt box can show words of its own.
    isInUse: document.hasFocus() && !!oneLine(h.textOf(h.first(a.composer))),
    hasSidebar: regions.length > 0,
    signInLink: location.hostname === 'accounts.google.com' || each(['a[href^="https://accounts.google.com/ServiceLogin"]', 'a[href^="https://accounts.google.com/v3/signin"]'])
      .some((node) => h.visible(node) && !below(node, a.messages)),
    signedIn: each(['a[href^="https://accounts.google.com/SignOutOptions"]']).length > 0,
    rows,
    // Chats that the navigation links to outside every list.
    strayIds: distinct(each(['a[href]']).filter(isStray).map((node) => chatLink(node)?.id).filter(Boolean)),
    loading: shownRegions.some((region) => each(['[role="progressbar"]', 'mat-spinner', 'mat-progress-spinner', '[aria-busy="true"]'], region).some(h.visible)),
    more: each(a.chatListMore).some(h.visible),
    folded: foldedIn(regions) > 0,
    scrolls,
    listIsEmpty: lists.length > 0 && lists.every(holdsNothing) && lists.some((list) => chain(list).some((node) => h.matchesAny(node, a.sidebar) && h.visible(node))),
    sidebar: sidebarState(),
    // How the sidebar stands. Compared before and after the click.
    view
  };
  if (!a.report) return state;

  const ID_WORD = '<id>';
  const counted = (values, max) => {
    const counts = new Map();
    for (const value of values) if (value) counts.set(value, (counts.get(value) || 0) + 1);
    return [...counts].sort((x, y) => y[1] - x[1]).slice(0, max).map(([value, count]) => `${value} x${count}`);
  };
  const tagOf = (node) => (/^[a-z][a-z0-9-]{0,40}$/i.test(node.tagName) ? node.tagName.toLowerCase() : '<other>');
  const testIdOf = (node) => {
    const value = attr(node, 'data-test-id');
    return !value || a.knownTestIds.includes(value) ? value : '<other>';
  };
  const attributeNames = (node) => node.getAttributeNames().map((name) => (
    a.knownAttributes.includes(name) ? name : /^_ng(?:host|content)(?=-)/.exec(name)?.[0] ?? '<other>'));
  const linkShape = (node) => {
    if (!node.hasAttribute('href')) return null;
    const url = sameSite(node);
    if (!url) return '<other site>';
    return `/${url.pathname.split('/').filter(Boolean).map((part) => (a.knownPathParts.includes(part) ? part
      : /^\d{1,2}$/.test(part) ? '<n>' : chatId(part) ? ID_WORD : '<other>')).join('/')}`;
  };
  // Which attributes hold something shaped like a chat id, and in which form.
  const idsIn = (node) => attributeNames(node).map((name, index) => {
    if (name === 'href') return null;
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
      page: state.page,
      framework: each(['[ng-version]']).length ? 'angular' : all.some((node) => Object.keys(node).some((name) => name.startsWith('__react'))) ? 'react' : null,
      readyState: state.readyState,
      composer: state.composer,
      sidebar: state.sidebar,
      sidebarSwitches: switches().length,
      navigationRegions: regions.length,
      navigationRegionsShown: shownRegions.length,
      chatLists: lists.length,
      foldedSections: foldedIn(regions),
      rows: nodes.length,
      rowsShown: rows.filter((row) => row.shown).length,
      rowsWithTitle: rows.filter((row) => row.title).length,
      rowsWithId: rows.filter((row) => row.id).length,
      rowsOutsideNavigation: each(a.chatRow).filter((node) => !inSidebar(node)).length,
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
  const all = state.rows.map((row) => ({ ...row, chatUrl: row.id ? chatUrlOf(row, state.slot) : null }));
  const shown = all.filter((row) => row.shown);
  // Beside rows on show, a row out of sight keeps its place without its link, unless it
  // belongs to a second copy of the list.
  let rows = !shown.length ? all : all.filter((row) => !row.isCopy).map((row) => (row.shown ? row : { ...row, chatUrl: null }));
  const named = rows.map((row) => row.chatUrl).filter(Boolean);
  // With no row on show and a chat named twice, nothing says which copy is current.
  if (!shown.length && new Set(named).size < named.length) rows = [];
  const lastNamed = rows.findLastIndex((row) => row.chatUrl);
  const seen = new Set();
  const placed = rows.filter((row, index) => {
    // An empty row after the last named one is a place the page has not filled.
    if (!row.chatUrl) return row.title !== null || index < lastNamed;
    if (seen.has(row.chatUrl)) return false;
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
  const accounts = [...new Set(placed.filter((row) => row.chatUrl).map((row) => Number(row.slot ?? state.slot ?? 0)))];
  const latest = placed.find((row) => !row.pinned);
  const strays = (state.strayIds || []).some((id) => !placed.some((row) => row.id === id));
  return {
    conversations,
    unreadablePositions,
    latestMayBeLeftOut: strays || (!!latest && !latest.chatUrl),
    accountIndex: accounts.length === 1 ? accounts[0] : null,
    unfilled: rows.some((row) => !row.chatUrl && row.title === null),
    leftOut: strays || rows.length < all.length
  };
}

// What the work gives within `ms`: undefined when it gives nothing in that time, null
// when it fails. A page that is still loading can refuse a script, and a page that
// hangs never answers one.
async function within(ms, work) {
  let timer = null;
  const givenUp = new Promise((resolve) => { timer = setTimeout(resolve, ms, undefined); });
  try {
    return await Promise.race([Promise.resolve().then(work).then((value) => value ?? null, () => null), givenUp]);
  } finally {
    clearTimeout(timer);
  }
}

export function createGeminiConversations({ selectors, startUrl }) {
  const args = Object.freeze({
    ...selectors,
    host: 'gemini.google.com',
    messages: [...MESSAGES, ...selectors.userTurn, ...selectors.assistantTurn],
    notSidebar: [...NOT_SIDEBAR, ...selectors.userTurn, ...selectors.assistantTurn],
    knownTestIds: KNOWN_TEST_IDS,
    knownAttributes: KNOWN_ATTRIBUTES,
    knownPathParts: KNOWN_PATH_PARTS
  });

  // `ownTab` says that the tab is this tool's own, so an old page may be loaded again.
  // A tab that the caller names is read as it stands.
  // `report` adds the structure report to a list that could be read.
  async function list(ctx, { ownTab = false, report = false } = {}) {
    const { conversationListMs: waitMs, conversationReadMs: readMs, conversationCallMs: callMs, pollMs } = ctx.timings;
    const tryRead = (extra = {}) => within(readMs, () => ctx.evalScript(readSidebar, { ...args, ...extra }));
    const press = (which, view = null) => tryRead({ press: which, view, before: Date.now() + readMs });
    const challengeKind = async () => {
      const found = await within(readMs, () => ctx.core.detectChallenge());
      return found?.kind === 'login' && found.indicators?.authInput ? 'password' : found?.kind ?? null;
    };
    const refuse = async (code, data = {}) => {
      const isGemini = code !== 'conversations_signed_out' && code !== 'conversations_page_blocked' && !NO_REPORT.includes(data.reason);
      const structure = isGemini ? (await tryRead({ report: true }))?.structure : null;
      // Only a tab that the caller named is named back. A caller that went on in the
      // tool's own tab would take it off the list for all others.
      throw conversationListError(code, { vendorId: 'gemini', ...(ownTab ? {} : { tabId: ctx.tabId }), ...data, ...(structure ? { structure } : {}) });
    };

    // The page to load again, or why an old one is read as it is. Only a page that nobody
    // can be busy with is replaced: Gemini's start page without a person writing in it, a
    // question to one or a chat, or the browser's page for a failed load.
    const pageToLoad = async () => {
      const state = await tryRead();
      if (!state) return isStartPage(await within(readMs, () => ctx.core.getUrl())) ? { url: startUrl } : {};
      if (state.isErrorPage) return { url: startUrl };
      const isLoading = state.loading || state.readyState !== 'complete';
      // Counted from the end of the load, or a page that is slow to load is old at once.
      if (isLoading ? state.ageMs <= LOADING_FRESH_MS : state.ageMs - state.loadTookMs <= FRESH_MS) return {};
      if (!state.onSite || state.page !== 'start') return { keptBecause: 'other_page' };
      if (state.isInUse) return { keptBecause: 'in_use' };
      if (['captcha', 'ui', 'password'].includes(await challengeKind())) return { keptBecause: 'question' };
      return { url: state.slot === null ? startUrl : `https://${args.host}/u/${state.slot}/app` };
    };
    const { url = null, keptBecause = null } = ownTab ? await pageToLoad() : {};
    if (url) {
      try {
        await ctx.core.navigate(url);
      } catch {
        await refuse('conversations_not_loaded', { reason: 'page_did_not_open' });
      }
    }

    // The most this can take, however slowly the page answers.
    const end = Date.now() + callMs;
    let deadline = Date.now() + waitMs;
    let state = null;
    let viewBefore = null;
    let clickAnswered = true;
    let previous = null;
    let steady = 0;
    let login = 0;
    // Counted from the start and again from the click, so that a machine too slow for
    // the time limit still gives the page a fair look.
    let reads = 0;
    let unanswered = 0;
    try {
      for (;;) {
        ctx.assertAttemptActive();
        state = await tryRead();
        reads += 1;
        unanswered = state === undefined ? unanswered + 1 : 0;
        const chats = state?.onSite ? chatsFrom(state) : null;
        const reading = JSON.stringify([state?.sidebar, state?.loading, state?.rows]);
        steady = state && reading === previous ? steady + 1 : 1;
        previous = reading;
        const hasChats = !!chats?.conversations.length;
        if (state && !hasChats) {
          const kind = await challengeKind();
          if (kind === 'captcha' || kind === 'ui') await refuse('conversations_page_blocked', { kind });
          // A signed-in page can offer to sign in to one more account.
          login = !state.signedIn && (kind === 'login' || kind === 'password' || state.signInLink) ? login + 1 : 0;
          if (login >= STEADY_READS) await refuse('conversations_signed_out');
        }

        const mayOpen = viewBefore === null && !chats?.conversations.some((chat) => chat.title) &&
          !!state?.onSite && state.sidebar === 'closed' && state.readyState === 'complete' && !login;
        if (mayOpen && steady >= STEADY_READS) {
          viewBefore = state.view;
          const click = await press('open');
          clickAnswered = !!click;
          if (click?.pressed === false) viewBefore = '';
          deadline = Math.max(deadline, Date.now() + waitMs / 3);
          reads = 0;
          steady = 0;
          continue;
        }

        const isLate = Date.now() >= end || (Date.now() >= deadline && (reads >= 2 * STEADY_READS || unanswered >= 2));
        // Pinned chats can show before the others do.
        const isWhole = hasChats && !state.loading && !chats.unreadablePositions.length &&
          chats.conversations.some((chat) => chat.title) && chats.conversations.some((chat) => chat.pinned !== true);
        if (hasChats && (isLate || (isWhole && steady >= STEADY_READS))) {
          const structure = report ? (await tryRead({ report: true }))?.structure : null;
          return { ...listed(state, chats), ...(keptBecause ? { keptBecause } : {}), ...(structure ? { structure } : {}) };
        }
        if (isLate) await refuseWithoutRows({ state, chats, refuse, waitMs, clickAnswered });
        await ctx.sleep(pollMs);
      }
    } finally {
      // The page itself compares how the sidebar stands, so nothing can come between.
      if (viewBefore) for (let tries = 0; tries < 3 && !(await press('back', viewBefore)); tries += 1);
    }
  }

  function listed(state, { unfilled, leftOut, ...chats }) {
    return {
      ...chats,
      pageAgeSeconds: Math.round(state.ageMs / 1000),
      mayBeIncomplete: state.scrolls !== false || state.more || state.loading || state.folded || unfilled || leftOut ||
        !chats.conversations.some((chat) => chat.pinned !== true)
    };
  }

  // No chat could be read in the time given.
  async function refuseWithoutRows({ state, chats, refuse, waitMs, clickAnswered }) {
    const waited = { waitedMs: waitMs };
    if (!state) return await refuse('conversations_not_loaded', { reason: 'page_unreadable', ...waited });
    if (state.isErrorPage) return await refuse('conversations_not_loaded', { reason: 'page_did_not_open' });
    if (!state.onSite) return await refuse('conversations_not_loaded', { reason: 'other_site' });
    if (state.readyState !== 'complete' || state.loading) return await refuse('conversations_not_loaded', { reason: 'still_loading', ...waited });
    if (!state.composer && !state.hasSidebar) return await refuse('conversations_not_loaded', { reason: 'not_the_app' });
    if (chats.unreadablePositions.length) return await refuse('conversations_page_changed', { reason: 'rows_without_links' });
    if (state.sidebar === 'closed' && !clickAnswered) return await refuse('conversations_not_loaded', { reason: 'page_unreadable', ...waited });
    if (state.sidebar === 'closed') return await refuse('conversations_page_changed', { reason: 'sidebar_closed' });
    if (chats.unfilled) return await refuse('conversations_not_loaded', { reason: 'rows_empty', ...waited });
    if (state.listIsEmpty && state.signedIn && state.sidebar === 'open' && !state.folded && !state.more) return await refuse('conversations_none_shown');
    return await refuse('conversations_page_changed', { reason: 'no_rows_found' });
  }

  return Object.freeze({ list });
}
