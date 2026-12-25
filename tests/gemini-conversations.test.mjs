import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import { CONVERSATION_LIST_ERRORS } from '../provider-errors.mjs';
import { sanitizeErrorPayload } from '../privacy-projection.mjs';
import { ProviderCore } from '../provider-core.mjs';
import { parseEntryTarget } from '../provider-location.mjs';
import { BUILTIN_PROVIDER_ADAPTERS } from '../providers/builtins.mjs';
import { PROVIDER_DESCRIPTORS } from '../providers/descriptors.mjs';
import { geminiAdapter } from '../providers/gemini/adapter.mjs';
import { ACCOUNT, CHATS, COMPOSER, OPEN_SWITCH, SIGN_IN, jslogRow, linkRow, liveRow, plainRow, sidebar, sidebarPage } from './fixtures/gemini-sidebar.mjs';
import { unsupportedSelectors } from './fixtures/html-page.mjs';
import { FAST_TIMINGS } from './fixtures/provider-fake-dom.mjs';

after(() => assert.deepEqual([...unsupportedSelectors], [], 'the fixture understood every selector'));

const coreFor = (page, timings = {}) => new ProviderCore({ page, adapter: geminiAdapter, tabId: 't-list', timings: { ...FAST_TIMINGS, ...timings } });
const list = (page, options, timings) => coreFor(page, timings).listConversations(options);
const all = (row, chats = CHATS) => chats.map(row).join('');
const signedIn = (side, rest = '') => `${ACCOUNT}${side}<main>${rest}${COMPOSER}</main>`;
const NO_ROW_LINK = '<gem-nav-list-item data-test-id="conversation"><span class="title-text">Names no chat</span></gem-nav-list-item>';
const made = (n) => ({ id: `c0ffee${String(n).padStart(10, '0')}`, title: `Chat ${n}` });
const some = (...numbers) => numbers.map(made);
const urls = (result) => result.conversations.map((chat) => chat.chatUrl);

async function refusal(page, code, timings, options = {}) {
  const error = await list(page, options, timings).then(() => assert.fail(`expected ${code}`), (thrown) => thrown);
  assert.equal(error.code, code, error.stack);
  const { data } = sanitizeErrorPayload(error);
  const sentence = CONVERSATION_LIST_ERRORS[code].detail(data);
  assert.match(sentence, /does not mean that there are no chats/);
  return { data, sentence };
}

const EXPECTED = [
  { position: 1, pinned: true, title: 'Garden plan for spring', chatUrl: 'https://gemini.google.com/app/a1b2c3d4e5f60718' },
  { position: 2, pinned: false, title: 'Bread with rye flour', chatUrl: 'https://gemini.google.com/app/0f1e2d3c4b5a6978' },
  { position: 3, pinned: false, title: 'Garden plan for spring', chatUrl: 'https://gemini.google.com/app/1122334455667788' },
  { position: 4, pinned: false, title: 'מתכון לחלה 🍞 בשבת', chatUrl: 'https://gemini.google.com/app/99aabbccddeeff00' }
];

for (const [name, row] of [['named in jslog', jslogRow], ['around a link', linkRow]]) {
  test(`rows ${name} are listed in order, with title, link and pin`, async () => {
    const page = sidebarPage(signedIn(sidebar(all(row))));
    const { pageAgeSeconds, ...result } = await list(page);
    assert.deepEqual(result, { accountIndex: 0, conversations: EXPECTED, unreadablePositions: [], latestMayBeLeftOut: false, mayBeIncomplete: false });
    assert.equal(typeof pageAgeSeconds, 'number');
    for (const chatUrl of urls(result)) assert.equal(parseEntryTarget(chatUrl).chatUrl, chatUrl);
    // Nothing was typed, clicked or opened.
    assert.deepEqual([page.navigations, page.clicks, page.keys], [[], [], []]);
  });
}

test('plain links in the navigation are listed, and the page then says nothing of pins', async () => {
  const { conversations } = await list(sidebarPage(signedIn(sidebar(`<ul>${all(plainRow)}</ul>`))));
  assert.deepEqual(conversations, EXPECTED.map((chat) => ({ ...chat, pinned: null })));
});

test('the rows of the live page name their chat in a link and in an attribute', async () => {
  for (const idOn of ['block', 'link']) {
    const { conversations, unreadablePositions, latestMayBeLeftOut } = await list(sidebarPage(signedIn(sidebar(all(liveRow(idOn)), { list: false }))));
    assert.deepEqual(conversations, EXPECTED.map((chat) => ({ ...chat, pinned: null })), idOn);
    assert.deepEqual([unreadablePositions, latestMayBeLeftOut], [[], false], idOn);
  }
});

test('a row can name its chat in data-conversation-id, on itself or on its link', async () => {
  const [first, second] = CHATS;
  const rows = `<div data-test-id="conversation" data-conversation-id="c_${first.id}"><span class="title-text">One</span></div>
    <div data-test-id="conversation"><a data-conversation-id="${second.id}"><span class="title-text">Two</span></a></div>`;
  assert.deepEqual(urls(await list(sidebarPage(signedIn(sidebar(rows))))), [EXPECTED[0].chatUrl, EXPECTED[1].chatUrl]);
});

