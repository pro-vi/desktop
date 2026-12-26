import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { parsePickerRequest } from '../picker-contract.mjs';
import {
  applyChatGptTwoViewPicker,
  buildChatGptPickerVerification,
  discoverChatGptProviderOptions,
  isChatGptWorkOnlyModelLabel,
  resolveChatGptPickerPlan,
  resolveLegacyAliases
} from '../providers/chatgpt/picker.mjs';

// Realistic in-memory fake DOM modelling ChatGPT's two-view merged picker:
// - View 1 holds the 6-level Power slider + `Fast` checkbox (only on Astra levels 3-5)
// - View 2 sits inside an `opacity: 0` wrapper while View 1 is active (MUST NOT be clicked before toggling View 2!)
// - `Older models` submenu holds sunset-badged models (`GPT-5.2 Pro leaving on Dec 23`)
// `olderRowDelayMs`: how long after the model list the "Older models" row is drawn.
function createFakeTwoViewChatGptPage({ initialStep = 5, initialFast = true, activeMode = 'chatgpt', olderRowDelayMs = 0 } = {}) {
  const state = {
    url: 'https://chatgpt.com/',
    activeMode,
    menuOpen: false,
    view: 1, // 1 = Power slider + Fast, 2 = Model list
    olderOpen: false,
    step: initialStep,
    fast: initialFast,
    selectedModel: 'Default',
    occludedClicks: 0,
    escapeCount: 0
  };

  let listShownAt = 0;

  const stepLabels = [
    'Instant, 1 of 6.',
    'Medium, 2 of 6.',
    'High, 3 of 6.',
    'Light, 4 of 6.',
    'Medium, 5 of 6.',
    'Pro, 6 of 6. Consumes usage faster'
  ];

  function makeNode({
    tagName = 'DIV',
    attrs = {},
    text = '',
    rect = { x: 100, y: 100, width: 120, height: 32 },
    style = {},
    parent = null,
    onClick = null,
    closestMatch = {}
  }) {
    const node = {
      nodeType: 1,
      tagName,
      parentElement: parent,
      innerText: text,
      textContent: text,
      disabled: attrs['aria-disabled'] === 'true',
      _attrs: attrs,
      _rect: rect,
      _style: { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', ...style },
      _onClick: onClick,
      getAttribute: (k) => (Object.hasOwn(attrs, k) ? attrs[k] : null),
      hasAttribute: (k) => Object.hasOwn(attrs, k),
      getBoundingClientRect: () => ({ ...rect, left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height }),
      contains: (other) => other === node,
      closest: (sel) => closestMatch[sel] || null
    };
    return node;
  }

  function buildDom() {
    const allNodes = [];
    const clickTargets = [];
    const register = (n, clickable = true) => {
      allNodes.push(n);
      if (clickable) clickTargets.push(n);
      return n;
    };

    const modeSwitch = register(makeNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': `Switch mode, current mode: ${state.activeMode === 'codex' ? 'Codex' : 'ChatGPT'}` },
      rect: { x: 10, y: 10, width: 80, height: 24 }
    }));

    const trigger = register(makeNode({
      tagName: 'BUTTON',
      attrs: {
        'data-composer-navigation-target': 'reasoning',
        'aria-label': 'Select ChatGPT model',
        'aria-expanded': state.menuOpen ? 'true' : 'false'
      },
      text: `Select ChatGPT model ${state.selectedModel}`,
      rect: { x: 40, y: 400, width: 160, height: 32 },
      onClick: () => { state.menuOpen = !state.menuOpen; if (!state.menuOpen) { state.view = 1; state.olderOpen = false; } }
    }));

    let statusNode = null;
    if (state.menuOpen) {
      const view1Wrap = makeNode({ style: { opacity: state.view === 1 ? '1' : '0' } });
      const view2Wrap = makeNode({ style: { opacity: state.view === 2 ? '1' : '0' } });

      statusNode = makeNode({ attrs: { id: 'slider-status' }, text: stepLabels[state.step], parent: view1Wrap });

      register(makeNode({
        attrs: {
          role: 'slider',
          'aria-valuemin': '0',
          'aria-valuemax': '5',
          'aria-valuenow': String(state.step),
          'aria-describedby': 'slider-status'
        },
        rect: { x: 100, y: 200, width: 250, height: 28 },
        parent: view1Wrap,
        onClick: (x) => {
          const frac = Math.max(0, Math.min(1, (x - 100) / 250));
          state.step = Math.round(frac * 5);
        }
      }));

      if (state.step >= 3) {
        register(makeNode({
          attrs: { role: 'menuitemcheckbox', 'aria-label': 'Fast', 'aria-checked': state.fast ? 'true' : 'false' },
          text: 'Fast Increased usage',
          rect: { x: 100, y: 240, width: 200, height: 30 },
          parent: view1Wrap,
          onClick: () => { state.fast = !state.fast; }
        }));
      }

      register(makeNode({
        attrs: { role: 'menuitem', 'data-model-picker-view-toggle': 'true' },
        text: state.view === 1 ? 'Choose model' : 'Back',
        rect: { x: 100, y: 280, width: 200, height: 30 },
        onClick: () => { state.view = state.view === 1 ? 2 : 1; state.olderOpen = false; listShownAt = Date.now(); }
      }));

      const primaryModels = [
        { id: 'default', label: 'Default', surface: '', fast: '' },
        { id: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', surface: 'work', fast: 'true' },
        { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', surface: '', fast: 'false' }
      ];
      primaryModels.forEach((m, idx) => {
        register(makeNode({
          attrs: {
            role: 'menuitem',
            'data-model-id': m.id,
            'aria-checked': state.selectedModel === m.label ? 'true' : 'false',
            ...(m.surface ? { 'data-implied-surface': m.surface } : {}),
            ...(m.fast ? { 'data-supports-fast': m.fast } : {})
          },
          text: m.label,
          rect: { x: 100, y: 100 + idx * 32, width: 200, height: 28 },
          parent: view2Wrap,
          onClick: () => {
            if (state.view !== 2) { state.occludedClicks += 1; return; }
            state.selectedModel = m.label;
          }
        }));
      });

      if (Date.now() - listShownAt >= olderRowDelayMs) register(makeNode({
        attrs: { role: 'menuitem', 'aria-haspopup': 'menu', 'aria-expanded': state.olderOpen ? 'true' : 'false' },
        text: 'Older models',
        rect: { x: 100, y: 320, width: 200, height: 28 },
        parent: view2Wrap,
        onClick: () => {
          if (state.view !== 2) { state.occludedClicks += 1; return; }
          state.olderOpen = true;
        }
      }));

      if (state.olderOpen && state.view === 2) {
        const olderWrap = makeNode({ attrs: { 'data-older-models-menu': 'true' }, parent: view2Wrap });
        register(makeNode({
          attrs: {
            role: 'menuitem',
            'data-model-id': 'gpt-5.2-pro',
            'aria-checked': state.selectedModel === 'GPT-5.2 Pro' ? 'true' : 'false'
          },
          text: 'GPT-5.2 Pro leaving on Dec 23',
          rect: { x: 320, y: 320, width: 220, height: 28 },
          parent: olderWrap,
          closestMatch: { '[data-older-models-menu="true"], [data-submenu="older-models"]': olderWrap },
          onClick: () => { state.selectedModel = 'GPT-5.2 Pro'; }
        }));
      }
    }

    const matchSelector = (node, selector) => selector.split(',').map((s) => s.trim()).some((part) => {
      if (part === 'button[data-composer-navigation-target="reasoning"]') return node === trigger;
      if (part === 'button[aria-label^="Switch mode, current mode:"]') return node === modeSwitch;
      if (part === '[role="slider"]') return node.getAttribute('role') === 'slider';
      if (part === '[role="menuitemcheckbox"][aria-label="Fast"]') return node.getAttribute('role') === 'menuitemcheckbox' && node.getAttribute('aria-label') === 'Fast';
      if (part === '[role="menuitem"][data-model-picker-view-toggle="true"]' || part === '[data-model-picker-view-toggle="true"]') return node.getAttribute('data-model-picker-view-toggle') === 'true';
      if (part === '[role="menuitem"][aria-haspopup="menu"]') return node.getAttribute('role') === 'menuitem' && node.getAttribute('aria-haspopup') === 'menu';
      if (part === '[role="menuitem"]' || part === '[role="menuitemradio"]') return node.getAttribute('role') === 'menuitem' || node.getAttribute('role') === 'menuitemradio';
      return false;
    });

    const isNodeOccluded = (node) => {
      for (let cur = node; cur; cur = cur.parentElement) {
        if (cur._style?.opacity === '0' || cur._style?.display === 'none') return true;
      }
      return false;
    };

    const document = {
      querySelectorAll: (sel) => allNodes.filter((n) => matchSelector(n, sel)),
      getElementById: (id) => (id === 'slider-status' ? statusNode : null),
      elementFromPoint: (x, y) => {
        // Return topmost non-occluded node covering (x, y).
        for (let i = clickTargets.length - 1; i >= 0; i -= 1) {
          const n = clickTargets[i];
          if (isNodeOccluded(n)) continue;
          const r = n._rect;
          if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return n;
        }
        return null;
      }
    };
    const window = { getComputedStyle: (n) => n._style };
    return { document, window, location: { href: state.url } };
  }

  let lastX = 0;
  let lastY = 0;
  return {
    state,
    getUrl: async () => state.url,
    evaluate: async (js) => {
      const env = buildDom();
      return vm.runInNewContext(js, env);
    },
    moveMouse: async (x, y) => { lastX = x; lastY = y; },
    mouseDown: async (x, y) => { lastX = x; lastY = y; },
    mouseUp: async (x, y) => {
      const env = buildDom();
      const target = env.document.elementFromPoint(x ?? lastX, y ?? lastY);
      if (target?._onClick) target._onClick(x ?? lastX, y ?? lastY);
    },
    sendKey: async (key) => {
      if (key === 'Escape') {
        state.escapeCount += 1;
        state.menuOpen = false;
        state.view = 1;
        state.olderOpen = false;
      }
    }
  };
}

test('two-view ChatGPT discovery reads View 1, View 2, and Older models, strips sunset badge, and restores overlays', async () => {
  const page = createFakeTwoViewChatGptPage({ initialStep: 5, initialFast: true });
  const { snapshot } = await discoverChatGptProviderOptions(page, { tabId: 'tab-1' });

  assert.equal(snapshot.vendorId, 'chatgpt');
  assert.equal(snapshot.current.sliderIndex, 5);
  assert.equal(snapshot.current.fast, true);
  assert.equal(snapshot.efforts.length, 6);
  assert.ok(snapshot.models.some((m) => m.label === 'GPT-6.3 Astra' && m.group === 'primary'));
  assert.ok(snapshot.models.some((m) => m.label === 'GPT-5.2 Pro' && m.group === 'older'), 'sunset badge must be stripped');
  assert.equal(page.state.menuOpen, false, 'discovery must close menu it opened');
  assert.equal(page.state.step, 5, 'discovery must not alter active slider step');
  assert.equal(page.state.fast, true, 'discovery must not alter active fast flag');
  assert.equal(page.state.occludedClicks, 0, 'must never click occluded opacity: 0 View 2 items');
});

test('two-view ChatGPT picker applies model, numeric 0 effort, fast false, Older models, and fails closed on ambiguity', async () => {
  // 1. GPT-6.3 Astra + medium + fast: false selects step 4 and unchecks Fast.
  const pageAstra = createFakeTwoViewChatGptPage({ initialStep: 5, initialFast: true });
  const astraApplied = await applyChatGptTwoViewPicker(pageAstra, {
    pickerIntent: parsePickerRequest({ modelIntent: 'GPT-6.3 Astra', effort: 'medium', fast: false })
  });
  assert.equal(astraApplied.confirmed, true);
  assert.equal(astraApplied.sliderIndex, 4);
  assert.strictEqual(astraApplied.fast, false);
  assert.equal(pageAstra.state.fast, false);
  assert.equal(pageAstra.state.occludedClicks, 0);

  // 2. Numeric effort: 0 + surface: 'chat' moves slider to step 0 (Instant).
  const pageZero = createFakeTwoViewChatGptPage({ initialStep: 5, initialFast: false });
  const zeroApplied = await applyChatGptTwoViewPicker(pageZero, {
    pickerIntent: parsePickerRequest({ effort: 0, surface: 'chat' })
  });
  assert.equal(zeroApplied.confirmed, true);
  assert.strictEqual(zeroApplied.sliderIndex, 0);
  assert.equal(zeroApplied.surface, 'chat');

  // 3. Legacy modeIntent: 'thinking' deterministically selects step 1 (6.2 Sol Medium).
  const pageThinking = createFakeTwoViewChatGptPage({ initialStep: 5, initialFast: false });
  const thinkingApplied = await applyChatGptTwoViewPicker(pageThinking, {
    pickerIntent: parsePickerRequest({ modeIntent: 'thinking' })
  });
  assert.equal(thinkingApplied.sliderIndex, 1);

  // 4. Older model (`GPT-5.2 Pro`) toggles View 2 -> Older models without touching occluded items.
  const pageOlder = createFakeTwoViewChatGptPage({ initialStep: 5, initialFast: false });
  const olderApplied = await applyChatGptTwoViewPicker(pageOlder, {
    pickerIntent: parsePickerRequest({ modelIntent: 'GPT-5.2 Pro' })
  });
  assert.equal(olderApplied.confirmed, true);
  assert.equal(pageOlder.state.selectedModel, 'GPT-5.2 Pro');
  assert.equal(pageOlder.state.occludedClicks, 0);

  // 5. Bare effort: 'medium' on Default without modelIntent or sliderIndex fails closed with picker_intent_ambiguous!
  const pageAmbiguous = createFakeTwoViewChatGptPage({ initialStep: 5, initialFast: false });
  await assert.rejects(
    () => applyChatGptTwoViewPicker(pageAmbiguous, {
      pickerIntent: parsePickerRequest({ effort: 'medium' })
    }),
    (err) => err.code === 'picker_intent_ambiguous' && err.data.candidates.length === 2
  );
});

test('an older model is selected when its row is drawn after the rest of the list', async () => {
  // 106 and 107 ms on the live page (2026-12-26).
  const page = createFakeTwoViewChatGptPage({ olderRowDelayMs: 107 });
  const applied = await applyChatGptTwoViewPicker(page, { pickerIntent: parsePickerRequest({ modelIntent: 'GPT-5.2 Pro' }) });
  assert.deepEqual([applied.confirmed, page.state.selectedModel], [true, 'GPT-5.2 Pro']);
});

test('chatgpt_surface_guard_non_firing_cases and firing incompatibilities', async () => {
  const page = createFakeTwoViewChatGptPage({ initialStep: 5, initialFast: false });
  const { snapshot: options } = await discoverChatGptProviderOptions(page);

  // Firing cases:
  assert.throws(
    () => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ surface: 'chat', modelIntent: 'GPT-6.3 Astra' }), options }),
    /surface_incompatible_with_model/
  );
  assert.throws(
    () => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ surface: 'work' }), options, research: true }),
    /surface_incompatible_with_model/
  );
  assert.throws(
    () => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ modelIntent: 'GPT-6.3 Astra' }), options, research: true }),
    /surface_incompatible_with_model/
  );
  assert.throws(
    () => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ effort: 5 }), options, research: true }),
    /surface_incompatible_with_model/
  );
  assert.throws(
    () => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ modeIntent: 'extended-pro' }), options, research: true }),
    /surface_incompatible_with_model/
  );
  assert.throws(
    () => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ effort: 0, fast: true }), options }),
    /fast_toggle_unsupported/
  );
  assert.throws(
    () => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ effort: 0 }), options, activeMode: 'codex' }),
    /surface_incompatible_with_model/
  );

  // Adjacent non-firing cases (MUST PASS):
  assert.doesNotThrow(() => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ modelIntent: 'GPT-6.3 Astra' }), options }));
  assert.doesNotThrow(() => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ surface: 'chat', effort: 0 }), options }));
  assert.doesNotThrow(() => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ effort: 0, fast: false }), options }));
  assert.doesNotThrow(() => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({ modeIntent: 'instant' }), options, research: true }));
  assert.doesNotThrow(() => resolveChatGptPickerPlan({ pickerIntent: parsePickerRequest({}), options, research: true }));
});

