import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CHATGPT_CONTROLLER_MODULES } from '../chatgpt-controller-modules.mjs';
import { DOT_HTTP_ERROR_STATUS } from '../chatgpt-recipient.mjs';
import { PROVIDER_ERRORS } from '../provider-errors.mjs';
import { createRunOutcomes } from '../http/run-outcomes.mjs';
import {
  RUN_FAILURE_CODES,
  RUN_STEPS,
  UNREGISTERED_RUN_FAILURE,
  countRunFailures,
  freshRunAttempt,
  noteRunSubmission,
  parseRunFailure,
  recordSendAcknowledged,
  recordSendGesture,
  restartRunFailure,
  runFailureFor,
  runFailureLabel,
  runFailureLine,
  runFailureText,
  savedRunSubmission,
  stampRunFailure,
  stepForRunPhase,
  strongerSubmission
} from '../run-failure.mjs';

const repoDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (file) => fs.readFile(path.join(repoDir, file), 'utf8');
const SUBMISSIONS = ['not-submitted', 'unknown', 'submitted'];

async function listModulesIn(relDir, initial = []) {
  const files = [...initial];
  const walk = async (dir) => {
    const entries = await fs.readdir(path.join(repoDir, dir), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const relPath = path.posix.join(dir, entry.name);
      if (entry.isDirectory()) await walk(relPath);
      else if (entry.isFile() && entry.name.endsWith('.mjs')) files.push(relPath);
    }
  };
  await walk(relDir);
  return files.sort();
}

const listHttpModules = () => listModulesIn('http', ['http-api.mjs']);
const listProviderModules = () => listModulesIn('providers', ['provider-core.mjs']);
const PROVIDER_ERROR_BUILDERS = ['new Error', 'namedError', 'geminiError', 'kimiError', 'pickerError'];

// The codes a file can throw as an error's message: every quoted literal in
// the first argument of a call that builds the error (`new Error(...)`, and
// the file's own helpers), so `res?.error || 'send_failed'` yields
// send_failed, and every `error: '<code>'` a page script returns for the
// caller to throw. A template literal names no fixed code and is skipped.
function literalThrownCodes(source, builders) {
  const codes = new Set();
  const call = new RegExp(`(?:${builders.join('|')})\\(([^,)]*)`, 'g');
  for (const match of source.matchAll(call)) {
    for (const literal of match[1].matchAll(/'([^'\\]+)'/g)) codes.add(literal[1]);
  }
  for (const returned of source.matchAll(/\berror:\s*'([a-z_]+)'/g)) codes.add(returned[1]);
  return codes;
}

// Additional files holding codes that can end a created run (provider and
// HTTP modules are scanned via listProviderModules and listHttpModules);
// chatgpt-dot-ui.mjs's `fail(code)` names a code directly.
const CODE_SOURCES = [
  { file: 'chatgpt-dot-ui.mjs', builders: ['new Error', 'fail'] },
  { file: 'tab-manager.mjs', builders: ['new Error'] }
];

// Codes those sources hold that never end a created run, so they need no
// step or label.
const NOT_RUN_FAILURES = Object.freeze({
  invalid_recipient: 'a request field, refused before a run exists',
  invalid_dot_batch: 'a Dot read result; reads make no run',
  invalid_dot_run: 'the run store\'s own check on a record; a run that hits it cannot be written at all',
  run_status_unconfirmed: 'names a run whose final write failed; it is never a failure code',
  missing_key: 'ensureTab without a key, refused before a run exists',
  owned_conversation_required: 'a location parser check; refused before a run exists',
  invalid_provider_conversation_id: 'a location parser check; refused before a run exists',
  provider_profile_invalid: 'module-load profile schema validation; never ends a created run'
});

