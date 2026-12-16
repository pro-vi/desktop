import test from 'node:test';
import assert from 'node:assert/strict';

import { ChatGPTController } from '../chatgpt-controller.mjs';
import { createLiveRunView } from '../chatgpt-page.mjs';
import { freshRunAttempt, recordSendAcknowledged, recordSendGesture } from '../run-failure.mjs';

test('chatgpt-controller: ChatGPTPage reads controller fields live and invokes compatibility observer with controller as this', async () => {
  let receivedThis = null;
  let observed = null;
  let navigationResolved;
  const page = {
    navigate: () => new Promise((resolve) => { navigationResolved = resolve; })
  };
  const controller = new ChatGPTController({
    page,
    selectors: {},
    vendorId: 'chatgpt',
    uiContract: { kind: 'chatgpt', profile: { contractHash: 'h', capabilities: [] } },
    navigationTimeoutMs: 5_000,
    onCompatibilityObservation: async function observer(observation) {
      receivedThis = this;
      observed = observation;
      return { accepted: true };
    }
  });

  const outcome = await controller.recordCompatibilityObservation({ capabilityId: 'readiness', kind: 'capability' });
  assert.equal(outcome.accepted, true);
  assert.equal(receivedThis, controller);
  assert.equal(observed?.capabilityId, 'readiness');

  // Updating navigationTimeoutMs on the controller is seen live by ChatGPTPage.
  controller.navigationTimeoutMs = 20;
  await assert.rejects(
    controller.navigate('https://chatgpt.com/'),
    (error) => error?.message === 'timeout_waiting_for_navigation' && error?.data?.timeoutMs === 20
  );
  navigationResolved?.();
});

test('chatgpt-page: live run view reads and writes submission evidence on the underlying run object', async () => {
  const saved = [];
  let current = {
    requested: false,
    ...freshRunAttempt('mode', async (state) => { saved.push(state); })
  };
  const view = createLiveRunView(() => current, {
    progress: async () => {},
    throwIfStopRequested: () => {}
  });

  assert.equal(view.step, 'mode');
  assert.equal(view.submission, 'not-submitted');

  current.step = 'send';
  assert.equal(view.step, 'send');

  await recordSendGesture(view);
  assert.equal(current.submission, 'unknown');
  assert.equal(current.recordedSubmission, 'unknown');
  assert.equal(view.submission, 'unknown');
  assert.deepEqual(saved, ['unknown']);

  recordSendAcknowledged(view);
  assert.equal(current.submission, 'submitted');
  assert.equal(current.recordedSubmission, 'submitted');
  assert.equal(view.submission, 'submitted');
  assert.deepEqual(saved, ['unknown', 'submitted']);

  // When no run is active, reads return defaults and writes do not throw.
  current = null;
  assert.equal(view.step, null);
  assert.equal(view.submission, 'not-submitted');
  await recordSendGesture(view);
  assert.equal(view.submission, 'unknown');
});
