import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAxisVerification,
  createPickerVerification,
  createProviderOptionsSnapshot,
  degradedFromPickerVerification,
  hasExplicitPickerRequest,
  mergeResolvedLegacyAliases,
  normalizeOptionLabel,
  parsePickerRequest,
  pickerError
} from '../picker-contract.mjs';
import { detectForbiddenSecret } from '../privacy-projection.mjs';
import { modeOptionLooksSelected } from '../providers/chatgpt/page.mjs';

test('parsePickerRequest preserves numeric 0 effort and explicit false fast flag', () => {
  const parsed = parsePickerRequest({
    modelIntent: 'GPT-6.2 Sol',
    effort: 0,
    surface: 'chat',
    fast: false
  });
  assert.equal(parsed.model, 'GPT-6.2 Sol');
  assert.strictEqual(parsed.effort, 0);
  assert.equal(parsed.surface, 'chat');
  assert.strictEqual(parsed.fast, false);
  assert.equal(parsed.optOut, false);
  assert.equal(hasExplicitPickerRequest(parsed), true);

  const fromStringZero = parsePickerRequest({ effort: '0' });
  assert.strictEqual(fromStringZero.effort, 0);

  const empty = parsePickerRequest({});
  assert.equal(empty.effort, null);
  assert.equal(empty.fast, null);
  assert.equal(empty.surface, null);
  assert.equal(hasExplicitPickerRequest(empty), false);
});

test('parsePickerRequest rejects conflicting top-level, nested, and opt-out combinations', () => {
  assert.throws(
    () => parsePickerRequest({ modelIntent: 'GPT-6.3 Astra', pickerIntent: { model: 'GPT-6.2 Sol' } }),
    /picker_intent_conflict/
  );
  assert.throws(
    () => parsePickerRequest({ effort: 0, pickerIntent: { effort: 5 } }),
    /picker_intent_conflict/
  );
  assert.throws(
    () => parsePickerRequest({ fast: false, pickerIntent: { fast: true } }),
    /picker_intent_conflict/
  );
  assert.throws(
    () => parsePickerRequest({ modeIntent: 'none', effort: 'high' }),
    /picker_intent_conflict/
  );
  assert.throws(
    () => parsePickerRequest({ modeIntent: 'none', effort: 0 }),
    /picker_intent_conflict/
  );
  assert.throws(
    () => parsePickerRequest({ modeIntent: 'off', effort: 0 }),
    /picker_intent_conflict/
  );
  assert.throws(
    () => parsePickerRequest({ modeIntent: 'skip', fast: false }),
    /picker_intent_conflict/
  );
  assert.throws(
    () => parsePickerRequest({ pickerIntent: { modeIntent: 'off', effort: 0 } }),
    /picker_intent_conflict/
  );
  assert.equal(parsePickerRequest({ modeIntent: 'off' }).optOut, true);
  assert.equal(parsePickerRequest({ modeIntent: 'off' }).legacyModeIntent, null);
  assert.equal(parsePickerRequest({ modeIntent: 'skip' }).optOut, true);
  assert.equal(parsePickerRequest({ modeIntent: 'skip' }).legacyModeIntent, null);
  assert.throws(
    () => parsePickerRequest({ surface: 'research' }),
    /surface_incompatible_with_model/
  );
  assert.throws(
    () => parsePickerRequest({ fast: 'yes' }),
    /fast_toggle_unsupported/
  );

  // Matching top-level and nested values succeed without conflict.
  const matching = parsePickerRequest({
    effort: 0,
    fast: false,
    pickerIntent: { effort: 0, fast: false, surface: 'chat' }
  });
  assert.strictEqual(matching.effort, 0);
  assert.strictEqual(matching.fast, false);
  assert.equal(matching.surface, 'chat');
});

test('mergeResolvedLegacyAliases merges aliases cleanly and rejects contradictions', () => {
  const base = parsePickerRequest({ modeIntent: 'thinking' });
  const merged = mergeResolvedLegacyAliases(base, { effort: 1, surface: 'chat' });
  assert.equal(merged.effort, 1);
  assert.equal(merged.surface, 'chat');

  const conflicting = parsePickerRequest({ modeIntent: 'extended-pro', surface: 'chat' });
  assert.throws(
    () => mergeResolvedLegacyAliases(conflicting, { effort: 5, surface: 'work' }),
    /picker_intent_conflict/
  );
});