test('run-failure: every code that can end a created run is registered', async () => {
  const missing = [];
  const counts = {};
  const controllerCodes = new Set();
  for (const file of CHATGPT_CONTROLLER_MODULES) {
    const codes = literalThrownCodes(await read(file), PROVIDER_ERROR_BUILDERS);
    for (const code of codes) {
      controllerCodes.add(code);
      if (!Object.hasOwn(RUN_FAILURE_CODES, code) && !Object.hasOwn(NOT_RUN_FAILURES, code)) missing.push(`${file}: ${code}`);
    }
  }
  counts['chatgpt-controller.mjs'] = controllerCodes.size;
  assert.ok(controllerCodes.has('query_aborted'), 'the controller scan must include cancellation');
  assert.ok(controllerCodes.has('picker_confirmation_failed'), 'the controller scan must include picker refusals');
  const providerCodes = new Set();
  for (const file of await listProviderModules()) {
    const codes = literalThrownCodes(await read(file), PROVIDER_ERROR_BUILDERS);
    for (const code of codes) {
      providerCodes.add(code);
      if (!Object.hasOwn(RUN_FAILURE_CODES, code) && !Object.hasOwn(NOT_RUN_FAILURES, code)) missing.push(`${file}: ${code}`);
    }
  }
  counts['provider-core+providers'] = providerCodes.size;
  for (const { file, builders } of CODE_SOURCES) {
    const codes = literalThrownCodes(await read(file), builders);
    counts[file] = codes.size;
    for (const code of codes) if (!Object.hasOwn(RUN_FAILURE_CODES, code) && !Object.hasOwn(NOT_RUN_FAILURES, code)) missing.push(`${file}: ${code}`);
  }
  for (const code of Object.keys(DOT_HTTP_ERROR_STATUS)) {
    if (!Object.hasOwn(RUN_FAILURE_CODES, code) && !Object.hasOwn(NOT_RUN_FAILURES, code)) missing.push(`DOT_HTTP_ERROR_STATUS: ${code}`);
  }
  // The extraction must be reading the producers, not matching nothing.
  assert.ok(counts['chatgpt-controller.mjs'] >= 40 && counts['provider-core+providers'] >= 30, JSON.stringify(counts));
  assert.deepEqual(missing, []);
  for (const code of Object.keys(NOT_RUN_FAILURES)) assert.equal(Object.hasOwn(RUN_FAILURE_CODES, code), false, code);
});

test('run-failure: every provider error code is registered', () => {
  assert.deepEqual(Object.keys(PROVIDER_ERRORS).filter((code) => !Object.hasOwn(RUN_FAILURE_CODES, code)), []);
});

test('run-failure: every registered code maps to exactly one step and has a label', async () => {
  for (const [code, entry] of Object.entries(RUN_FAILURE_CODES)) {
    assert.ok(RUN_STEPS.includes(entry.step), `${code} has step ${entry.step}`);
    assert.equal(typeof entry.label, 'string', code);
    assert.ok(entry.label.trim(), code);
  }
  // A code written twice in the object literal would keep only the later
  // step, silently.
  const source = await read('run-failure.mjs');
  const start = source.indexOf('export const RUN_FAILURE_CODES = Object.freeze({');
  const block = source.slice(start, source.indexOf('\n});', start));
  const keys = [...block.matchAll(/^\s+'?([a-z_-]+)'?: code\(/gm)].map((match) => match[1]);
  assert.equal(keys.length, Object.keys(RUN_FAILURE_CODES).length);
  assert.equal(new Set(keys).size, keys.length);
});

test('run-failure: every phase the producers and http-api.mjs write is in a step', async () => {
  const unmapped = [];
  const httpModules = await listHttpModules();
  const providerModules = await listProviderModules();
  for (const file of [...CHATGPT_CONTROLLER_MODULES, ...providerModules, ...httpModules]) {
    // `phase: 'x'`, and the literals of a conditional phase.
    for (const statement of (await read(file)).matchAll(/phase: ([^,}\n]+)/g)) {
      for (const literal of statement[1].matchAll(/'([a-z_]+)'/g)) {
        if (!stepForRunPhase(literal[1])) unmapped.push(`${file}: ${literal[1]}`);
      }
    }
  }
  assert.deepEqual(unmapped, []);
  assert.equal(stepForRunPhase('not_a_phase'), null);
  assert.equal(stepForRunPhase(null), null);
});