test('a link keeps its account, and a row without one belongs to the page\'s account', async () => {
  const url = 'https://gemini.google.com/u/2/app';
  const own = await list(sidebarPage(signedIn(sidebar(all((chat) => linkRow({ ...chat, slot: '/u/2' })))), { url }));
  assert.equal(own.accountIndex, 2);
  assert.equal(own.conversations[0].chatUrl, 'https://gemini.google.com/u/2/app/a1b2c3d4e5f60718');
  const bare = await list(sidebarPage(signedIn(sidebar(all(jslogRow))), { url }));
  assert.deepEqual(urls(bare), urls(own));
  const named = await list(sidebarPage(signedIn(sidebar(linkRow({ ...CHATS[1], slot: '/u/1' })))));
  assert.deepEqual([named.accountIndex, urls(named)], [1, ['https://gemini.google.com/u/1/app/0f1e2d3c4b5a6978']]);
  const mixed = await list(sidebarPage(signedIn(sidebar(linkRow({ ...CHATS[1], slot: '/u/1' }) + linkRow(CHATS[2])))));
  assert.equal(mixed.accountIndex, null);
});

test('a chat with a Gem is listed, and links to other things are not', async () => {
  const gem = linkRow({ ...CHATS[1], path: `/gem/storyteller/${CHATS[1].id}` });
  assert.deepEqual(urls(await list(sidebarPage(signedIn(sidebar(gem))))), [EXPECTED[1].chatUrl]);
  // sidebar() holds links that are no chats beside every list. Alone, they are none.
  const promoted = '<a href="/app/gemini-3-launch">Try it</a>';
  assert.deepEqual(urls(await list(sidebarPage(signedIn(sidebar(all(plainRow, CHATS.slice(0, 1)), { after: promoted }))))), [EXPECTED[0].chatUrl]);
  assert.equal((await refusal(sidebarPage(signedIn(sidebar('', { after: promoted }))), 'conversations_page_changed')).data.structure.chatLinksInNavigation, 0);
});

test('a link to a chat in a message or in the page\'s body is not a row', async () => {
  const link = '<a href="/app/5566778899aabbcc">that chat</a>';
  const page = sidebarPage(signedIn(sidebar(all(linkRow)), `<section data-test-id="model-response"><nav>${link}</nav></section><p>${link}</p>`),
    { url: 'https://gemini.google.com/app/1122334455667788' });
  assert.deepEqual(urls(await list(page)), EXPECTED.map((chat) => chat.chatUrl));
});

test('a row that names two chats, or two different ones in link and attribute, keeps its place without a link', async () => {
  const [first, second, third] = CHATS;
  const disagreeing = linkRow({ ...first, attrs: `data-conversation-id="${third.id}"` });
  const double = `<div data-test-id="conversation"><span class="title-text">Both</span><a href="/app/${first.id}"></a><a href="/app/${third.id}"></a></div>`;
  for (const row of [disagreeing, double]) {
    const result = await list(sidebarPage(signedIn(sidebar(row + linkRow(second)))));
    assert.deepEqual(result.unreadablePositions, [1]);
    assert.deepEqual(result.conversations.map(({ position, chatUrl }) => [position, chatUrl]), [[2, EXPECTED[1].chatUrl]]);
  }
});

test('rows outside the sidebar are no chats of the list, whatever they are called', async () => {
  const chatView = `<div data-test-id="conversation"><user-query>compare with <a href="/app/5566778899aabbcc">that chat</a></user-query><p>An answer</p></div>`;
  const results = all(linkRow, some(70, 80));
  assert.deepEqual(urls(await list(sidebarPage(`${ACCOUNT}<main>${chatView}${results}${COMPOSER}</main>${sidebar(all(linkRow))}`))), EXPECTED.map((chat) => chat.chatUrl));
  const { data } = await refusal(sidebarPage(signedIn('<nav></nav>', chatView + results)), 'conversations_page_changed');
  assert.deepEqual([data.structure.rows, data.structure.rowsOutsideNavigation], [0, 3]);
});

test('a copy of the list out of sight never adds to the one on show', async () => {
  for (const copy of [some(1, 2, 3, 4, 5, 6, 7), some(99, 2, 3)]) {
    // Hidden, or moved out of the window to the left.
    for (const place of [{ hidden: true }, { left: -400 }]) {
      const page = sidebarPage(signedIn(sidebar(all(linkRow, copy), place) + sidebar(all(linkRow, some(1, 2, 3)))));
      const result = await list(page);
      assert.deepEqual(result.conversations.map(({ position, title }) => [position, title]), [[1, 'Chat 1'], [2, 'Chat 2'], [3, 'Chat 3']]);
      assert.deepEqual([result.mayBeIncomplete, result.unreadablePositions, result.latestMayBeLeftOut], [true, [], false]);
    }
  }
  // Two copies and neither on show: nothing says which is current.
  const both = sidebarPage(signedIn(sidebar(all(linkRow, some(99, 2)), { hidden: true }) + sidebar(all(linkRow, some(1, 2)), { hidden: true })));
  assert.equal((await refusal(both, 'conversations_page_changed')).data.reason, 'no_rows_found');
});