test('resolveLegacyAliases rejects contradictory mode/axis combinations and composes thinking with Astra', async () => {
  assert.throws(
    () => resolveLegacyAliases(parsePickerRequest({ modeIntent: 'extended-pro', effort: 0 })),
    (err) => err.code === 'picker_intent_conflict' && err.data.axis === 'effort'
  );
  assert.throws(
    () => resolveLegacyAliases(parsePickerRequest({ modeIntent: 'instant', modelIntent: 'GPT-6.3 Astra' })),
    (err) => err.code === 'picker_intent_conflict' && err.data.axis === 'model'
  );

  const composed = resolveLegacyAliases(parsePickerRequest({ modeIntent: 'thinking', modelIntent: 'GPT-6.3 Astra' }));
  assert.deepEqual(composed, { model: 'GPT-6.3 Astra', effort: 'medium' });

  const page = createFakeTwoViewChatGptPage({ initialStep: 5, initialFast: false });
  const { snapshot: options } = await discoverChatGptProviderOptions(page);
  const plan = resolveChatGptPickerPlan({
    pickerIntent: parsePickerRequest({ modeIntent: 'thinking', modelIntent: 'GPT-6.3 Astra' }),
    options
  });
  assert.equal(plan.targetModel?.label, 'GPT-6.3 Astra');
  assert.equal(plan.targetStep?.sliderIndex, 4);
  assert.equal(plan.targetStep?.label, 'Medium');
});

