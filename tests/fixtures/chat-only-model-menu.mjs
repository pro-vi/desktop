// ChatGPT's model menu as served 2026-12-22 on the home page and on a project
// page: `data-merged-picker="false"`, a Power slider whose length depends on the
// model, and a model list with no control that leads back to the slider. The
// page keeps the last view for a few hundred milliseconds after the menu
// closes. Roles, attributes, labels and nesting are the page's own; classes,
// ids and icons are left out.
import { createFakePage, el } from './provider-fake-dom.mjs';

const VIEW_KEPT_AFTER_CLOSE_MS = 350;

export const CHAT_ONLY_LEVELS = Object.freeze({
  Latest: Object.freeze(['Instant', 'Medium', 'High', 'Extra High', 'Pro']),
  'GPT-6.2': Object.freeze(['Instant', 'Medium', 'High', 'Extra High']),
  'GPT-6': Object.freeze(['Instant', 'Medium', 'High', 'Extra High', 'Pro']),
  'GPT-5.6': Object.freeze(['Instant', 'Medium', 'High', 'Extra High'])
});

// The closed button's own effort attribute reads "medium" at Pro.
const TRIGGER_EFFORT = { Instant: 'none', Medium: 'medium', High: 'high', 'Extra High': 'max', Pro: 'medium' };

