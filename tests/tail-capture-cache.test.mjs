import test from 'node:test';
import assert from 'node:assert/strict';

import { identityFromOwnedLocation } from '../conversation-identity.mjs';
import { locationFromConversationUrl } from '../provider-location.mjs';
import { createTailCaptureCache } from '../tail-capture-cache.mjs';

const sampleIdentity = () => identityFromOwnedLocation(
  'profile-main',
  locationFromConversationUrl('https://chatgpt.com/c/6941a0b1-dddd-4222-8333-444455556666')
);

const sampleTurns = [
  { turnId: 'provider:m10', ordinal: 10, identity: { kind: 'provider', providerMessageId: 'm10' }, role: 'user', rawRole: 'user', text: 'Latest question' },
  { turnId: 'provider:m11', ordinal: 11, identity: { kind: 'provider', providerMessageId: 'm11' }, role: 'assistant', rawRole: 'assistant', text: 'Latest answer' }
];

test('tail capture cache stores partial windows with null ordinal and windowOrdinal', () => {
  let now = 1_000_000;
  const cache = createTailCaptureCache({ ttlMs: 60_000, clock: () => now });
  const identity = sampleIdentity();

  const stored = cache.set({
    identity,
    sourceLifetimeId: 'life-1',
    startGeneration: 3,
    currentGeneration: 3,
    mutationState: 'idle',
    expectedDocumentUrl: 'https://chatgpt.com/c/6941a0b1-dddd-4222-8333-444455556666',
    actualDocumentUrl: 'https://chatgpt.com/c/6941a0b1-dddd-4222-8333-444455556666',
    turns: sampleTurns,
    hasEarlier: true,
    hasLater: false
  });
  assert.equal(stored.stored, true);
  assert.deepEqual(stored.entry.turns.map((t) => t.ordinal), [null, null]);
  assert.deepEqual(stored.entry.turns.map((t) => t.windowOrdinal), [0, 1]);

  const hit = cache.get(identity, { currentGeneration: 3, sourceLifetimeId: 'life-1', mutationState: 'idle' });
  assert.equal(hit.windowId, stored.entry.windowId);

  // Advancing generation invalidates older cached entry automatically.
  assert.equal(cache.get(identity, { currentGeneration: 4, sourceLifetimeId: 'life-1', mutationState: 'idle' }), null);
  assert.equal(cache.size(), 0);
});

test('ephemeral complete snapshots expire and cannot cross scopes or survive a forgotten source', () => {
  let now = 0;
  const cache = createTailCaptureCache({ ttlMs: 10, clock: () => now });
  const identity = sampleIdentity();
  const other = { ...identity, profileScopeId: 'other' };
  const snapshot = { identity, turns: sampleTurns };
  const entry = { identity, snapshot, sourceLifetimeId: 'life-1' };
  assert.equal(cache.set({ ...entry, identity: other }).stored, false);
  assert.equal(cache.set(entry).stored, true);
  assert.equal(cache.get(identity).snapshot, snapshot);
  assert.equal(cache.get(other), null);
  now += 10;
  assert.equal(cache.get(identity), null);
  assert.equal(cache.set(entry).stored, true);
  cache.invalidateLifetime('life-1');
  assert.equal(cache.get(identity), null);
  assert.equal(cache.set(entry).stored, false);
});

test('untracked snapshots evict the oldest complete capture by serialized bytes', () => {
  const identity = sampleIdentity();
  const other = { ...identity, profileScopeId: 'second' };
  const snapshot = { identity, turns: sampleTurns };
  const next = { identity: other, turns: sampleTurns };
  const limit = Buffer.byteLength(JSON.stringify(snapshot)) + Buffer.byteLength(JSON.stringify(next));
  const cache = createTailCaptureCache({ maxSnapshotBytes: limit - 1 });
  assert.equal(cache.set({ identity, snapshot }).stored, true);
  assert.equal(cache.set({ identity: other, snapshot: next }).stored, true);
  assert.equal(cache.get(identity), null);
  assert.equal(cache.get(other).snapshot, next);
  const large = { ...snapshot, turns: [{ ...sampleTurns[0], text: '你'.repeat(limit) }] };
  assert.equal(cache.set({ identity, snapshot: large }).reason, 'snapshot_too_large');
  assert.equal(cache.get(other).snapshot, next);
});

test('a timer drops expired captures while the reader is idle', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let now = 0;
  const cache = createTailCaptureCache({ ttlMs: 10, clock: () => now });
  const identity = sampleIdentity();
  cache.set({ identity, snapshot: { identity, turns: sampleTurns } });
  now += 10;
  t.mock.timers.tick(10);
  // A lookup at the original time cannot itself evict the entry.
  now = 0;
  assert.equal(cache.get(identity), null);
});

test('tail capture cache rejects stale generation, pending send, navigation drift, revoked lifetime, and secrets', () => {
  const cache = createTailCaptureCache();
  const identity = sampleIdentity();

  assert.deepEqual(cache.set({
    identity,
    sourceLifetimeId: 'life-1',
    startGeneration: 1,
    currentGeneration: 2,
    mutationState: 'idle',
    turns: sampleTurns
  }), { stored: false, reason: 'stale_generation' });

  assert.deepEqual(cache.set({
    identity,
    sourceLifetimeId: 'life-1',
    startGeneration: 2,
    currentGeneration: 2,
    mutationState: 'pending_send',
    turns: sampleTurns
  }), { stored: false, reason: 'mutation_pending' });

  assert.deepEqual(cache.set({
    identity,
    sourceLifetimeId: 'life-1',
    startGeneration: 2,
    currentGeneration: 2,
    mutationState: 'idle',
    expectedDocumentUrl: 'https://chatgpt.com/c/6941a0b1-dddd-4222-8333-444455556666',
    actualDocumentUrl: 'https://chatgpt.com/c/6941a0b1-eeee-4222-8333-444455556666',
    turns: sampleTurns
  }), { stored: false, reason: 'navigation_changed' });

  cache.invalidateLifetime('life-1');
  assert.deepEqual(cache.set({
    identity,
    sourceLifetimeId: 'life-1',
    startGeneration: 2,
    currentGeneration: 2,
    mutationState: 'idle',
    turns: sampleTurns
  }), { stored: false, reason: 'source_forgotten' });

  assert.throws(() => cache.set({
    identity,
    sourceLifetimeId: 'life-2',
    startGeneration: 2,
    currentGeneration: 2,
    mutationState: 'idle',
    turns: [{ ...sampleTurns[0], text: 'Leak https://files.oaiusercontent.com/file-1?sig=secret123' }]
  }), /privacy_projection_forbidden/);
});

test('tail capture cache expires entries by TTL and evicts on mutation start', () => {
  let now = 10_000;
  const cache = createTailCaptureCache({ ttlMs: 5_000, clock: () => now });
  const identity = sampleIdentity();

  cache.set({ identity, sourceLifetimeId: 'life-9', startGeneration: 0, currentGeneration: 0, turns: sampleTurns });
  assert.equal(cache.size(), 1);
  cache.evict(identity);
  assert.equal(cache.size(), 0);

  cache.set({ identity, sourceLifetimeId: 'life-9', startGeneration: 1, currentGeneration: 1, turns: sampleTurns });
  now += 5_001;
  assert.equal(cache.get(identity, { currentGeneration: 1 }), null);
  assert.equal(cache.size(), 0);
});