test('a row without a readable link keeps its place, in an open sidebar and in a closed one', async () => {
  const [first, ...rest] = some(1, 2, 3);
  const twoIds = `<div data-test-id="conversation"><span class="title-text">Two</span><a href="/app/${first.id}"></a><a href="/app/${made(9).id}"></a></div>`;
  for (const hidden of [false, true]) {
    for (const row of [NO_ROW_LINK, twoIds]) {
      const result = await list(sidebarPage(signedIn(sidebar(row + all(linkRow, rest), { hidden }))));
      assert.deepEqual([result.unreadablePositions, result.latestMayBeLeftOut, result.conversations.map((chat) => chat.position)], [[1], true, [2, 3]]);
    }
    const pinnedFirst = await list(sidebarPage(signedIn(sidebar(all(linkRow, some(1, 2)) + NO_ROW_LINK, { hidden }))));
    assert.deepEqual([pinnedFirst.unreadablePositions, pinnedFirst.latestMayBeLeftOut], [[3], false]);
  }
});

test('a row that the list on show hides keeps its place, and is not passed over in silence', async () => {
  const [newest, ...rest] = some(2, 3, 4);
  for (const attrs of ['aria-hidden="true"', 'inert', 'hidden']) {
    const rows = linkRow({ ...made(1), pinned: true }) + linkRow({ ...newest, attrs }) + all(linkRow, rest);
    const result = await list(sidebarPage(signedIn(sidebar(rows))));
    assert.deepEqual([result.conversations.map((chat) => chat.position), result.unreadablePositions, result.latestMayBeLeftOut], [[1, 3, 4], [2], true], attrs);
  }
});

test('a group that is out of sight is told from a second copy of the list', async () => {
  const group = (chats, attrs = '') => `<section ${attrs}><h3>Day</h3>${all(linkRow, chats)}</section>`;
  // With and without a known element around the groups.
  for (const known of [true, false]) {
    for (const newest of [some(1), some(1, 2)]) {
      const result = await list(sidebarPage(signedIn(sidebar(group(newest, 'hidden') + group(some(3, 4)), { list: known }))));
      assert.deepEqual([result.unreadablePositions, result.latestMayBeLeftOut, result.conversations.map((chat) => chat.title)],
        [newest.map((chat, index) => index + 1), true, ['Chat 3', 'Chat 4']]);
    }
  }
  const older = await list(sidebarPage(signedIn(sidebar(group(some(1, 2)) + group(some(3, 4), 'hidden')))));
  assert.deepEqual([older.unreadablePositions, older.latestMayBeLeftOut], [[3, 4], false]);
  // A copy may repeat only one chat of the list on show.
  const copy = await list(sidebarPage(signedIn(sidebar(group(some(9)) + group(some(1)), { hidden: true }) + sidebar(group(some(1, 2))))));
  assert.deepEqual([copy.unreadablePositions, copy.latestMayBeLeftOut, copy.conversations.length], [[], false, 2]);
});

test('a chat that the navigation links to outside every list makes the latest uncertain', async () => {
  const wrapped = ({ id, title }) => `<a href="/app/${id}"><div data-test-id="conversation"><span class="title-text">${title}</span></div></a>`;
  const around = await list(sidebarPage(signedIn(sidebar(all(linkRow, some(3, 4)), { before: `<div>${all(wrapped, some(1, 2))}</div>` }))));
  assert.deepEqual([around.conversations.map((chat) => chat.title), around.latestMayBeLeftOut], [['Chat 1', 'Chat 2', 'Chat 3', 'Chat 4'], false]);
  for (const [linked, isUncertain] of [[some(1), true], [some(3), false]]) {
    const result = await list(sidebarPage(signedIn(sidebar(all(linkRow, some(3, 4)), { before: `<ul>${all(plainRow, linked)}</ul>` }))));
    assert.deepEqual([result.conversations.length, result.latestMayBeLeftOut, result.mayBeIncomplete], [2, isUncertain, isUncertain]);
  }
});

test('a plain link counts only inside a list of chats', async () => {
  const resume = '<a href="/app/5566778899aabbcc">Resume: your report is ready</a>';
  for (const row of [linkRow, plainRow]) {
    assert.deepEqual(urls(await list(sidebarPage(signedIn(`<nav>${resume}</nav>${sidebar(all(row))}`)))), EXPECTED.map((chat) => chat.chatUrl));
  }
  const { data } = await refusal(sidebarPage(signedIn(`<nav>${resume}</nav>`)), 'conversations_page_changed');
  assert.deepEqual([data.reason, data.structure.chatLinksInNavigation], ['no_rows_found', 1]);
});

test('only a link on the site itself names a chat, and two ids in one attribute name none', async () => {
  const insecure = linkRow({ ...made(1), path: `http://gemini.google.com/app/${made(1).id}` });
  const twice = `<div data-test-id="conversation" jslog='x:["c_${made(2).id}","c_${made(3).id}"]'><span class="title-text">Two</span></div>`;
  const result = await list(sidebarPage(signedIn(sidebar(insecure + twice + linkRow(made(4))))));
  assert.deepEqual([result.unreadablePositions, result.conversations.map((chat) => chat.title)], [[1, 2], ['Chat 4']]);
});