test('fast: false on a non-Astra step succeeds as a no-op with honest no_fast_control provenance', async () => {
  const page = createFakeTwoViewChatGptPage({ initialStep: 5, initialFast: true });
  const requested = parsePickerRequest({ effort: 0, fast: false });
  const applied = await applyChatGptTwoViewPicker(page, { pickerIntent: requested });
  assert.equal(applied.confirmed, true);
  assert.strictEqual(applied.sliderIndex, 0);
  assert.strictEqual(applied.fast, false);
  assert.strictEqual(applied.hasFastControl, false);

  const verified = buildChatGptPickerVerification({
    requested,
    confirmedBeforeSend: applied,
    responseModeEvidence: { source: 'response_metadata', modelSlug: 'gpt-6-2', thinkingEffort: null }
  });
  assert.deepEqual(verified.fast, {
    requested: false,
    actual: false,
    confirmedBeforeSend: false,
    afterAnswer: false,
    status: 'unverified',
    source: 'no_fast_control'
  });
});

test('buildChatGptPickerVerification reports observed backend provenance and keeps fast composer_confirmed', () => {
  const verified = buildChatGptPickerVerification({
    requested: parsePickerRequest({ modelIntent: 'GPT-6.3 Astra', effort: 5, surface: 'work', fast: true }),
    confirmedBeforeSend: { model: 'GPT-6.3 Astra', effort: 'Pro', surface: 'work', fast: true },
    responseModeEvidence: { source: 'response_metadata', modelSlug: 'gpt-6.3-astra-wm', thinkingEffort: 'ultra' }
  });
  assert.equal(verified.model.status, 'observed');
  assert.equal(verified.effort.status, 'observed');
  assert.equal(verified.surface.status, 'observed');
  assert.equal(verified.fast.status, 'composer_confirmed');

  // Unprobed -wm effort (`high`) remains unverified rather than falsely observed!
  const unprobed = buildChatGptPickerVerification({
    requested: parsePickerRequest({ effort: 2 }),
    confirmedBeforeSend: { model: '6.2 Sol', effort: 'High', surface: 'work' },
    responseModeEvidence: { source: 'response_metadata', modelSlug: 'gpt-6-2-thinking-wm', thinkingEffort: 'high' }
  });
  assert.equal(unprobed.effort.status, 'unverified');

  // Downgraded effort (`ultra` requested, `standard` returned) marks mismatch!
  const downgraded = buildChatGptPickerVerification({
    requested: parsePickerRequest({ effort: 5 }),
    confirmedBeforeSend: { model: '6.3 Astra', effort: 'Pro', surface: 'work' },
    responseModeEvidence: { source: 'response_metadata', modelSlug: 'gpt-6.3-astra-wm', thinkingEffort: 'standard' }
  });
  assert.equal(downgraded.effort.status, 'mismatch');
});

