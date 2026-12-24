import vm from 'node:vm';

import { ChatGPTController } from '../../chatgpt-controller.mjs';

export function readyState() {
  return {
    url: 'https://chatgpt.com/',
    title: 'ChatGPT',
    readyState: 'complete',
    blocked: false,
    promptVisible: true,
    chatSurface: { active: true, action: 'none', reason: 'chat_surface_confirmed' },
    kind: null,
    indicators: {
      hasTurnstile: false,
      hasArkose: false,
      hasVerifyButton: false,
      looks403: false,
      loginLike: false,
      rawPromptVisible: true,
      sendVisible: true
    }
  };
}

// For tests that only pass through the answer and upload polls. Their clock
// moves with each Date.now() call, so a shorter sleep leaves the number of
// polls the same. The Deep Research report frame is read on the first answer
// poll and then every 5 s worth of them, which is every 5,000th here.
export const QUICK_POLLS = Object.freeze({ answerPollMs: 1, pollMs: 1 });

const TWO_VIEW_STEP_STATUS = [
  'Instant, 1 of 6.',
  'Medium, 2 of 6.',
  'High, 3 of 6.',
  'Light, 4 of 6.',
  'Medium, 5 of 6.',
  'Pro, 6 of 6. Consumes usage faster'
];

export function twoViewPickerSnapshot({
  url = 'https://chatgpt.com/',
  activeMode = 'chatgpt',
  menuOpen = true,
  view = 1,
  olderOpen = false,
  step = 5,
  max = 5,
  fast = false,
  selectedModel = 'Default',
  includeView2 = false,
  includeOlderTrigger = includeView2,
  includeTrigger = true,
  includeSlider = true
} = {}) {
  const thumbX = 100 + Math.round((step / Math.max(1, max)) * 222);
  const view2Models = [
    { optionId: 'default', rawLabel: 'Default', group: 'primary', selected: selectedModel === 'Default', disabled: false, impliedSurface: null, supportsFast: null, rect: { x: 100, y: 100, w: 160, h: 28 } },
    { optionId: 'gpt-6.3-astra', rawLabel: 'GPT-6.3 Astra', group: 'primary', selected: selectedModel === 'GPT-6.3 Astra', disabled: false, impliedSurface: 'work', supportsFast: true, rect: { x: 100, y: 132, w: 160, h: 28 } },
    { optionId: 'gpt-6.2-sol', rawLabel: 'GPT-6.2 Sol', group: 'primary', selected: selectedModel === 'GPT-6.2 Sol', disabled: false, impliedSurface: null, supportsFast: false, rect: { x: 100, y: 164, w: 160, h: 28 } }
  ];
  const olderModels = olderOpen
    ? [{ optionId: 'gpt-5.2-pro', rawLabel: 'GPT-5.2 Pro leaving on Dec 23', group: 'older', selected: selectedModel === 'GPT-5.2 Pro', disabled: false, impliedSurface: null, supportsFast: false, rect: { x: 300, y: 320, w: 160, h: 28 } }]
    : [];
  return {
    url,
    activeMode,
    trigger: includeTrigger ? { text: `Select ChatGPT model ${selectedModel}`, reasoningAttr: null, rect: { x: 40, y: 40, w: 100, h: 28 } } : null,
    menuOpen,
    slider: menuOpen && view === 1 && includeSlider
      ? {
          min: 0,
          max,
          value: step,
          statusText: TWO_VIEW_STEP_STATUS[step] || `Level ${step + 1}`,
          rect: { x: 100, y: 200, w: 250, h: 28 },
          thumbRect: { x: thumbX, y: 200, w: 28, h: 28 }
        }
      : null,
    fastToggle: menuOpen && view === 1 && step >= 3
      ? { checked: fast, disabled: false, rect: { x: 100, y: 240, w: 160, h: 28 } }
      : null,
    viewToggle: menuOpen && includeView2
      ? { label: view === 1 ? 'Choose model' : 'Back', rect: { x: 100, y: 280, w: 160, h: 28 } }
      : null,
    olderTrigger: menuOpen && view === 2 && includeOlderTrigger
      ? { label: 'Older models', expanded: olderOpen, rect: { x: 100, y: 320, w: 160, h: 28 } }
      : null,
    modelItems: menuOpen && view === 2 && includeView2 ? [...view2Models, ...olderModels] : []
  };
}