test('a link around the row is one chat with it', async () => {
  const rows = some(1, 2).map(({ id, title }) => `<a href="/app/${id}"><div data-test-id="conversation"><span class="title-text">${title}</span></div></a>`).join('');
  const result = await list(sidebarPage(signedIn(sidebar(rows))));
  assert.deepEqual([result.conversations.map(({ position, title }) => [position, title]), result.unreadablePositions], [[[1, 'Chat 1'], [2, 'Chat 2']], []]);
});

test('pins are told by an icon or by the section, and not by a button that pins', async () => {
  const pinButton = '<button data-test-id="pin-button"><mat-icon fonticon="push_pin">push_pin</mat-icon></button>';
  const unmarked = CHATS.map((chat) => linkRow({ ...chat, pinned: false }).replace('</gem-nav-list-item>', `${pinButton}</gem-nav-list-item>`)).join('');
  assert.deepEqual((await list(sidebarPage(signedIn(sidebar(unmarked))))).conversations.map((chat) => chat.pinned), [null, null, null, null]);
  const sections = `<div class="pinned-conversations">${linkRow({ ...CHATS[0], pinned: false })}</div><div class="unpinned">${linkRow(CHATS[1])}</div>`;
  assert.deepEqual((await list(sidebarPage(signedIn(sidebar(sections))))).conversations.map((chat) => chat.pinned), [true, false]);
  const named = `<div class="pinned-chats">${linkRow(made(1))}</div><div class="non-pinned-chats">${linkRow(made(2))}</div>`;
  assert.deepEqual((await list(sidebarPage(signedIn(sidebar(named))))).conversations.map((chat) => chat.pinned), [true, false]);
  // An icon that every row holds and none shows.
  const unseen = some(1, 2).map((chat) => linkRow(chat).replace('</a>', '<mat-icon fonticon="push_pin" hidden>push_pin</mat-icon></a>')).join('');
  for (const hidden of [false, true]) {
    assert.deepEqual((await list(sidebarPage(signedIn(sidebar(unseen, { hidden }))))).conversations.map((chat) => chat.pinned), [null, null]);
  }
});

test('a title is masked, and a date is given only when the page has one', async () => {
  const rows = linkRow({ ...CHATS[1], title: 'see https://files.example/a?token=abcdef123456' }) +
    `<div data-test-id="conversation"><a href="/app/${CHATS[2].id}"><span class="title-text">Dated</span><time datetime="2026-12-20T08:00:00Z">Sunday</time></a></div>`;
  const { conversations } = await list(sidebarPage(signedIn(sidebar(rows))));
  assert.equal(conversations[0].title, 'see [provider-file]');
  assert.equal('date' in conversations[0], false);
  assert.deepEqual([conversations[1].title, conversations[1].date], ['Dated', '2026-12-20T08:00:00.000Z']);
});

test('a list that scrolls, offers more or holds unfilled places may be incomplete', async () => {
  const more = '<button data-test-id="show-more-button">Show more</button>';
  const empty = '<gem-nav-list-item data-test-id="conversation"></gem-nav-list-item>';
  const folded = '<button aria-expanded="false">Recent</button>';
  for (const options of [{ box: '900/400' }, { box: '0/0' }, { after: more }, { after: empty }, { after: folded }, { before: folded }]) {
    const result = await list(sidebarPage(signedIn(sidebar(all(linkRow), options))));
    assert.equal(result.mayBeIncomplete, true, JSON.stringify(options));
    assert.equal(result.conversations.length, 4);
  }
});

test('a list that is still loading, or shows pinned chats only, is given at the end of the time and said to be incomplete', async () => {
  for (const rows of [all(linkRow) + '<div role="progressbar"></div>', all(linkRow, [CHATS[0]])]) {
    const page = sidebarPage(signedIn(sidebar(rows)));
    const result = await list(page);
    assert.equal(result.mayBeIncomplete, true);
    assert.ok(page.evaluations.length >= 6, 'it waited for more');
  }
});

test('the list is waited for, also when the pinned chats come first', async () => {
  const waiting = (state) => {
    state.reads = (state.reads || 0) + 1;
    if (state.reads < 6) return '<div></div>';
    return signedIn(sidebar(all(linkRow, state.reads < 14 ? CHATS.slice(0, 1) : CHATS)));
  };
  assert.deepEqual((await list(sidebarPage(waiting), {}, { conversationListMs: 5_000 })).conversations, EXPECTED);
});

const collapsing = (toggle, row = linkRow) => sidebarPage((state) => signedIn(
  toggle(state) + sidebar(state.open ? all(row) : '<gem-nav-list-item data-test-id="conversation"></gem-nav-list-item>', { hidden: !state.open })
), { state: { open: false }, onClick: { toggle: (state) => { state.open = !state.open; } } });