test('Power slider thumb inside aria-hidden span is discovered in View 1 and hidden in View 2', async () => {
  let menuOpen = false;
  let view = 1;
  let olderHovered = false;
  let olderPolls = 0;

  function makeNode({ tagName = 'DIV', attrs = {}, text = '', rect = { x: 0, y: 0, width: 100, height: 24 }, style = {}, parent = null, onClick = null, onHover = null }) {
    const node = {
      nodeType: 1,
      tagName,
      parentElement: parent,
      innerText: text,
      textContent: text,
      disabled: false,
      _attrs: attrs,
      _rect: rect,
      _style: { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto', ...style },
      _onClick: onClick,
      _onHover: onHover,
      getAttribute: (k) => (Object.hasOwn(attrs, k) ? attrs[k] : null),
      hasAttribute: (k) => Object.hasOwn(attrs, k),
      getBoundingClientRect: () => ({ ...rect, left: rect.x, top: rect.y, right: rect.x + rect.width, bottom: rect.y + rect.height }),
      contains: (other) => {
        for (let cur = other; cur; cur = cur.parentElement) if (cur === node) return true;
        return false;
      },
      closest: () => null,
      querySelectorAll: (sel) => {
        if (sel === '[role="slider"]') return allNodes.filter((n) => n.getAttribute('role') === 'slider' && node.contains(n));
        return [];
      },
      querySelector: () => null
    };
    return node;
  }

  let allNodes = [];
  let clickTargets = [];
  function build() {
    allNodes = [];
    clickTargets = [];
    const reg = (n, clickable = true) => { allNodes.push(n); if (clickable) clickTargets.push(n); return n; };
    reg(makeNode({
      tagName: 'BUTTON',
      attrs: { 'aria-label': 'Switch mode, current mode: ChatGPT' },
      rect: { x: 10, y: 10, width: 80, height: 24 }
    }));
    reg(makeNode({
      tagName: 'BUTTON',
      attrs: { 'data-composer-navigation-target': 'reasoning', 'aria-label': 'Select ChatGPT model', 'aria-expanded': menuOpen ? 'true' : 'false' },
      text: '6.2 Sol Medium',
      rect: { x: 40, y: 400, width: 140, height: 32 },
      onClick: () => { menuOpen = !menuOpen; if (!menuOpen) { view = 1; olderHovered = false; olderPolls = 0; } }
    }));
    if (menuOpen) {
      const v1 = makeNode({ style: { opacity: view === 1 ? '1' : '0' } });
      const v2 = makeNode({ style: { opacity: view === 2 ? '1' : '0' }, attrs: view === 2 ? {} : { inert: '', 'aria-hidden': 'true' } });
      const powerRow = reg(makeNode({
        attrs: { role: 'menuitem', 'aria-label': 'Power' },
        rect: { x: 100, y: 200, width: 256, height: 24 },
        parent: v1
      }));
      const ariaHiddenSpan = makeNode({ tagName: 'SPAN', attrs: { 'aria-hidden': 'true' }, parent: powerRow });
      reg(makeNode({
        tagName: 'SPAN',
        attrs: { role: 'slider', 'aria-valuemin': '0', 'aria-valuemax': '5', 'aria-valuenow': '1' },
        rect: { x: 140, y: 198, width: 28, height: 28 },
        parent: ariaHiddenSpan
      }), false);
      reg(makeNode({
        attrs: { role: 'menuitem', 'data-model-picker-view-toggle': 'true' },
        text: 'Select model',
        rect: { x: 100, y: 160, width: 140, height: 28 },
        parent: v1,
        onClick: () => { view = view === 1 ? 2 : 1; }
      }));
      reg(makeNode({
        attrs: { role: 'menuitemradio', 'aria-checked': 'true' },
        text: 'Default',
        rect: { x: 100, y: 160, width: 160, height: 28 },
        parent: v2
      }));
      // Older models marks expanded immediately on hover, but mounts submenu item on poll 2.
      reg(makeNode({
        attrs: { role: 'menuitem', 'aria-haspopup': 'menu', 'aria-expanded': olderHovered ? 'true' : 'false' },
        text: 'Older models',
        rect: { x: 100, y: 220, width: 160, height: 28 },
        parent: v2,
        onHover: () => { olderHovered = true; }
      }));
      if (olderHovered) {
        olderPolls += 1;
        if (olderPolls >= 2) {
          reg(makeNode({
            attrs: { role: 'menuitemradio', 'aria-checked': 'false' },
            text: 'GPT-6.2 Astra',
            rect: { x: 280, y: 220, width: 160, height: 28 }
          }));
        }
      }
    }
    return { allNodes, clickTargets };
  }

  const page = {
    evaluate: async (script) => {
      const { allNodes: nodes } = build();
      const matches = (node, sel) => sel.split(',').map((s) => s.trim()).some((part) => {
        if (part === 'button[aria-label^="Switch mode, current mode:"]') return node.tagName === 'BUTTON' && String(node.getAttribute('aria-label') || '').startsWith('Switch mode, current mode:');
        if (part === 'button[data-composer-navigation-target="reasoning"]') return node.getAttribute('data-composer-navigation-target') === 'reasoning';
        if (part === '[role="menuitem"][aria-label="Power"]') return node.getAttribute('role') === 'menuitem' && node.getAttribute('aria-label') === 'Power';
        if (part === '[role="slider"]') return node.getAttribute('role') === 'slider';
        if (part === '[role="menuitem"][data-model-picker-view-toggle="true"]' || part === '[data-model-picker-view-toggle="true"]') return node.getAttribute('data-model-picker-view-toggle') === 'true';
        if (part === '[role="menuitem"]' || part === '[aria-haspopup="menu"]' || part === '[role="menuitem"], [aria-haspopup="menu"]') return node.getAttribute('role') === 'menuitem' || node.getAttribute('aria-haspopup') === 'menu';
        if (part === '[role="menu"]') return menuOpen;
        if (part.includes('[role="menuitemradio"]')) return ['menuitem', 'menuitemradio'].includes(node.getAttribute('role'));
        return false;
      });
      const ctx = {
        location: { href: 'https://chatgpt.com/' },
        window: { getComputedStyle: (n) => n._style },
        document: {
          querySelectorAll: (sel) => nodes.filter((n) => matches(n, sel)),
          getElementById: () => null,
          elementFromPoint: (x, y) => {
            const visibleHits = nodes.filter((n) => {
              for (let c = n; c; c = c.parentElement) if (parseFloat(c._style.opacity) === 0 || c.hasAttribute('inert')) return false;
              return x >= n._rect.x && x <= n._rect.x + n._rect.width && y >= n._rect.y && y <= n._rect.y + n._rect.height;
            });
            return visibleHits.at(-1) || null;
          }
        }
      };
      return vm.runInNewContext(script, ctx);
    },
    moveMouse: async (x, y) => {
      const { clickTargets: targets } = build();
      const hit = targets.find((n) => {
        for (let c = n; c; c = c.parentElement) if (parseFloat(c._style.opacity) === 0 || c.hasAttribute('inert')) return false;
        return x >= n._rect.x && x <= n._rect.x + n._rect.width && y >= n._rect.y && y <= n._rect.y + n._rect.height;
      });
      hit?._onHover?.(x, y);
    },
    mouseDown: async (x, y) => {
      const { clickTargets: targets } = build();
      const hit = targets.find((n) => {
        for (let c = n; c; c = c.parentElement) if (parseFloat(c._style.opacity) === 0 || c.hasAttribute('inert')) return false;
        return x >= n._rect.x && x <= n._rect.x + n._rect.width && y >= n._rect.y && y <= n._rect.y + n._rect.height;
      });
      hit?._onClick?.(x, y);
    },
    mouseUp: async () => {},
    sendKey: async (key) => { if (key === 'Escape') { menuOpen = false; view = 1; olderHovered = false; } }
  };

  const { snapshot } = await discoverChatGptProviderOptions(page, { tabId: 'tab-radix', waitMs: 1_500 });
  assert.equal(snapshot.efforts.length, 6);
  assert.equal(snapshot.current.sliderIndex, 1);
  assert.equal(snapshot.current.surface, 'work');
  assert.equal(snapshot.models.some((m) => m.label === 'GPT-6.2 Astra' && m.group === 'older'), true);
});

test('sticky non-Default model (e.g. GPT-6.1 Terra 3-step Work slider) auto-switches back to Default for Chat surface or 6-step Power indices', () => {
  const stickyTerraOptions = {
    vendorId: 'chatgpt',
    current: { model: 'GPT-6.1 Terra', effort: 'Light', sliderIndex: 0, surface: 'work', fast: null },
    models: [
      { optionId: 'default', label: 'Default', group: 'primary', selected: false, disabled: false, impliedSurface: 'unknown', supportsFast: 'unknown' },
      { optionId: 'terra', label: 'GPT-6.1 Terra', group: 'primary', selected: true, disabled: false, impliedSurface: 'work', supportsFast: 'unknown' }
    ],
    efforts: [
      { sliderIndex: 0, optionId: 'step-0', label: 'Light', modelLabel: 'GPT-6.1 Terra', impliedSurface: 'work', supportsFast: false, selected: true, disabled: false },
      { sliderIndex: 1, optionId: 'step-1', label: 'Level 2', modelLabel: 'GPT-6.1 Terra', impliedSurface: 'work', supportsFast: false, selected: false, disabled: false },
      { sliderIndex: 2, optionId: 'step-2', label: 'Level 3', modelLabel: 'GPT-6.1 Terra', impliedSurface: 'work', supportsFast: false, selected: false, disabled: false }
    ],
    surfaces: [{ id: 'chat', active: false, supported: true }, { id: 'work', active: true, supported: true }],
    tools: []
  };

  const chatPlan = resolveChatGptPickerPlan({
    pickerIntent: parsePickerRequest({ surface: 'chat', effort: 0 }),
    options: stickyTerraOptions
  });
  assert.equal(chatPlan.requiresView2, true);
  assert.equal(chatPlan.targetModel?.label, 'Default');
  assert.equal(chatPlan.targetStep?.sliderIndex, 0);
  assert.equal(chatPlan.targetStep?.impliedSurface, 'chat');

  const astraPlan = resolveChatGptPickerPlan({
    pickerIntent: parsePickerRequest({ effort: 3, fast: false }),
    options: stickyTerraOptions
  });
  assert.equal(astraPlan.requiresView2, true);
  assert.equal(astraPlan.targetModel?.label, 'Default');
  assert.equal(astraPlan.targetStep?.sliderIndex, 3);
  assert.equal(astraPlan.targetFast, false);

  // Explicitly pinning GPT-6.1 Terra + surface: chat still fails closed!
  assert.throws(
    () => resolveChatGptPickerPlan({
      pickerIntent: parsePickerRequest({ modelIntent: 'GPT-6.1 Terra', surface: 'chat' }),
      options: stickyTerraOptions
    }),
    /surface_incompatible_with_model/
  );
});

test('buildChatGptPickerVerification verifies live-observed -wm extended (High) and min (Light) efforts', () => {
  const solHigh = buildChatGptPickerVerification({
    requested: parsePickerRequest({ effort: 2 }),
    confirmedBeforeSend: { model: '6.2 Sol', effort: 'High', surface: 'work' },
    responseModeEvidence: { source: 'response_metadata', modelSlug: 'gpt-6-2-thinking-wm', thinkingEffort: 'extended' }
  });
  assert.equal(solHigh.effort.status, 'observed');
  assert.equal(solHigh.effort.afterAnswer, 'High');
  assert.equal(solHigh.effort.source, 'response_metadata');

  const astraLight = buildChatGptPickerVerification({
    requested: parsePickerRequest({ effort: 3, fast: false }),
    confirmedBeforeSend: { model: '6.3 Astra', effort: 'Light', surface: 'work', fast: false },
    responseModeEvidence: { source: 'response_metadata', modelSlug: 'gpt-6.3-astra-wm', thinkingEffort: 'min' }
  });
  assert.equal(astraLight.model.status, 'observed');
  assert.equal(astraLight.effort.status, 'observed');
  assert.equal(astraLight.effort.afterAnswer, 'Light');
  assert.equal(astraLight.fast.status, 'composer_confirmed');
  assert.equal(astraLight.fast.requested, false);

  const mismatchLight = buildChatGptPickerVerification({
    requested: parsePickerRequest({ effort: 2 }),
    confirmedBeforeSend: { model: '6.2 Sol', effort: 'High', surface: 'work' },
    responseModeEvidence: { source: 'response_metadata', modelSlug: 'gpt-6-2-thinking-wm', thinkingEffort: 'min' }
  });
  assert.equal(mismatchLight.effort.status, 'mismatch');
  assert.equal(mismatchLight.effort.afterAnswer, 'Light');
});

test('floating thread composer nested in pointer-events: none wrapper stays actionable', async () => {
  const { pageScript } = await import('../page-script.mjs');
  const { readChatGptTwoViewPickerDom } = await import('../providers/chatgpt/picker.mjs');

  const overlay = {
    nodeType: 1, tagName: 'DIV', parentElement: null,
    _style: { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'none' },
    getAttribute: () => null, hasAttribute: () => false
  };
  const form = {
    nodeType: 1, tagName: 'FORM', parentElement: overlay,
    _style: { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' },
    getAttribute: () => null, hasAttribute: () => false
  };
  const trigger = {
    nodeType: 1, tagName: 'BUTTON', parentElement: form,
    innerText: '6.2 Sol High', textContent: '6.2 Sol High',
    _style: { display: 'inline-flex', visibility: 'visible', opacity: '1', pointerEvents: 'auto' },
    _attrs: { 'data-composer-navigation-target': 'reasoning', 'aria-label': 'Select ChatGPT model', 'aria-expanded': 'false' },
    getAttribute(k) { return Object.hasOwn(this._attrs, k) ? this._attrs[k] : null; },
    hasAttribute(k) { return Object.hasOwn(this._attrs, k); },
    getBoundingClientRect: () => ({ x: 40, y: 780, left: 40, top: 780, width: 120, height: 32, right: 160, bottom: 812 }),
    contains(other) { return other === this; }
  };

  const sandbox = {
    location: { href: 'https://chatgpt.com/c/6b24356e-6ce0-83e8-87d3-9461b87c1d45' },
    window: { getComputedStyle: (n) => n._style },
    document: {
      querySelectorAll: (sel) => (sel.includes('reasoning') ? [trigger] : []),
      getElementById: () => null,
      elementFromPoint: () => trigger
    }
  };
  const state = vm.runInNewContext(pageScript(readChatGptTwoViewPickerDom, {}), sandbox);
  assert.equal(state.trigger?.text, '6.2 Sol High');
});

test('post-mutation surface guard enforces plan.targetSurface even on unmerged legacy modeIntent', async () => {
  // Unmerged legacy modeIntent ('instant' -> plan.targetSurface = 'chat', targetStep = 0)
  // while the page refuses to switch back from a 3-step Work-only model (GPT-6.1 Terra)
  // so sliderIndex stays at 0 ('Light', Work surface).
  let menuOpen = false;
  let view = 1;
  const page = {
    async getUrl() { return 'https://chatgpt.com/'; },
    async evaluate() {
      return {
        url: 'https://chatgpt.com/',
        activeMode: 'chatgpt',
        trigger: { text: 'GPT-6.1 Terra', reasoningAttr: 'standard', rect: { x: 40, y: 40, w: 120, h: 28 } },
        menuOpen,
        slider: menuOpen && view === 1
          ? { min: 0, max: 2, value: 0, statusText: 'Light, 1 of 3.', rect: { x: 100, y: 200, w: 200, h: 28 }, thumbRect: { x: 100, y: 200, w: 24, h: 24 } }
          : null,
        fastToggle: null,
        viewToggle: menuOpen ? { text: view === 1 ? 'Select model' : 'Back', rect: { x: 100, y: 150, w: 120, h: 28 } } : null,
        olderTrigger: null,
        modelItems: menuOpen && view === 2
          ? [
              { rawLabel: 'Default', selected: false, disabled: false, group: 'primary', optionId: 'default', impliedSurface: null, supportsFast: null, rect: { x: 100, y: 200, w: 160, h: 28 } },
              { rawLabel: 'GPT-6.1 Terra', selected: true, disabled: false, group: 'primary', optionId: 'terra', impliedSurface: 'work', supportsFast: false, rect: { x: 100, y: 236, w: 160, h: 28 } }
            ]
          : []
      };
    },
    async moveMouse() {},
    async mouseDown(x, y) {
      if (x >= 40 && x <= 160 && y >= 40 && y <= 68) { menuOpen = !menuOpen; view = 1; }
      else if (menuOpen && x >= 100 && x <= 220 && y >= 150 && y <= 178) { view = view === 1 ? 2 : 1; }
      else if (menuOpen && view === 2 && x >= 100 && x <= 260 && y >= 200 && y <= 228) {
        // Simulate page silently ignoring Default click while closing/returning to View 1 still on GPT-6.1 Terra.
        view = 1;
      }
    },
    async mouseUp() {},
    async sendKey(key) { if (key === 'Escape') { menuOpen = false; view = 1; } }
  };

  const unmergedIntent = parsePickerRequest({ modeIntent: 'instant' });
  assert.equal(unmergedIntent.surface, null);
  await assert.rejects(
    () => applyChatGptTwoViewPicker(page, { pickerIntent: unmergedIntent, waitMs: 400 }),
    (error) => error?.code === 'surface_incompatible_with_model' &&
      error?.data?.axis === 'surface' &&
      error?.data?.expected === 'chat' &&
      error?.data?.observed === 'work'
  );
});

test('isChatGptWorkOnlyModelLabel covers Terra, Luna, Astra, and -wm slugs via shared surface inference', () => {
  for (const workLabel of ['GPT-6.1 Terra', '6 Luna', 'GPT-6.3 Astra', '6.2 Astra', 'gpt-6-2-thinking-wm']) {
    assert.equal(isChatGptWorkOnlyModelLabel(workLabel), true, workLabel);
  }
  for (const nonWorkLabel of ['Default', '6.2 Sol', 'GPT-5.4', 'GPT-5.2 Pro', '', null]) {
    assert.equal(isChatGptWorkOnlyModelLabel(nonWorkLabel), false, String(nonWorkLabel));
  }
});