test('run-failure: a stamped step wins over the code\'s step; an unknown, unstamped code has none', () => {
  assert.equal(runFailureFor({ code: 'mode_intent_activation_failed', step: 'finalize' }).step, 'finalize');
  assert.equal(runFailureFor({ code: 'mode_intent_activation_failed' }).step, 'mode');
  assert.equal(runFailureFor({ code: 'tab_busy', step: 'not_a_step' }).step, 'admission');
  assert.equal(runFailureFor({ code: 'tab_busy' }).submission, 'not-submitted');
  assert.deepEqual(runFailureFor({ code: 'brand_new_page_code', step: 'send', submission: 'unknown' }), {
    step: 'send',
    code: UNREGISTERED_RUN_FAILURE,
    submission: 'unknown',
    detail: 'brand_new_page_code'
  });
  assert.equal(runFailureFor({ code: 'brand_new_page_code' }).step, null);
  assert.equal(runFailureLabel(runFailureFor({ code: 'brand_new_page_code' })), 'Run failed');
});

test('run-failure: a record loaded with an unknown step or code reads as unregistered_failure without throwing', () => {
  assert.deepEqual(parseRunFailure({ step: 'teleport', code: 'tab_busy', submission: 'not-submitted' }), {
    step: null,
    code: UNREGISTERED_RUN_FAILURE,
    submission: 'not-submitted',
    detail: 'tab_busy step=teleport'
  });
  assert.deepEqual(parseRunFailure({ step: 'wait', code: 'gone_code', submission: 'sideways' }), {
    step: 'wait',
    code: UNREGISTERED_RUN_FAILURE,
    submission: 'unknown',
    detail: 'gone_code'
  });
  assert.deepEqual(parseRunFailure({ step: 'send', code: UNREGISTERED_RUN_FAILURE, submission: 'unknown', detail: 'kept_code' }), {
    step: 'send',
    code: UNREGISTERED_RUN_FAILURE,
    submission: 'unknown',
    detail: 'kept_code'
  });
  assert.deepEqual(parseRunFailure({ step: 'send', code: 'send_not_triggered', submission: 'unknown' }), {
    step: 'send',
    code: 'send_not_triggered',
    submission: 'unknown'
  });
  for (const absent of [undefined, null, 'send_not_triggered', [], 0]) assert.equal(parseRunFailure(absent), null);
});