const COMPOUND = /^([a-z]+)?((?:\[[a-z-]+(?:\^?="[^"]*")?\])*)$/i;

function matchesSelector(node, selector) {
  return selector.split(',').some((part) => {
    const compound = COMPOUND.exec(part.trim());
    if (!compound || !part.trim()) return false;
    if (compound[1] && node.tagName !== compound[1].toUpperCase()) return false;
    return [...compound[2].matchAll(/\[([a-z-]+)(?:(\^?)="([^"]*)")?\]/gi)].every(([, name, prefix, value]) => {
      const actual = node.getAttribute(name);
      if (actual === null) return false;
      return value === undefined || (prefix ? actual.startsWith(value) : actual === value);
    });
  });
}

function node(tag, options) {
  const made = el(tag, options);
  made.matches = (selector) => matchesSelector(made, selector);
  made.closest = (selector) => {
    for (let current = made; current; current = current.parentElement) {
      if (current.matches?.(selector)) return current;
    }
    return null;
  };
  made.getAttributeNames = () => Object.keys(made.attrs);
  return made;
}

// A text beside the rows, or the options of an element that can hold more of them.
const sentence = (said) => {
  const options = typeof said === 'string' ? { text: said } : said;
  return node('p', { rect: { x: 690, y: 500, w: 246, h: 32 }, ...options, children: (options.children || []).map(sentence) });
};

export function createChatOnlyMenuPage({
  model = 'Latest',
  level = 'Medium',
  levels = CHAT_ONLY_LEVELS,
  url = 'https://chatgpt.com/',
  ignoreModelClicks = false,
  mergedPicker = 'false',
  disabledModels = [],
  creditsRow = false,
  limitTexts = [],
  toggleInList = false,
  olderRow = false,
  slideIn = [],
  openLevels = null,
  closedLevelDialog = false,
  closesOnModel = false,
  noSlider = [],
  nameless = [],
  fastFrom = 0,
  tooltip = false,
  fast = null,
  statusFor = (name, step, count) => `${name}, ${step + 1} of ${count}.`
} = {}) {
  const state = { open: false, view: 'simple', closedAt: 0, model, step: levels[model].indexOf(level), history: [], creditsShown: creditsRow === true, creditsClicks: 0, hiddenModel: null, slid: 0, fast, dialog: false, dialogClicks: 0, disabledModels, openLevels, composerText: '', composerClicks: 0, sends: 0 };
  const names = () => levels[state.model];
  const moveTo = (step) => {
    const next = Math.max(0, Math.min(names().length - 1, step));
    if (state.openLevels && !state.openLevels.includes(names()[next])) {
      state.dialog = Boolean(closedLevelDialog);
      if (closedLevelDialog === 'closes the menu') close();
      return;
    }
    state.step = next;
    state.history.push(names()[state.step]);
  };
  const close = () => { state.open = false; state.closedAt = Date.now(); };

  const render = () => {
    const level = names()[state.step];
    const trigger = node('button', {
      attrs: {
        'aria-label': 'Select ChatGPT model',
        'aria-haspopup': 'menu',
        'aria-expanded': String(state.open),
        'data-composer-navigation-target': 'reasoning',
        'data-selected-reasoning-effort': TRIGGER_EFFORT[level] || 'medium'
      },
      text: state.open && state.view === 'simple' ? 'Thinking effort' : level,
      rect: { x: 850, y: 140, w: 86, h: 36 },
      onClick: () => {
        if (state.open) return close();
        if (Date.now() - state.closedAt >= VIEW_KEPT_AFTER_CLOSE_MS) state.view = 'simple';
        state.open = true;
      }
    });
    const header = node('button', { attrs: { 'aria-label': 'Switch mode, current mode: ChatGPT' }, rect: { x: 0, y: 0, w: 112, h: 32 } });
    const composer = [
      node('div', { attrs: { id: 'prompt-textarea', role: 'textbox', contenteditable: 'true' }, text: state.composerText, rect: { x: 300, y: 140, w: 540, h: 36 }, onClick: () => { state.composerClicks += 1; } }),
      node('button', { attrs: { 'aria-label': 'Send prompt', 'data-testid': 'send-button' }, rect: { x: 944, y: 140, w: 36, h: 36 }, onClick: () => { state.sends += 1; } })
    ];
    // Over the whole page, so it takes every click until the page is loaded again.
    const dialog = state.dialog ? [node('div', { attrs: { role: 'dialog' }, rect: { x: 0, y: 0, w: 1200, h: 800 }, onClick: () => { state.dialogClicks += 1; } })] : [];
    // A dialog elsewhere on the page, and a hint over the slider that takes no click.
    const hint = tooltip ? [
      node('div', { attrs: { role: 'dialog' }, rect: { x: 0, y: 600, w: 200, h: 100 } }),
      node('div', { attrs: { role: 'tooltip' }, text: 'Power', rect: { x: 780, y: 225, w: 70, h: 34 } })
    ] : [];
    if (!state.open) return [header, ...composer, trigger, ...dialog];

    const inView = (view, attrs, children) => node('div', {
      attrs: { 'aria-hidden': String(state.view !== view), 'data-active': String(state.view === view), ...(state.view === view ? {} : { inert: '' }), ...attrs },
      children
    });
    const only = (view, onClick) => (state.view === view ? onClick : null);
    const track = { x: 700, y: 230, w: 230, h: 24 };
    const last = names().length - 1;
    const power = inView('simple', {}, [
      node('div', {
        attrs: { role: 'menuitem', 'aria-label': 'Select model', 'data-interactive': 'true', 'data-model-picker-view-toggle': 'true' },
        text: level,
        rect: { x: 690, y: 190, w: 246, h: 32 },
        onClick: only('simple', () => { state.view = 'advanced'; })
      }),
      node('span', { attrs: { role: 'status', id: 'level', 'aria-live': 'polite' }, text: nameless.includes(state.model) ? 'Auto' : statusFor(level, state.step, names().length) }),
      node('span', { attrs: { id: 'keys' }, text: 'Use Left and Right arrow keys to adjust power' }),
      ...(noSlider.includes(state.model) ? [] : [node('div', {
        attrs: { role: 'menuitem', 'aria-label': 'Power', 'aria-describedby': 'level keys', 'data-reasoning-slider': 'true' },
        rect: track,
        onClick: only('simple', () => {
          const [x] = page.clicks.at(-1);
          moveTo(Math.round(((x - track.x - 14) / (track.w - 28)) * last));
        }),
        children: [node('span', {
          attrs: {
            role: 'slider', 'aria-hidden': 'true', 'aria-valuemin': '0', 'aria-valuemax': String(last),
            'aria-valuenow': String(state.step), 'aria-orientation': 'horizontal', 'data-orientation': 'horizontal'
          },
          rect: { x: track.x + Math.round((state.step / last) * (track.w - 28)), y: 228, w: 28, h: 28 }
        })]
      })]),
      ...(state.fast === null || state.fastHidden || state.step < fastFrom ? [] : [node('div', {
        attrs: { role: 'menuitemcheckbox', 'aria-label': 'Fast', 'aria-checked': String(state.fast) },
        text: 'Fast',
        rect: { x: 690, y: 270, w: 246, h: 32 },
        onClick: only('simple', () => { state.fast = !state.fast; })
      })])
    ]);
    const rowAt = (i) => ({ x: 690, y: 190 + i * 36 + (slideIn[state.slid] ?? 0), w: 246, h: 32 });
    const credits = state.creditsShown
      ? [node('div', { attrs: { role: 'menuitem' }, text: 'Add credits', rect: rowAt(0), onClick: only('advanced', () => { state.creditsClicks += 1; }) })]
      : [];
    // An Older models row that opens for no gesture.
    const older = olderRow
      ? [node('div', { attrs: { role: 'menuitem', 'aria-haspopup': 'menu' }, text: 'Older models', rect: rowAt(credits.length) })]
      : [];
    // The merged menu's own toggle can stand in both views.
    const toggle = toggleInList
      ? [node('div', {
          attrs: { role: 'menuitem', 'aria-label': 'Select model', 'data-model-picker-view-toggle': 'true' },
          text: level,
          rect: rowAt(credits.length + older.length),
          onClick: only('advanced', () => { state.view = 'simple'; })
        })]
      : [];
    const above = [...credits, ...older, ...toggle];
    const list = inView('advanced', {}, [...above, ...Object.keys(levels).filter((name) => name !== state.hiddenModel).map((name, i) => node('div', {
      attrs: {
        role: 'menuitemradio',
        'aria-checked': String(name === state.model),
        ...(name === state.model ? { 'data-model-selected': 'true' } : {}),
        ...(state.disabledModels.includes(name) ? { 'aria-disabled': 'true' } : {})
      },
      text: name === 'GPT-5.6' ? 'GPT-5.6 Leaving on December 23' : name,
      rect: rowAt(above.length + i),
      onClick: only('advanced', () => {
        if (state.disabledModels.includes(name)) return;
        if (ignoreModelClicks && name !== state.model) {
          if (ignoreModelClicks === 'closes') Object.assign(state, { open: false, view: 'simple', closedAt: Date.now() });
          return;
        }
        const kept = names()[state.step];
        state.model = name;
        state.step = Math.max(0, names().indexOf(kept));
        state.view = 'simple';
        if (closesOnModel) close();
      })
    }))]);
    return [header, ...composer, trigger, node('div', {
      attrs: { role: 'menu', 'data-state': 'open' },
      rect: { x: 680, y: 180, w: 254, h: 170 },
      children: [node('div', {
        attrs: { role: 'group', 'data-model-picker-view': state.view, ...(mergedPicker === null ? {} : { 'data-merged-picker': mergedPicker }) },
        children: [power, list, ...limitTexts.map(sentence)]
      })]
    }), ...hint, ...dialog];
  };

  const page = createFakePage({ state, render, url, hitTest: Boolean(closedLevelDialog) || tooltip });
  page.sendKey = async (key) => {
    page.keys.push(key);
    if (key === 'Escape' && closedLevelDialog === 'closes on Escape') state.dialog = false;
    if (key === 'Escape' && state.open) close();
    if (state.open && state.view === 'simple' && key === 'ArrowRight') moveTo(state.step + 1);
    if (state.open && state.view === 'simple' && key === 'ArrowLeft') moveTo(state.step - 1);
  };
  const onList = () => state.open && state.view === 'advanced';
  // `creditsRow: 'late'` is a row that appears once the pointer is on the list.
  const { moveMouse, evaluate, mouseUp } = page;
  page.moveMouse = async (x, y) => {
    await moveMouse(x, y);
    if (creditsRow === 'late' && onList()) state.creditsShown = true;
  };
  // `slideIn` is how far below its place the list is, one step per read or press.
  page.evaluate = async (js) => {
    const value = await evaluate(js);
    if (onList()) state.slid += 1;
    return value;
  };
  page.mouseUp = async (x, y) => {
    if (onList()) state.slid += 1;
    await mouseUp(x, y);
  };
  page.levelName = () => names()[state.step];
  return page;
}

// The menu of a limited account, read on 2026-12-24 UTC
// (docs/probes/2026-12-23-chat-only-model-menu.md). The markup was not read, so
// these are assumed: the credits row's role, `aria-disabled` on the other
// models, the names of the closed levels, and that a closed level leaves the
// thumb where it is. `data-merged-picker` was not "false".
export const LIMITED_LEVELS = Object.freeze({
  'GPT-6.2 Sol': CHAT_ONLY_LEVELS['GPT-6.2'],
  'GPT-6.3 Astra': Object.freeze(['Light', 'Medium', 'Pro']),
  'GPT-6.1 Terra': Object.freeze(['Light', 'Medium', 'High'])
});

export const createLimitedAccountMenuPage = (options = {}) => createChatOnlyMenuPage({
  model: 'GPT-6.2 Sol',
  level: 'Instant',
  levels: LIMITED_LEVELS,
  mergedPicker: 'true',
  disabledModels: ['GPT-6.3 Astra', 'GPT-6.1 Terra'],
  creditsRow: true,
  openLevels: ['Instant'],
  ...options
});