export function freshTabPowerPage({
  escapeRoute,
  startIndex = 0,
  targetLabel = 'Pro',
  targetIndex = 5,
  menuInitiallyOpen = false
}) {
  // Fresh tab: trigger opens the two-view Power slider menu at startIndex and
  // only the chosen escape route moves the slider to targetIndex.
  const progress = [];
  const pointerEvents = [];
  const keys = [];
  let menuOpen = menuInitiallyOpen;
  let step = startIndex;
  let dragArmed = false;
  let customSendKey = null;

  const page = {
    async navigate() {},
    async evaluate(js) {
      if (js.includes('const hasTurnstile')) return readyState();
      if (js.includes('function readChatGptTwoViewPickerDom(')) {
        return twoViewPickerSnapshot({ menuOpen, step });
      }
      if (js.includes('function focusActiveSlider(')) return true;
      if (js.includes('missing_prompt_textarea')) return { ok: true, rect: { x: 10, y: 10, w: 240, h: 48 } };
      if (js.includes("already_generating")) {
        return { ok: true, rect: { x: 320, y: 320, w: 30, h: 30 }, host: 'chatgpt.com', promptLen: 8 };
      }
      if (js.includes('return { count: nodes.length')) return { count: 0, lastText: '', pageText: '' };
      if (js.includes('promptLen')) return { stopVisible: false, sendDisabled: true, promptLen: 0 };
      if (js.includes('fallbackMainText')) {
        return {
          stop: false,
          sendEnabled: true,
          sendFound: true,
          txt: 'Final answer',
          count: 1,
          usedFallback: false,
          hasError: false,
          hasContinue: false,
          isThinking: false,
          pageText: `Final answer\n${targetLabel}\nChatGPT can make mistakes. Check important info.`
        };
      }
      if (js.includes('const codes = Array.from')) return { codeBlocks: [] };
      throw new Error(`unexpected_eval:${js.slice(0, 80)}`);
    },
    async getUrl() { return 'https://chatgpt.com/c/fresh-tab-power'; },
    async sendKey(key) {
      if (customSendKey) return await customSendKey(key);
      keys.push(key);
      if (key === 'Escape') menuOpen = false;
      if (escapeRoute === 'keyboard') {
        if (key === 'ArrowRight') step = Math.min(5, step + 1);
        if (key === 'ArrowLeft') step = Math.max(0, step - 1);
      }
    },
    async insertText() {},
    async moveMouse(x, y) { pointerEvents.push(`move:${x},${y}`); },
    async mouseDown(x, y) {
      pointerEvents.push(`down:${x},${y}`);
      if (x >= 40 && x <= 140 && y >= 40 && y <= 68) {
        menuOpen = !menuOpen;
        return;
      }
      if (menuOpen && y >= 200 && y <= 228 && x >= 100 && x <= 350) {
        const thumbX = 100 + Math.round((step / 5) * 222);
        if (escapeRoute === 'click') {
          const frac = Math.max(0, Math.min(1, (x - 114) / 222));
          step = Math.round(frac * 5);
        } else if (escapeRoute === 'drag' && x >= thumbX && x <= thumbX + 28) {
          dragArmed = true;
        }
      }
    },
    async mouseUp(x, y) {
      pointerEvents.push(`up:${x},${y}`);
      if (menuOpen && dragArmed && y >= 200 && y <= 228 && x >= 100 && x <= 350) {
        const frac = Math.max(0, Math.min(1, (x - 114) / 222));
        step = Math.round(frac * 5);
      }
      dragArmed = false;
    },
    async setFileInputFiles() {}
  };
  return {
    page,
    progress,
    pointerEvents,
    keys,
    getStep() { return step; },
    setStep(next) { step = next; },
    setMenuOpen(open) { menuOpen = open; },
    setSendKeyHandler(handler) { customSendKey = handler; }
  };
}

export function modePickerPartMatches(node, part) {
  if (!part) return false;
  if (/^[a-zA-Z]+$/.test(part)) return node.tagName.toLowerCase() === part.toLowerCase();
  const attr = /^\[([a-zA-Z-]+)(?:="([^"]*)")?\]$/.exec(part);
  if (!attr) return false;
  const value = node.getAttribute(attr[1]);
  if (value == null) return false;
  return attr[2] === undefined || value === attr[2];
}