// "No prompt was sent.", "Nothing was sent.": what a detail may say only when
// the attempt submitted nothing.
const NOTHING_SENT_CLAIM = /\b(?:no prompt|nothing)\b[^.'"`\n]{0,30}\bsent\b/i;

test('run-failure: a label that says nothing was sent goes only with not-submitted', () => {
  for (const [code, entry] of Object.entries(RUN_FAILURE_CODES)) {
    assert.equal(!!entry.nothingSent, /\bprompt not sent\b/i.test(entry.label), `${code}: a label that claims nothing was sent carries the flag`);
    for (const submission of SUBMISSIONS) {
      const label = runFailureLabel(runFailureFor({ code, submission }));
      if (submission !== 'not-submitted') assert.doesNotMatch(label, /\bprompt not sent\b/i, `${code} ${submission}`);
    }
  }
  assert.equal(runFailureLabel(runFailureFor({ code: 'send_not_triggered', submission: 'not-submitted' })), 'Prompt not sent');
  assert.equal(runFailureLabel(runFailureFor({ code: 'send_not_triggered', submission: 'unknown' })), 'Send not confirmed');
  assert.equal(runFailureLabel(runFailureFor({ code: 'send_not_triggered', submission: 'submitted' })), 'Failed after send');
});

test('run-failure: no outcome detail can claim nothing was sent unless the attempt submitted nothing', async () => {
  // Every detail sentence the outcome builders write that makes the claim,
  // found in their source, comment lines left out.
  const claims = [];
  const httpModules = await listHttpModules();
  for (const file of [...httpModules, 'provider-errors.mjs']) {
    for (const line of (await read(file)).split('\n')) {
      if (line.trim().startsWith('//')) continue;
      const found = line.match(new RegExp(NOTHING_SENT_CLAIM.source + '[^.\'"`]*\\.', 'gi')) || [];
      claims.push(...found.map((text) => `${file}: ${text}`));
    }
  }
  assert.ok(claims.length >= 10, `found ${claims.length} claims; the scan is not reading the builders`);
  const failure = { code: 'tab_busy', step: 'admission' };
  for (const claim of claims) {
    const sentence = claim.slice(claim.indexOf(': ') + 2);
    const detail = `The page did something. ${sentence[0].toUpperCase()}${sentence.slice(1)} Then more.`;
    assert.equal(runFailureText({ ...failure, submission: 'not-submitted' }, { detail }).detail, detail);
    for (const submission of ['unknown', 'submitted']) {
      assert.doesNotMatch(runFailureText({ ...failure, submission }, { detail }).detail, NOTHING_SENT_CLAIM, `${claim} (${submission})`);
    }
  }
  // The provider error details themselves, as they render.
  for (const [code, entry] of Object.entries(PROVIDER_ERRORS)) {
    for (const data of [{}, { stage: 'before_send' }, { reason: 'tools_menu_not_opened', pageVisibility: 'hidden' }]) {
      const detail = entry.detail(data);
      assert.doesNotMatch(runFailureText({ code, step: 'send', submission: 'unknown' }, { detail }).detail, NOTHING_SENT_CLAIM, code);
    }
  }
});

test('run-failure: submission evidence only moves up', () => {
  assert.equal(strongerSubmission(), 'not-submitted');
  assert.equal(strongerSubmission('submitted', 'unknown', 'not-submitted'), 'submitted');
  assert.equal(strongerSubmission('unknown', undefined, 'bogus'), 'unknown');
  const attempt = freshRunAttempt();
  assert.deepEqual(attempt, { step: 'navigate', submission: 'not-submitted' });
  noteRunSubmission(attempt, 'submitted');
  noteRunSubmission(attempt, 'unknown');
  assert.equal(attempt.submission, 'submitted');
  const error = new Error('query_aborted');
  stampRunFailure(error, { step: 'send', submission: 'submitted' });
  stampRunFailure(error, { step: 'wait', submission: 'unknown' });
  assert.equal(error.failureStep, 'send');
  assert.equal(error.failureSubmission, 'submitted');
});

test('run-failure: a restart takes the step from the run\'s last phase and records unknown for a record with no saved evidence', () => {
  for (const [phase, step] of [['resuming_conversation', 'navigate'], ['mode_intent_confirmed', 'mode'], ['typing_prompt', 'send'], ['reconciling_response', 'wait']]) {
    assert.deepEqual(restartRunFailure({ phase }), { step, code: 'interrupted_by_restart', submission: 'unknown' }, phase);
  }
  // A Dot run's checkpoint is saved before its send, so it is evidence.
  assert.equal(restartRunFailure({ phase: 'resolving_tab', dotSubmission: { state: 'not-submitted' } }).submission, 'not-submitted');
  assert.equal(restartRunFailure({ phase: 'resolving_tab', dotSubmission: { state: 'submitted' } }).submission, 'submitted');
  assert.deepEqual(restartRunFailure({ phase: 'phase_from_another_build' }), {
    step: null,
    code: UNREGISTERED_RUN_FAILURE,
    submission: 'unknown',
    detail: 'interrupted_by_restart phase=phase_from_another_build'
  });
});

test('run-failure: the status line names the step, code and submission, or says the reason was not recorded', () => {
  assert.equal(runFailureLine({ step: 'send', code: 'send_not_triggered', submission: 'unknown' }), 'failure=send/send_not_triggered submission=unknown');
  assert.equal(runFailureLine({ step: null, code: UNREGISTERED_RUN_FAILURE, submission: 'unknown' }), 'failure=unregistered_failure submission=unknown');
  assert.equal(runFailureLine(null), 'failure: not recorded (older run; its label may say no prompt was sent when one was)');
});

test('run-failure: counts keep unregistered failures apart from explained ones', () => {
  assert.deepEqual(countRunFailures([
    { status: 'error', failure: { step: 'send', code: 'send_not_triggered', submission: 'unknown' } },
    { status: 'stopped', failure: { step: 'admission', code: 'query_aborted', submission: 'not-submitted' } },
    { status: 'error', failure: { step: 'send', code: UNREGISTERED_RUN_FAILURE, submission: 'unknown', detail: 'x' } },
    { status: 'interrupted', failure: { step: 'teleport', code: 'tab_busy', submission: 'unknown' } },
    { status: 'error' },
    { status: 'success' },
    { status: 'running' }
  ]), { explained: 2, unregistered: 2, notRecorded: 1 });
});

// An attempt whose caller keeps a run record, and the states it was asked to
// save, in order.
function recordedAttempt({ refuse = () => false } = {}) {
  const writes = [];
  const attempt = freshRunAttempt('send', async (state) => {
    if (refuse(state)) throw new Error(`disk refused ${state}`);
    writes.push(state);
  });
  return { attempt, writes };
}

test('run-failure: an attempt saves unknown once, before its first gesture, and submitted on acknowledgement', async () => {
  const { attempt, writes } = recordedAttempt();
  await recordSendGesture(attempt);
  assert.deepEqual([writes, attempt.submission], [['unknown'], 'unknown']);
  // A later gesture of the same attempt writes nothing more.
  await recordSendGesture(attempt);
  assert.deepEqual(writes, ['unknown']);
  recordSendAcknowledged(attempt);
  recordSendAcknowledged(attempt);
  assert.deepEqual([writes, attempt.submission, attempt.recordedSubmission], [['unknown', 'submitted'], 'submitted', 'submitted']);
  // A gesture after the acknowledgement neither writes nor lowers the evidence.
  await recordSendGesture(attempt);
  assert.deepEqual([writes, attempt.submission], [['unknown', 'submitted'], 'submitted']);
});

test('run-failure: the pre-gesture write fails, so the attempt fails with submission_not_recorded and stays not-submitted', async () => {
  const { attempt, writes } = recordedAttempt({ refuse: (state) => state === 'unknown' });
  const error = await recordSendGesture(attempt).then(() => null, (caught) => caught);
  assert.equal(error?.message, 'submission_not_recorded');
  assert.equal(error.failureStep, 'send');
  assert.equal(error.cause.message, 'disk refused unknown');
  assert.deepEqual(error.data, { reason: 'disk refused unknown' });
  assert.deepEqual([writes, attempt.submission, attempt.recordedSubmission], [[], 'not-submitted', 'not-submitted']);
  assert.deepEqual(runFailureFor({ code: error.message, step: error.failureStep, submission: attempt.submission }), {
    step: 'send', code: 'submission_not_recorded', submission: 'not-submitted'
  });
});

test('run-failure: a failed write of submitted does not fail an acknowledged attempt', async () => {
  const { attempt, writes } = recordedAttempt({ refuse: (state) => state === 'submitted' });
  await recordSendGesture(attempt);
  // Not awaited; its refusal is caught, so it surfaces nowhere.
  recordSendAcknowledged(attempt);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([writes, attempt.submission], [['unknown'], 'submitted']);
});

test('run-failure: an attempt with no run record keeps its evidence in memory only', async () => {
  const attempt = freshRunAttempt();
  await recordSendGesture(attempt);
  assert.equal(attempt.submission, 'unknown');
  recordSendAcknowledged(attempt);
  assert.equal(attempt.submission, 'submitted');
  await recordSendGesture(null);
  recordSendAcknowledged(null);
});

test('run-failure: a restart takes the submission the record saved, and unknown from a record without it', () => {
  for (const submission of SUBMISSIONS) {
    assert.deepEqual(restartRunFailure({ phase: 'typing_prompt', submission }), { step: 'send', code: 'interrupted_by_restart', submission }, submission);
  }
  // A record written before the field existed, or holding a value this build
  // does not know, makes no claim.
  for (const submission of [undefined, null, 'sideways']) {
    assert.equal(restartRunFailure({ phase: 'typing_prompt', submission }).submission, 'unknown', String(submission));
  }
  // A Dot run's checkpoint is its evidence.
  assert.equal(restartRunFailure({ phase: 'sending', dotSubmission: { state: 'submitted' }, submission: null }).submission, 'submitted');
  assert.equal(savedRunSubmission({ dotSubmission: { state: 'unknown' } }), 'unknown');
  assert.equal(savedRunSubmission({ submission: 'not-submitted' }), 'not-submitted');
  for (const record of [null, {}, { submission: 'sideways' }]) assert.equal(savedRunSubmission(record), null);
});

async function listProductionModules() {
  const rootEntries = await fs.readdir(repoDir, { withFileTypes: true });
  const rootFiles = rootEntries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.mjs'))
    .map((entry) => entry.name);
  const nested = await Promise.all([
    listModulesIn('http'),
    listModulesIn('providers'),
    listModulesIn('orchestrator'),
    listModulesIn('bin')
  ]);
  return [...new Set([...rootFiles, ...nested.flat()])].sort();
}

function extractCommentLines(source) {
  const comments = [];
  let inBlockComment = false;
  for (const [index, line] of source.split('\n').entries()) {
    const lineNo = index + 1;
    if (inBlockComment) {
      comments.push({ lineNo, text: line });
      if (line.includes('*/')) inBlockComment = false;
      continue;
    }
    if (/^\s*\/\*/.test(line)) {
      comments.push({ lineNo, text: line });
      if (!line.includes('*/')) inBlockComment = true;
      continue;
    }
    if (/^\s*\/\//.test(line)) {
      comments.push({ lineNo, text: line });
      continue;
    }
    const inlineMatch = /(?:^|[\s;})])(\/\/.*)$/.exec(line);
    if (inlineMatch) comments.push({ lineNo, text: inlineMatch[1] });
  }
  return comments;
}