for (const [name, toggle] of [
  ['says that it is closed', ({ open }) => `<button data-click="toggle" aria-label="${open ? 'Close' : 'Open'} sidebar"></button>`],
  ['says so in aria-expanded', ({ open }) => `<side-nav-menu-button><button data-click="toggle" aria-expanded="${open}"></button></side-nav-menu-button>`]
]) {
  test(`a closed sidebar whose switch ${name} is opened, read and closed again`, async () => {
    const page = collapsing(toggle);
    assert.deepEqual((await list(page)).conversations, EXPECTED);
    assert.deepEqual(page.state.clicks, ['toggle', 'toggle']);
    assert.equal(page.state.open, false);
  });
}

test('an open sidebar, or a closed one whose rows can be read, is not clicked', async () => {
  const button = '<button data-click="toggle" aria-label="Open sidebar"></button>';
  for (const hidden of [false, true]) {
    const page = sidebarPage(button + signedIn(sidebar(all(linkRow), { hidden })), { onClick: { toggle: () => {} } });
    assert.deepEqual((await list(page)).conversations, EXPECTED);
    assert.deepEqual(page.state.clicks, []);
  }
});

test('a sidebar that does not say it is closed is not clicked', async () => {
  const nameless = '<button data-click="toggle" data-test-id="side-nav-menu-button" aria-label="Hauptmenü"></button>';
  const both = '<button data-click="toggle" aria-label="Open sidebar"></button><button aria-label="Close sidebar"></button>';
  for (const html of [nameless, both]) {
    const closed = collapsing(() => html);
    assert.equal((await refusal(closed, 'conversations_not_loaded')).data.reason, 'rows_empty');
    const open = sidebarPage(signedIn(html + sidebar('')), { onClick: { toggle: () => {} } });
    assert.equal((await refusal(open, 'conversations_page_changed')).data.reason, 'no_rows_found');
    assert.deepEqual([closed.state.clicks, open.state.clicks], [[], []]);
  }
});

test('a sidebar whose switch keeps one label is closed again', async () => {
  const page = sidebarPage((state) => signedIn(`<button data-click="toggle" aria-label="Open sidebar"></button>${sidebar(state.open ? all(linkRow) : '', { hidden: !state.open })}`),
    { state: { open: false }, onClick: { toggle: (state) => { state.open = !state.open; } } });
  assert.equal((await list(page)).conversations.length, 4);
  assert.deepEqual([page.state.clicks.length, page.state.open], [2, false]);
});

test('a closed sidebar is opened also when one read takes all the time there was', async () => {
  const page = collapsing(({ open }) => `<button data-click="toggle" aria-label="${open ? 'Close' : 'Open'} sidebar"></button>`);
  const read = page.evaluate;
  let count = 0;
  page.evaluate = async (js) => {
    count += 1;
    if (count === 2) await new Promise((resolve) => { setTimeout(resolve, 200); });
    return await read(js);
  };
  assert.deepEqual((await list(page)).conversations, EXPECTED);
  assert.deepEqual([page.state.clicks.length, page.state.open], [2, false]);
});

test('a click that the page gets to too late does nothing', async () => {
  const page = collapsing(({ open }) => `<button data-click="toggle" aria-label="${open ? 'Close' : 'Open'} sidebar"></button>`);
  const read = page.evaluate;
  const late = [];
  page.evaluate = async (js) => {
    if (!js.includes('"press":"open"')) return await read(js);
    late.push(js);
    return await new Promise(() => {});
  };
  assert.equal((await refusal(page, 'conversations_not_loaded', { conversationReadMs: 30 })).data.reason, 'page_unreadable');
  assert.equal(late.length, 1);
  await read(late[0]);
  assert.deepEqual([page.state.clicks, page.state.open], [[], false]);
});

test('the sidebar is put back also when the page is slow to answer, and never opened by it', async () => {
  const labelled = ({ open }) => `<button data-click="toggle" aria-label="${open ? 'Close' : 'Open'} sidebar"></button>`;
  const slow = collapsing(labelled);
  const read = slow.evaluate;
  let unanswered = 2;
  slow.evaluate = (js) => (js.includes('"press":"back"') && unanswered-- > 0 ? new Promise(() => {}) : read(js));
  assert.equal((await list(slow, {}, { conversationReadMs: 400 })).conversations.length, 4);
  assert.equal(slow.state.open, false);

  // A person closes the sidebar, and something new appears beside it.
  const closed = sidebarPage((state) => signedIn(labelled(state) + sidebar(state.open ? '<div role="progressbar"></div>' : '', { hidden: !state.open }) + (state.more ? '<aside><p>News</p></aside>' : '')),
    { state: { open: false }, onClick: { toggle: (state) => { state.open = !state.open; } } });
  const readClosed = closed.evaluate;
  closed.evaluate = async (js) => {
    if (js.includes('"press":"back"')) Object.assign(closed.state, { open: false, more: true });
    return await readClosed(js);
  };
  await refusal(closed, 'conversations_not_loaded');
  assert.deepEqual([closed.state.clicks.length, closed.state.open], [1, false]);
});

