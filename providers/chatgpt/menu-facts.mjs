import { pageScript } from '../../page-script.mjs';
import { readLimitEnds } from './limit-end.mjs';
import { sleep } from './page.mjs';
import {
  clickCenter,
  dismissOpenMenus,
  openPickerMenuWithRetry,
  pointAt,
  powerLevelName,
  readChatGptTwoViewPickerDom,
  showPowerView,
  sliderMarkRect,
  waitForPickerState
} from './picker.mjs';

// How the model menu is marked up, for whoever has to teach the picker a changed
// one. The result can be shown to anyone: it holds the menu's own row labels, and
// of the rest of the page only which words of a fixed list stand somewhere, and
// the date at which the menu says a limit ends, because a sentence, a link or a
// sidebar entry can hold a name or a chat title.

const ROW_STATE_ATTRIBUTES = [
  'role', 'aria-checked', 'aria-disabled', 'aria-expanded', 'aria-haspopup', 'aria-selected',
  'data-active', 'data-disabled', 'data-highlighted', 'data-interactive', 'data-model-selected',
  'data-selected', 'data-state', 'disabled', 'tabindex'
];
const LIMIT_WORDS = '\\b(?:limit(?:s|ed)?|credits?|usage|upgrade|resets?|reached|exceeded|unavailable|until)\\b';
const LATE_ROW_WATCH_MS = 1_500;

function readMenuMarkup(a, h) {
  const rowSelector = '[role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]';
  const menu = Array.from(document.querySelectorAll('[role="menu"]')).find(h.visible) || null;
  const rows = Array.from(menu?.querySelectorAll(rowSelector) || []).filter((node) => h.isActionable(node)).map((node) => {
    const attributes = {};
    const otherAttributes = [];
    for (const name of node.getAttributeNames()) {
      const value = node.getAttribute(name);
      if (a.rowState.includes(name) && /^[\w-]{0,40}$/.test(value)) attributes[name] = value;
      else otherAttributes.push(name);
    }
    return {
      text: (h.textOf(node) || node.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim().slice(0, 80),
      tag: node.tagName.toLowerCase(),
      attributes,
      otherAttributes,
      rect: h.rectOf(node)
    };
  });

  const words = new RegExp(a.limitWords, 'gi');
  const limitWords = [];
  const walk = (parent, place) => {
    for (const node of parent.children) {
      const tag = node.tagName.toLowerCase();
      const role = node.getAttribute('role') || '';
      if (['a', 'article', 'aside', 'nav', 'script', 'style', 'textarea'].includes(tag)) continue;
      if (/^menuitem/.test(role) || node.getAttribute('contenteditable') === 'true') continue;
      const here = ['alert', 'dialog', 'menu', 'status'].includes(role) ? role : ['form', 'main'].includes(tag) ? tag : place;
      const own = Array.from(node.childNodes).filter((child) => child.nodeType === 3).map((child) => child.textContent).join(' ');
      const found = own.match(words);
      if (found && h.visible(node)) limitWords.push({ place: here, words: Array.from(new Set(found.map((word) => word.toLowerCase()))) });
      walk(node, here);
    }
  };
  walk(document.body, 'page');

  return {
    mergedPicker: document.querySelector('[data-merged-picker]')?.getAttribute('data-merged-picker') ?? null,
    // Also true for a menu that lies under a dialog.
    menuOpen: Boolean(menu),
    rows,
    limitWords: limitWords.slice(0, 10)
  };
}

// Opens the menu and reads it. The only row it presses is the checked model,
// which leads back to the slider and changes nothing. On an account whose listed
// options say it is limited, it also presses the slider position beside the
// current one, as the picker does when a query asks for that level.
export async function describeChatGptModelMenu(page, { limited = false } = {}) {
  const read = () => page.evaluate(pageScript(readChatGptTwoViewPickerDom, {}));
  const readMarkup = () => page.evaluate(pageScript(readMenuMarkup, { rowState: ROW_STATE_ATTRIBUTES, limitWords: LIMIT_WORDS }));
  const view = ({ rows, limitWords }) => ({ rows: rows.map(({ rect, ...row }) => row), limitWords });
  let { state } = await openPickerMenuWithRetry(page, read);
  try {
    const sliderView = await readMarkup();
    if (state?.viewToggle?.rect) {
      await clickCenter(page, state.viewToggle.rect);
      await waitForPickerState(read, (s) => Boolean(s?.modelItems?.length && !s.slider));
    }

    const shownAt = Date.now();
    let list = await readMarkup();
    const seen = new Set(list.rows.map((row) => row.text));
    const lateRows = [];
    do {
      await sleep(100);
      list = await readMarkup();
      for (const { text } of list.rows) {
        if (seen.has(text)) continue;
        seen.add(text);
        lateRows.push({ text, afterMs: Date.now() - shownAt });
      }
    } while (Date.now() - shownAt < LATE_ROW_WATCH_MS);
    const limitEnds = await readLimitEnds(page);

    const pointedAt = [];
    const kinds = [
      (row) => /\bcredits?\b/i.test(row.text),
      (row) => row.attributes['aria-disabled'] === 'true',
      (row) => row.attributes['aria-checked'] === 'false' && row.attributes['aria-disabled'] !== 'true'
    ];
    for (const index of new Set(kinds.map((kind) => list.rows.findIndex(kind)).filter((i) => i !== -1))) {
      const { text, rect } = list.rows[index];
      await pointAt(page, rect);
      await sleep(300);
      pointedAt.push({ text, now: (await readMarkup()).rows[index]?.text ?? null });
    }

    let pressedPosition = null;
    state = await showPowerView(page, read, await read());
    if (limited && state?.slider) {
      const { value, max } = state.slider;
      const position = value < max ? value + 1 : value - 1;
      const path = new URL(state.url).pathname;
      await clickCenter(page, sliderMarkRect(state.slider, position));
      await sleep(700);
      const after = await read();
      const { menuOpen, limitWords } = await readMarkup();
      pressedPosition = {
        level: position + 1,
        thumbMoved: after.slider ? after.slider.value !== value : null,
        levelShown: powerLevelName(after.slider),
        menuOpen,
        dialogsOpened: after.dialogs - state.dialogs,
        leftPage: new URL(after.url).pathname !== path,
        limitWords
      };
    }
    return { mergedPicker: sliderView.mergedPicker, sliderView: view(sliderView), modelList: view(list), lateRows, limitEnds, pointedAt, pressedPosition };
  } finally {
    await showPowerView(page, read, await read().catch(() => null), { timeoutMs: 500 }).catch(() => null);
    await dismissOpenMenus(page, read);
  }
}