export function makeModePickerNode({ tag = 'div', text = '', attrs = {}, rect = { x: 0, y: 0, w: 0, h: 0 }, tokens = [], parent = null } = {}) {
  const node = {
    nodeType: 1,
    tagName: tag,
    textContent: text,
    innerText: text,
    className: '',
    attrs,
    parent,
    tokens,
    isContentEditable: false,
    disabled: false,
    readOnly: false,
    get localName() { return this.tagName.toLowerCase(); },
    get parentElement() { return this.parent; },
    get type() {
      const type = String(this.attrs.type || '').toLowerCase();
      if (this.tagName === 'button') return ['button', 'reset', 'submit'].includes(type) ? type : 'submit';
      return type || 'text';
    },
    get form() { return this.closest('form'); },
    hasAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attrs, name) ? String(this.attrs[name]) : null;
    },
    getBoundingClientRect() {
      return { x: rect.x, y: rect.y, left: rect.x, top: rect.y, width: rect.w, height: rect.h, right: rect.x + rect.w, bottom: rect.y + rect.h };
    },
    matches(part) {
      return modePickerPartMatches(this, String(part).trim());
    },
    closest(selectorList) {
      let current = this;
      while (current) {
        for (const part of String(selectorList).split(',')) {
          if (modePickerPartMatches(current, part.trim())) return current;
        }
        current = current.parent || null;
      }
      return null;
    },
    contains(other) {
      let current = other || null;
      while (current) {
        if (current === this) return true;
        current = current.parent || null;
      }
      return false;
    },
    querySelectorAll(selectorList) {
      const sel = String(selectorList);
      return modePickerNodes.filter((candidate) => {
        let current = candidate;
        let inside = false;
        while (current) {
          if (current === this) {
            inside = true;
            break;
          }
          current = current.parent || null;
        }
        return inside && candidate.tokens.some((token) => sel.includes(token));
      });
    }
  };
  return node;
}

export function buildModePickerDom({
  checked = false, slider = false, composerMode = null, surfaceSwitcher = false, composerLabel = null, headerMode = null, headerHidden = false,
  promptRect = { x: 400, y: 800, w: 600, h: 48 }
} = {}) {
  const body = makeModePickerNode({ tag: 'body', rect: { x: 0, y: 0, w: 1280, h: 900 } });
  const prompt = makeModePickerNode({
    tag: 'textarea',
    attrs: composerLabel ? { 'aria-label': composerLabel }
      : composerMode ? { 'aria-label': composerMode === 'work' ? 'Work with ChatGPT' : 'Ask ChatGPT' } : {},
    rect: promptRect,
    tokens: ['#prompt-textarea', 'textarea'],
    parent: body
  });
  // Shaped like the 2026-09-25 surface: a mode popover that shows the Pro
  // option ("6" is the remaining-run badge), a usage meter, and slider help.
  const menu = makeModePickerNode({
    tag: 'div',
    text: '6 Pro\nConsumes usage limits faster\nPro, 5 of 5',
    attrs: { role: 'menu' },
    rect: { x: 380, y: 520, w: 320, h: 300 },
    tokens: ['[role="menu"]'],
    parent: body
  });
  modePickerNodes.push(body, prompt, menu);
  if (headerMode) {
    // Shaped like the 2026-12-14 -> 2026-12-16 sidebar mode button; when the
    // sidebar is collapsed it remains attached in the DOM with a 0x0 rect.
    modePickerNodes.push(makeModePickerNode({
      tag: 'button', text: headerMode,
      attrs: { 'aria-label': `Switch mode, current mode: ${headerMode}`, 'aria-haspopup': 'menu' },
      rect: headerHidden ? { x: 0, y: 0, w: 0, h: 0 } : { x: 10, y: 10, w: 112, h: 32 },
      tokens: ['button[aria-label^="Switch mode, current mode:"]'],
      parent: body
    }));
  }
  if (surfaceSwitcher) {
    const group = makeModePickerNode({
      attrs: { 'aria-label': 'Composer mode' },
      rect: surfaceSwitcher === 'hidden' ? { x: 0, y: 0, w: 0, h: 0 } : { x: 200, y: 20, w: 200, h: 40 },
      tokens: ['[aria-label="Composer mode"]'],
      parent: body
    });
    const chat = makeModePickerNode({
      tag: 'button', text: 'Chat',
      attrs: { 'aria-pressed': composerMode === 'chat' ? 'true' : 'false' },
      rect: { x: 200, y: 20, w: 100, h: 40 },
      tokens: ['button'], parent: group
    });
    const work = makeModePickerNode({
      tag: 'button', text: 'Work',
      attrs: { 'aria-pressed': composerMode === 'work' ? 'true' : 'false' },
      rect: { x: 300, y: 20, w: 100, h: 40 },
      tokens: ['button'], parent: group
    });
    modePickerNodes.push(group, chat, work);
  }
  if (slider && typeof slider === 'object') {
    // Shaped like the 2026-12-14 menu: a Power row around the thumb, pointing
    // with aria-describedby at a status line that names the level.
    const row = makeModePickerNode({
      tag: 'div',
      attrs: { role: 'menuitem', 'aria-label': 'Power', 'aria-describedby': 'power-status power-help' },
      rect: { x: 676, y: 458, w: 256, h: 24 },
      tokens: ['[role="menuitem"][aria-label="Power"]'],
      parent: menu
    });
    // The live row holds no data-model-reasoning-effort-slider wrapper.
    row.querySelector = () => null;
    const thumb = makeModePickerNode({
      tag: 'span',
      attrs: {
        role: 'slider', 'aria-hidden': 'true', 'data-orientation': 'horizontal',
        'aria-valuemin': '0', 'aria-valuemax': String(slider.max), 'aria-valuenow': String(slider.now)
      },
      rect: { x: 690 + (slider.now / slider.max) * 228 - 14, y: 456, w: 28, h: 28 },
      tokens: ['[role="slider"]', '[aria-valuenow]'],
      parent: row
    });
    const help = makeModePickerNode({ tag: 'span', text: 'Use Left and Right arrow keys to adjust power', attrs: { id: 'power-help' }, rect: { x: 667, y: 470, w: 1, h: 1 }, parent: menu });
    modePickerNodes.push(row, thumb, help);
    if (slider.status !== null) {
      modePickerNodes.push(makeModePickerNode({ tag: 'span', text: slider.status, attrs: { id: 'power-status', role: 'status' }, rect: { x: 667, y: 470, w: 1, h: 1 }, parent: menu }));
    }
  } else if (slider) {
    const track = makeModePickerNode({
      tag: 'div',
      attrs: { 'data-orientation': 'horizontal' },
      rect: { x: 390, y: 700, w: 300, h: 20 },
      parent: menu
    });
    const thumb = makeModePickerNode({
      tag: 'div',
      text: 'Pro',
      attrs: {
        role: 'slider',
        'aria-label': 'Power',
        'aria-valuemin': '0',
        'aria-valuemax': '4',
        'aria-valuenow': '4',
        'aria-describedby': 'power-status'
      },
      rect: { x: 600, y: 706, w: 12, h: 24 },
      tokens: ['[role="slider"]', '[aria-valuenow]'],
      parent: track
    });
    const status = makeModePickerNode({ tag: 'span', text: 'Pro, 5 of 5.', attrs: { id: 'power-status' }, rect: { x: 390, y: 700, w: 1, h: 1 }, parent: menu });
    modePickerNodes.push(track, thumb, status);
  } else {
    const row = makeModePickerNode({
      tag: 'div',
      text: '6 Pro',
      attrs: { role: 'menuitemradio', 'aria-checked': checked ? 'true' : 'false' },
      rect: { x: 390, y: 540, w: 300, h: 130 },
      tokens: ['[role="menuitemradio"]', '[aria-checked]', 'div'],
      parent: menu
    });
    const label = makeModePickerNode({
      tag: 'span',
      text: '6 Pro',
      rect: { x: 398, y: 548, w: 64, h: 18 },
      tokens: ['span'],
      parent: row
    });
    modePickerNodes.push(row, label);
  }
  const document = {
    body,
    title: 'ChatGPT',
    readyState: 'complete',
    querySelectorAll(selectorList) {
      const sel = String(selectorList);
      return modePickerNodes.filter((node) => node.tokens.some((token) => sel.includes(token)));
    },
    querySelector(selectorList) {
      return this.querySelectorAll(selectorList)[0] || null;
    },
    getElementById(id) {
      return modePickerNodes.find((node) => node.attrs.id === id) || null;
    }
  };
  return {
    document,
    location: { href: 'https://chatgpt.com/', hostname: 'chatgpt.com' },
    window: { getComputedStyle: () => ({}) }
  };
}