test('a sign-in is believed after three readings, and nothing is clicked in it', async () => {
  const button = '<button data-click="toggle" aria-label="Open sidebar"></button>';
  const passing = (state) => {
    state.reads = (state.reads || 0) + 1;
    return state.reads < 4 ? `${SIGN_IN}<nav></nav><main>${COMPOSER}</main>` : signedIn(sidebar(all(linkRow)));
  };
  assert.equal((await list(sidebarPage(passing), {}, { conversationListMs: 5_000 })).conversations.length, 4);
  for (const from of [1, 2]) {
    const page = sidebarPage((state) => {
      state.reads = (state.reads || 0) + 1;
      return `${state.reads < from ? '' : SIGN_IN}${button}<nav></nav><main>${COMPOSER}</main>`;
    }, { onClick: { toggle: () => {} } });
    await refusal(page, 'conversations_signed_out');
    assert.deepEqual(page.state.clicks, []);
  }
});

test('a page that answers slowly every time is given up at the end of the whole call', async () => {
  const page = sidebarPage((state) => { state.reads = (state.reads || 0) + 1; return signedIn(`<nav><p>${state.reads}</p></nav>`); });
  const read = page.evaluate;
  page.evaluate = async (js) => { await new Promise((resolve) => { setTimeout(resolve, 25); }); return await read(js); };
  const started = Date.now();
  await refusal(page, 'conversations_page_changed', { conversationListMs: 10_000, conversationCallMs: 150 });
  assert.ok(Date.now() - started < 5_000);
});

test('a switch that opens nothing is pressed once, and the refusal says so', async () => {
  const page = sidebarPage(signedIn('<button data-click="toggle" aria-label="Open sidebar"></button><nav></nav>'), { onClick: { toggle: () => {} } });
  const { data } = await refusal(page, 'conversations_page_changed');
  assert.equal(data.reason, 'sidebar_closed');
  assert.deepEqual(page.state.clicks, ['toggle']);
});

test('signed out, blocked, still loading and elsewhere are told apart', async () => {
  const signedOut = await refusal(sidebarPage(`${SIGN_IN}<nav></nav><main>${COMPOSER}</main>`), 'conversations_signed_out');
  assert.match(signedOut.sentence, /sign in/);
  const check = await refusal(sidebarPage('<p>About this page</p>', { url: 'https://www.google.com/sorry/index' }), 'conversations_page_blocked');
  assert.equal(check.data.kind, 'captcha');
  const terms = await refusal(sidebarPage(`<div data-test-id="tos-block"></div><main>${COMPOSER}</main>`), 'conversations_page_blocked');
  assert.equal(terms.data.kind, 'ui');
  for (const [reason, page] of [
    ['still_loading', sidebarPage(signedIn(sidebar('<div role="progressbar"></div>')))],
    ['rows_empty', sidebarPage(signedIn(sidebar('<gem-nav-list-item data-test-id="conversation"></gem-nav-list-item>')))]
  ]) {
    const { data } = await refusal(page, 'conversations_not_loaded');
    assert.equal(data.reason, reason);
    assert.equal(typeof data.structure.testIds.length, 'number');
  }
  // Another site's page is not described.
  const elsewhere = '<p data-test-id="conversation">Hello</p>';
  const named = await refusal(sidebarPage(elsewhere, { url: 'https://example.org/' }), 'conversations_not_loaded');
  assert.deepEqual([named.data.reason, named.data.structure], ['other_site', undefined]);
  assert.match(named.sentence, /Call again without key and tabId/);
  const own = await refusal(sidebarPage(elsewhere, { url: 'https://example.org/' }), 'conversations_not_loaded', {}, { ownTab: true });
  assert.deepEqual([own.data.reason, own.data.structure, own.data.tabId], ['other_site', undefined, undefined]);
  assert.match(own.sentence, /finish there or to close the tab "Gemini chat list"/);
  assert.doesNotMatch(own.sentence, /without key/);
  // A server's error page at Gemini's address is not a rebuilt Gemini.
  const broken = await refusal(sidebarPage('<h1>502</h1><p>That is an error.</p>'), 'conversations_not_loaded', {}, { ownTab: true });
  assert.equal(broken.data.reason, 'not_the_app');
  assert.match(broken.sentence, /Call again in half a minute/);
  const failing = sidebarPage('');
  failing.evaluate = async () => { throw new Error('no page'); };
  assert.equal((await refusal(failing, 'conversations_not_loaded')).data.reason, 'page_unreadable');
});

test('a signed-in page that offers one more account is not signed out', async () => {
  const waiting = (state) => {
    state.reads = (state.reads || 0) + 1;
    return `${SIGN_IN}${signedIn(state.reads < 20 ? '<nav></nav>' : sidebar(all(linkRow)))}`;
  };
  assert.deepEqual((await list(sidebarPage(waiting), {}, { conversationListMs: 5_000 })).conversations, EXPECTED);
});