test('normalizeOptionLabel strips transient sunset badges and ProviderOptionsSnapshot validates conditionally', () => {
  assert.equal(normalizeOptionLabel('GPT-5.2 Pro leaving on Dec 23'), 'GPT-5.2 Pro');
  assert.equal(normalizeOptionLabel('  GPT-6.3   Astra  '), 'GPT-6.3 Astra');

  const snapshot = createProviderOptionsSnapshot({
    vendorId: 'chatgpt',
    tabId: 'tab-1',
    url: 'https://chatgpt.com/',
    current: { model: 'Default', effort: 'High', sliderIndex: 5, surface: 'work', fast: false },
    models: [
      { optionId: 'gpt-6.3-astra', label: 'GPT-6.3 Astra', group: 'primary', selected: false, disabled: false, impliedSurface: 'work', supportsFast: true, compatibleEfforts: [{ label: 'High', sliderIndex: 5 }] },
      { optionId: 'gpt-5.2-pro', label: 'GPT-5.2 Pro leaving on Dec 23', group: 'older', selected: false, disabled: false, impliedSurface: 'unknown', supportsFast: false, compatibleEfforts: 'unknown' }
    ],
    efforts: [
      { optionId: 'step-0', label: 'Instant', sliderIndex: 0, modelLabel: '6.2 Sol', impliedSurface: 'chat', supportsFast: false, selected: false, disabled: false }
    ],
    surfaces: [
      { id: 'chat', label: 'Chat', active: false, supported: true },
      { id: 'work', label: 'Work', active: true, supported: true }
    ],
    tools: [{ id: 'research', label: 'Deep research', supported: true, active: false }]
  });
  assert.equal(snapshot.models[1].label, 'GPT-5.2 Pro');
  assert.equal(snapshot.current.fast, false);

  assert.throws(() => createProviderOptionsSnapshot({
    vendorId: 'chatgpt',
    url: 'https://files.oaiusercontent.com/bad?sig=secret123'
  }), /privacy_projection_forbidden/);
});

test('per-axis PickerVerification reports honest provenance and degradedFrom drifts', () => {
  const verification = createPickerVerification({
    model: createAxisVerification({ requested: 'GPT-6.3 Astra', confirmedBeforeSend: 'GPT-6.3 Astra', afterAnswer: 'gpt-6.3-astra-wm', status: 'observed', source: 'response_metadata' }),
    effort: createAxisVerification({ requested: 'high', confirmedBeforeSend: 'High', afterAnswer: 'standard', status: 'mismatch', source: 'composer_label' }),
    surface: createAxisVerification({ requested: 'work', confirmedBeforeSend: 'work', afterAnswer: 'work', status: 'observed', source: 'response_metadata' }),
    fast: createAxisVerification({ requested: false, confirmedBeforeSend: false, afterAnswer: false, status: 'composer_confirmed', source: 'composer_checkbox' })
  });
  assert.equal(verification.fast.status, 'composer_confirmed');
  const degraded = degradedFromPickerVerification(verification);
  assert.deepEqual(Object.keys(degraded), ['effort']);
  assert.equal(degraded.effort.afterAnswer, 'standard');
});

test('pickerError strips sensitive and unlisted fields while keeping safe picker diagnostics without throwing', () => {
  const err = pickerError('model_intent_unsupported', {
    axis: 'model',
    requested: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    candidates: [{ label: 'GPT-6.3 Astra', signedUrl: 'https://files.oaiusercontent.com/c?sig=secret' }],
    supported: ['chat', 'work'],
    availableOptions: {
      models: [{ label: 'GPT-6.3 Astra', compatibleEfforts: [{ label: 'High', sliderIndex: 5 }] }]
    },
    signedUrl: 'https://files.oaiusercontent.com/file?sig=secret123',
    cookie: '__Secure-1PSID=secret1234567890',
    authorization: 'Bearer secret_token_1234567890',
    rawHtml: '<button>secret</button>',
    body: 'raw body',
    unlistedKey: 'drop-me'
  });

  assert.equal(err.code, 'model_intent_unsupported');
  assert.equal(detectForbiddenSecret(JSON.stringify(err.data)).forbidden, false);
  assert.equal(err.data.axis, 'model');
  assert.equal(err.data.requested, '[redacted-secret]');
  assert.deepEqual(err.data.supported, ['chat', 'work']);
  assert.equal(err.data.candidates[0].label, 'GPT-6.3 Astra');
  assert.equal(err.data.candidates[0].signedUrl, undefined);
  assert.equal(err.data.availableOptions.models[0].compatibleEfforts[0].sliderIndex, 5);
  assert.equal(err.data.signedUrl, undefined);
  assert.equal(err.data.cookie, undefined);
  assert.equal(err.data.authorization, undefined);
  assert.equal(err.data.rawHtml, undefined);
  assert.equal(err.data.body, undefined);
  assert.equal(err.data.unlistedKey, undefined);
});

test('modeOptionLooksSelected recognizes standard ARIA and data-state selection markers', () => {
  assert.equal(modeOptionLooksSelected({ ariaChecked: 'true' }), true);
  assert.equal(modeOptionLooksSelected({ ariaSelected: 'TRUE' }), true);
  assert.equal(modeOptionLooksSelected({ ariaPressed: 'true' }), true);
  assert.equal(modeOptionLooksSelected({ ariaCurrent: 'page' }), true);
  assert.equal(modeOptionLooksSelected({ dataState: 'checked' }), true);
  assert.equal(modeOptionLooksSelected({ dataState: 'active' }), true);
  assert.equal(modeOptionLooksSelected({ dataState: 'on' }), true);
  assert.equal(modeOptionLooksSelected({ ariaChecked: 'false', ariaCurrent: 'false', dataState: 'off' }), false);
  assert.equal(modeOptionLooksSelected({}), false);
});
