// Gemini's page as the public code named in providers/gemini/conversations.mjs
// describes it, with made-up chats. Of the signed-in page only the counts and names in
// a structure report are recorded (docs/probes/2026-12-25-gemini-chat-list.md).
import { createFakePage } from './provider-fake-dom.mjs';
import { parseHtml } from './html-page.mjs';

const escape = (text) => String(text).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

export const CHATS = Object.freeze([
  { id: 'a1b2c3d4e5f60718', title: 'Garden plan for spring', pinned: true },
  { id: '0f1e2d3c4b5a6978', title: 'Bread with\n  rye flour' },
  { id: '1122334455667788', title: 'Garden plan for spring' },
  { id: '99aabbccddeeff00', title: 'מתכון לחלה 🍞 בשבת' }
]);

const pin = '<mat-icon fonticon="push_pin" class="mat-icon google-symbols">push_pin</mat-icon>';
const menu = '<button aria-label="Open menu for conversation actions." data-test-id="actions-menu-button"><mat-icon fonticon="more_vert" class="mat-icon google-symbols">more_vert</mat-icon><div aria-haspopup="menu" aria-expanded="false"></div></button>';

// The form of 2025: the row itself is a button, and only `jslog` names the chat.
export const jslogRow = ({ id, title, pinned }) => `<div class="conversation-items-container"><div role="button" tabindex="0" data-test-id="conversation" class="conversation"
  jslog='186014;track:generic_click;BardVeMetadataKey:[null,null,null,null,null,null,null,["c_${id}",null,0]];mutable:true'><div class="conversation-title" dir="ltr"> ${escape(title)} <div class="conversation-title-cover"></div></div><div class="options-icon">${pinned ? pin : ''}</div></div><div class="conversation-actions-container">${menu}</div></div>`;

// The form of 2026: a host element around a link.
export const linkRow = ({ id, title, pinned, slot = '', path = `/app/${id}`, attrs = '' }) => `<gem-nav-list-item data-test-id="conversation" ${attrs}><a class="mat-mdc-list-item" href="${slot}${path}"><span class="title-text">${escape(title)}</span>${pinned ? pin : ''}</a>${menu}</gem-nav-list-item>`;

// The form of the live page on 2026-12-25. The report names the elements and attributes
// but not their nesting, so `idOn` says which one holds the id.
export const liveRow = (idOn) => ({ id, title }) => {
  const held = (place) => (place === idOn ? ` data-conversation-id="c_${id}"` : '');
  return `<div data-test-id="conversation" class="row"><div class="item"${held('block')}><a href="/app/${id}"${held('link')}><span data-test-id="conversation-title"><bdi>${escape(title)}</bdi></span></a>${menu}</div></div>`;
};

// A plain link in the navigation, its icon drawn from its name.
export const plainRow = ({ id, title, slot = '' }) => `<li><a href="${slot}/app/${id}"><span>chat_bubble</span><span>${escape(title)}</span></a></li>`;

export const COMPOSER = '<div role="textbox" data-test-id="prompt-input" contenteditable="true"></div>';
export const ACCOUNT = '<a href="https://accounts.google.com/SignOutOptions?continue=x" aria-label="Google Account: Mira Tarn (mira@example.org)"><img src="x"></a>';
export const SIGN_IN = '<a href="https://accounts.google.com/ServiceLogin?continue=x" aria-label="Anmelden">Anmelden</a>';

// The switch of a sidebar that says it is open.
export const OPEN_SWITCH = '<button aria-label="Close sidebar"></button>';

const NAVIGATION = `<a href="/app" data-test-id="new-chat-button">New chat</a><a href="/search">Search chats</a><a href="/gems/view" data-test-id="gems-side-nav-entry-button">Gems</a>
<a href="/gem/storyteller">Storyteller</a><a href="/app/download">Get the app</a><a href="/share/77aa88bb99cc00dd">Shared</a><a href="/u/1/settings/7766554433221100">Settings</a><a href="https://example.org/app/7766554433221100">Elsewhere</a>`;

export function sidebar(rows, { box = '400/400', before = NAVIGATION, after = '', hidden = false, left = 0, list = true } = {}) {
  const listed = list ? `<conversations-list data-test-id="all-conversations">${rows}</conversations-list>` : rows;
  return `<bard-sidenav ${hidden ? 'hidden' : ''} data-left="${left}"><nav>${before}<div data-test-id="overflow-container"><infinite-scroller data-box="${box}">${listed}${after}</infinite-scroller></div></nav></bard-sidenav>`;
}

// `body` is the page's HTML, or a function of the state that returns it.
export function sidebarPage(body, { url = 'https://gemini.google.com/app', state: extra = {}, onClick = {}, onNavigate = null, onEvaluate = null } = {}) {
  const state = { visibilityState: 'visible', clicks: [], ...extra };
  const page = createFakePage({
    state,
    url,
    onNavigate,
    onEvaluate,
    render: () => parseHtml(typeof body === 'function' ? body(state) : body, {
      onClick: Object.fromEntries(Object.entries(onClick).map(([name, act]) => [name, () => { state.clicks.push(name); act(state); }]))
    })
  });
  return page;
}