test('a page that never answers is given up, also while it is loaded again', async () => {
  const quick = { conversationListMs: 60, conversationReadMs: 20 };
  const hung = sidebarPage('');
  hung.evaluate = () => new Promise(() => {});
  const given = await refusal(hung, 'conversations_not_loaded', quick);
  assert.equal(given.data.reason, 'page_unreadable');
  assert.match(given.sentence, /Call again without key and tabId/);
  // The tool's own tab that hangs on Gemini's start page is loaded again, and elsewhere it is left alone.
  for (const [url, navigations] of [['https://gemini.google.com/app', 1], ['https://accounts.google.com/v3/signin', 0]]) {
    const own = sidebarPage(signedIn(sidebar(all(linkRow))), { url });
    const read = own.evaluate;
    own.evaluate = (js) => (own.navigations.length ? read(js) : new Promise(() => {}));
    const result = await list(own, { ownTab: true }, quick).catch((error) => error.data.reason);
    assert.deepEqual([own.navigations.length, result.conversations?.length ?? result], [navigations, navigations ? 4 : 'page_unreadable']);
  }
  const stuck = sidebarPage(signedIn(sidebar(all(linkRow))));
  stuck.loadedAt = Date.now() - 90_000;
  stuck.navigate = () => new Promise(() => {});
  const error = await list(stuck, { ownTab: true }, { ...quick, navigationMs: 20 }).catch((thrown) => thrown);
  assert.deepEqual([error.code, error.data.reason], ['conversations_not_loaded', 'page_did_not_open']);
});

test('only an open sidebar with nothing in its list is said to show no chats, and never as a fact', async () => {
  const { data, sentence } = await refusal(sidebarPage(signedIn(OPEN_SWITCH + sidebar(''))), 'conversations_none_shown');
  assert.equal(data.structure.sidebar, 'open');
  assert.match(sentence, /An account without chats and a list that failed to load look the same here/);
  for (const [name, body] of [
    ['no sign of an account', `${OPEN_SWITCH}${sidebar('')}<main>${COMPOSER}</main>`],
    ['no list', signedIn(OPEN_SWITCH + sidebar('', { list: false }))],
    ['a folded section', signedIn(OPEN_SWITCH + sidebar('<button aria-expanded="false">Recent</button>'))],
    ['a row of another kind', signedIn(OPEN_SWITCH + sidebar('<li>Something</li>'))],
    ['rows that name nothing', signedIn(OPEN_SWITCH + sidebar('<gem-nav-list-item><span class="title-text">Alpha</span></gem-nav-list-item>'))],
    ['a bare word', signedIn(OPEN_SWITCH + sidebar('Offline'))],
    ['a sentence', signedIn(OPEN_SWITCH + sidebar('<p>Could not load your chats</p>'))],
    ['an unknown element', signedIn(OPEN_SWITCH + sidebar('<div class="skeleton-loader"></div>'))],
    ['a hidden sidebar', signedIn(OPEN_SWITCH + sidebar('', { hidden: true }))],
    ['a sidebar that does not say it is open', signedIn(sidebar(''))],
    ['a switch in another language', signedIn(`<button data-test-id="side-nav-menu-button" aria-label="Seitenleiste"></button>${sidebar('')}`)]
  ]) assert.equal((await refusal(sidebarPage(body), 'conversations_page_changed')).data.reason, 'no_rows_found', name);
});

test('a changed page is refused with its structure, and with no title, id, address or name', async () => {
  const secret = { id: '7f6e5d4c3b2a1908', title: 'Quilted zebra ledger' };
  const row = (n) => `<gem-nav-list-item _ngcontent-ng-c2553427333 data-test-id="conversation" class="row"><span class="title-text">${secret.title} ${n}</span></gem-nav-list-item>`;
  const rebuilt = `<li data-test-id="quilted-zebra-ledger" data-ref="${secret.id}" title="${secret.title}"><span data-test-id="entry-${secret.id}">${secret.title}</span></li>`;
  const handlers = await refusal(sidebarPage(signedIn(sidebar(row(1) + row(2)))), 'conversations_page_changed');
  assert.equal(handlers.data.reason, 'rows_without_links');
  assert.match(handlers.sentence, /names no link or id/);
  assert.deepEqual([handlers.data.structure.rows, handlers.data.structure.rowsWithTitle, handlers.data.structure.rowsWithId], [2, 2, 0]);
  assert.equal(handlers.data.structure.idFound, false);
  assert.deepEqual(handlers.data.structure.repeated.find((group) => group.item.startsWith('gem-nav-list-item')).attributes, ['_ngcontent', 'data-test-id', 'class']);

  const url = `https://gemini.google.com/app/${secret.id}`;
  const outside = `<div class="rail"><a href="/app/${secret.id}">${secret.title}</a>${rebuilt.repeat(3)}</div>`;
  const changed = await refusal(sidebarPage(signedIn(outside), { url }), 'conversations_page_changed');
  const { structure } = changed.data;
  assert.equal(changed.data.reason, 'no_rows_found');
  assert.deepEqual([structure.page, structure.navigationRegions, structure.chatLinksElsewhere, structure.idFound], ['chat', 0, 1, true]);
  assert.deepEqual(structure.linkShapes, ['<other site> x1', '/app/<id> x1']);
  assert.ok(structure.idAttributes.includes('data-ref=<id> x3'));
  assert.ok(structure.testIds.includes('<other> x6'), structure.testIds.join());
  for (const { data } of [handlers, changed]) assert.doesNotMatch(JSON.stringify(data), /quilt|zebra|ledger|7f6e5d4c|2553427333|mira|tarn|example\.org|https?:/i);
});