export const modePickerNodes = [];

export async function surfaceSnapshot({ hostname = 'chatgpt.com', ...options }) {
  modePickerNodes.length = 0;
  const dom = buildModePickerDom(options);
  dom.location.hostname = hostname;
  const controller = new ChatGPTController({
    page: { evaluate: async (js) => vm.runInNewContext(js, dom) },
    selectors: { promptTextarea: '#prompt-textarea', sendButton: 'button[data-testid="send-button"]' }
  });
  return (await controller.detectChallenge()).chatSurface;
}

export function collapsedUserMessage(text, { expands = true } = {}) {
  let expanded = false;
  let clicked = false;
  const toggle = {
    get textContent() { return expanded ? 'Show less' : 'Show more'; },
    getAttribute(name) { return name === 'aria-expanded' ? String(expanded) : null; },
    click() { clicked = true; }
  };
  const node = {
    isConnected: true,
    get textContent() { return expanded ? text : text.slice(0, 10_238); },
    querySelectorAll(selector) {
      return selector.startsWith('button') ? [toggle] : [];
    }
  };
  return {
    node,
    toggle,
    settle() { if (clicked && expands) expanded = true; },
    get clicked() { return clicked; }
  };
}

export const LONG_DELIVERY_PROMPT = Array.from({ length: 81 }, (_, index) =>
  `Line ${index + 1}: ${'Preserve this distinct prompt line through collapsed rendering. '.repeat(2)}`
).join('\n');