test('source-hygiene: production modules contain no retired single-shot engine or meta.oneShot references', async () => {
  const files = await listProductionModules();
  assert.ok(files.length >= 40, `expected at least 40 production modules, found ${files.length}`);
  const retiredPatterns = [
    /\boneshot-engine\b/,
    /\bmeta\??\.oneShot\b/,
    /\bengine\s*:\s*['"]oneshot['"]/
  ];
  const hits = [];
  for (const file of files) {
    const source = await read(file);
    for (const [index, line] of source.split('\n').entries()) {
      for (const pattern of retiredPatterns) {
        if (pattern.test(line)) hits.push(`${file}:${index + 1}: ${line.trim()}`);
      }
    }
  }
  assert.deepEqual(hits, []);
});

test('source-hygiene: production module comments contain no internal plan or requirement matrix shorthand', async () => {
  const files = await listProductionModules();
  assert.ok(files.length >= 40, `expected at least 40 production modules, found ${files.length}`);
  const shorthandPatterns = [
    /\([OR][1-9](?:\/[OR][1-9])*\)/,
    /\bC[1-9]\s+(?:State|guards)\b/i,
    /\bStates?\s+[1-9](?:\s*(?:,|&)\s*[1-9])*\s*:/,
    /\bU[1-9]\s+(?:sidebar|periodic)\b/i
  ];
  let commentLineCount = 0;
  const hits = [];
  for (const file of files) {
    const comments = extractCommentLines(await read(file));
    commentLineCount += comments.length;
    for (const { lineNo, text } of comments) {
      for (const pattern of shorthandPatterns) {
        if (pattern.test(text)) hits.push(`${file}:${lineNo}: ${text.trim()}`);
      }
    }
  }
  assert.ok(commentLineCount >= 200, `expected comment scan to read production comments, read ${commentLineCount}`);
  assert.deepEqual(hits, []);
});

test('picker errors advise showing the tab only when it was hidden', () => {
  const { outcomeFromError } = createRunOutcomes({ runRecordForId: () => null });
  const detail = (pageVisibility) => outcomeFromError(Object.assign(new Error('picker_confirmation_failed'), {
    data: { vendorId: 'gemini', pageVisibility, reason: 'mode_menu_not_opened' }
  }), { kind: 'query', failureSubmission: 'not-submitted' }).detail;
  assert.match(detail('hidden'), /show the tab/i);
  assert.doesNotMatch(detail('visible'), /hidden|show the tab/i);
});

test('a download timeout does not claim a click when capture expired before input', () => {
  const explanation = PROVIDER_ERRORS.image_download_failed.detail({ reason: 'timeout', limitMs: 20_000 });
  assert.doesNotMatch(explanation, /click/i);
  assert.match(explanation, /20/);
});