test('a list that can be read gives its structure on request, and no title or id with it', async () => {
  const page = () => sidebarPage(signedIn(sidebar(all(linkRow))));
  assert.equal('structure' in await list(page()), false);
  const { conversations, structure } = await list(page(), { report: true });
  assert.deepEqual([conversations.length, structure.rowsWithId, structure.linkShapes.includes('/app/<id> x4')], [4, 4, true]);
  assert.doesNotMatch(JSON.stringify(structure), /garden|bread|a1b2c3d4|mira|tarn/i);
});

test('a structure report prints only names it knows', async () => {
  const names = ['quiltedZebraLedger', 'menu-quilted-zebra-ledger', 'muller-diagnosis', 'avatar-mira-tarn', 'account.mira.tarn.example.org',
    'row-7f6e5d4c-12ab-4cde-8f0a-3b2a19087f6e', 'abcdefabcdefabcd', 'chat-zebra'];
  const items = names.map((name) => `<x-row data-test-id="${name}" data-${name.toLowerCase().replace(/\./g, '-')}="1" class="row"><span>Qu</span></x-row>`).join('');
  const { data } = await refusal(sidebarPage(signedIn(sidebar(items))), 'conversations_page_changed');
  assert.ok(data.structure.testIds.includes(`<other> x${names.length}`), data.structure.testIds.join());
  assert.deepEqual(data.structure.repeated.find(({ item }) => item === `x-row x${names.length}`).attributes, ['data-test-id', '<other>', 'class']);
  assert.doesNotMatch(JSON.stringify(data), /quilt|zebra|muller|diagnosis|mira|tarn|example|7f6e|12ab|abcdef/i);
});

test('only an old page of the tool\'s own that nobody can be busy with is loaded again', async () => {
  const listed = signedIn(sidebar(all(linkRow)));
  const password = '<form><input type="password"></form>';
  const spinner = signedIn('<nav><div role="progressbar"></div></nav>');
  const start = 'https://gemini.google.com/app';
  const draft = signedIn(sidebar(all(linkRow))).replace(COMPOSER, COMPOSER.replace('></div>', '>An unfinished thought</div>'));
  const asked = signedIn(sidebar(all(linkRow)), '<section data-test-id="user-query">A question</section>');
  for (const [name, { body = listed, url = start, age = 90, took = 1, ownTab = true, focused = false, kept }, navigations] of [
    ['an old start page', {}, [start]],
    ['another account\'s start page', { url: 'https://gemini.google.com/u/2/app' }, ['https://gemini.google.com/u/2/app']],
    ['a fresh page', { age: 50 }, []],
    ['a page that took 40 s to load, 5 s ago', { age: 45, took: 40 }, []],
    ['the same page later', { age: 105, took: 40 }, [start]],
    // A prompt box can show words of its own, so only a person at the window counts.
    ['words in the prompt box of a window nobody is in', { body: draft }, [start]],
    ['a person writing in the prompt box', { body: draft, age: 3600, focused: true, kept: 'in_use' }, []],
    ['a window in front with an empty prompt box', { focused: true }, [start]],
    ['a page the caller named', { ownTab: false }, []],
    ['a chat', { url: `${start}/1122334455667788`, kept: 'other_page' }, []],
    // A chat can show no address of its own yet, or ever.
    ['a question asked on the start page', { body: asked, age: 3600, kept: 'other_page' }, []],
    ['a sign-in page', { url: 'https://accounts.google.com/v3/signin/challenge/pwd', body: password, age: 3600 }, []],
    ['a password field on the start page', { body: password + listed, age: 3600, kept: 'question' }, []],
    ['Google\'s check', { url: 'https://www.google.com/sorry/index', body: '<p>Check</p>', age: 3600 }, []],
    ['terms to accept', { body: `<div data-test-id="tos-block"></div>${listed}`, age: 3600, kept: 'question' }, []],
    ['a page still loading', { body: spinner, age: 90 }, []],
    ['a page that has been loading for minutes', { body: spinner, age: 840 }, [start]],
    ['the browser\'s page for a failed load', { url: 'chrome-error://chromewebdata/', body: '<p>No internet</p>', age: 1 }, [start]]
  ]) {
    const page = sidebarPage(body, { url, state: { windowFocused: focused } });
    page.loadedAt = Date.now() - age * 1000;
    page.loadTookMs = took * 1000;
    const result = await list(page, { ownTab }).catch((error) => error);
    assert.deepEqual(page.navigations, navigations, name);
    assert.equal(result.keptBecause, kept, name);
    // The age is that of the page that was read.
    if (result.conversations && !navigations.length) assert.ok(result.pageAgeSeconds >= age && result.pageAgeSeconds < age + 30, name);
  }
  const page = sidebarPage(listed, { url: 'chrome-error://chromewebdata/' });
  page.navigate = async () => { throw new Error('ERR_INTERNET_DISCONNECTED (-106)'); };
  assert.equal((await refusal(page, 'conversations_not_loaded', {}, { ownTab: true })).data.reason, 'page_did_not_open');
});

test('the sites that say they list chats are those whose adapter can', () => {
  for (const adapter of BUILTIN_PROVIDER_ADAPTERS) {
    assert.equal(!!adapter.capabilities.conversationList, PROVIDER_DESCRIPTORS[adapter.id].listsConversations, adapter.id);
  }
});
