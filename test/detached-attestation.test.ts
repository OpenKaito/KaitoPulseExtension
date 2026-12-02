import assert from 'node:assert/strict';
import test from 'node:test';
import {
  attestationFromDetachedOutcome,
  formatPrimusErrorData,
  isDetachedAttestationError,
} from '../src/background/detached-attestation.ts';

test('a successful detached outcome yields the same attestation the page bridge returns', () => {
  const data = { recipient: '0x1', signatures: ['s'] };
  assert.deepEqual(
    attestationFromDetachedOutcome({ name: 'startAttestationRes', params: { result: true, data } }),
    data,
  );
});

test('a successful outcome without data is rejected', () => {
  assert.throws(
    () => attestationFromDetachedOutcome({ name: 'startAttestationRes', params: { result: true } }),
    /attestation_missing_result/,
  );
});

test('a failed outcome keeps the Primus error code for classification', () => {
  assert.throws(
    () =>
      attestationFromDetachedOutcome({
        name: 'startAttestationRes',
        params: { result: false, errorData: { code: '00103', desc: 'no signature' } },
      }),
    /^Error: 00103: no signature: /,
  );
  assert.equal(formatPrimusErrorData('primus_start_failed', undefined), 'primus_start_failed');
});

test('a detached failure is marked so the attempt loop never retries it into a new tab', () => {
  try {
    attestationFromDetachedOutcome({ name: 'startAttestationRes', params: { result: false } });
    assert.fail('expected a throw');
  } catch (error) {
    assert.equal(isDetachedAttestationError(error), true);
  }
  assert.equal(isDetachedAttestationError(new Error('Frame with ID 0 was removed.')), false);
});

test('the outcome of another run is never taken as this run\'s attestation', async () => {
  const store: Record<string, unknown> = {
    kaitoAttestationOutcomes: {
      'r-old': {
        requestid: 'r-old',
        kaitoRequestId: 'k-old',
        name: 'startAttestationRes',
        params: { result: true, data: { stale: true } },
      },
    },
  };
  (globalThis as { chrome?: unknown }).chrome = {
    storage: {
      local: {
        get: async (keys: string[]) =>
          Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
        remove: async () => undefined,
      },
      onChanged: { addListener: () => undefined, removeListener: () => undefined },
    },
  };
  const { waitForDetachedAttestation } = await import('../src/background/detached-attestation.ts');
  await assert.rejects(
    waitForDetachedAttestation(1_000, { expectedKaitoRequestId: 'k-new' }),
    /verification_interrupted: verifier tab was closed/,
  );
});

test('an outcome with this run\'s Primus id but another run\'s request id is rejected', async () => {
  const store: Record<string, unknown> = {
    kaitoDetachedAttestation: { requestid: 'r1', kaitoRequestId: 'k-new' },
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-old',
        name: 'startAttestationRes',
        params: { result: true, data: { stale: true } },
      },
    },
  };
  (globalThis as { chrome?: unknown }).chrome = {
    storage: {
      local: {
        get: async (keys: string[]) =>
          Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
        remove: async () => undefined,
      },
      onChanged: { addListener: () => undefined, removeListener: () => undefined },
    },
  };
  const { waitForDetachedAttestation } = await import('../src/background/detached-attestation.ts');
  await assert.rejects(
    waitForDetachedAttestation(800, { expectedKaitoRequestId: 'k-new' }),
    /primus_attestation_timeout/,
  );
});

test('the run\'s own outcome is found among other runs\' outcomes, and transient ones are skipped', async () => {
  const { findRunOutcome } = await import('../src/background/detached-attestation.ts');
  const outcomes = {
    a: { requestid: 'a', kaitoRequestId: 'k-old', params: { result: true } },
    b: { requestid: 'b', kaitoRequestId: 'k-new', params: { result: true } },
    c: { requestid: 'c', kaitoRequestId: 'k-pending', pending: true },
  };
  assert.equal(findRunOutcome(outcomes, 'k-pending'), undefined);
  assert.equal(findRunOutcome(outcomes, 'k-new')?.requestid, 'b');
  assert.equal(findRunOutcome(outcomes, 'k-new', 'a'), undefined);
});

test('a Primus user-cancel outcome reports as a closed tab, not an unknown error', () => {
  assert.throws(
    () =>
      attestationFromDetachedOutcome({
        name: 'startAttestationRes',
        params: { result: false, errorData: { code: '00004', desc: 'The user cancel the attestation' } },
      }),
    /^Error: verification_interrupted: verifier tab was closed$/,
  );
});

test('a failure is held briefly so a success that replaces it for the same request wins', async () => {
  const store: Record<string, unknown> = {
    kaitoDetachedAttestation: { requestid: 'r1', kaitoRequestId: 'k1' },
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k1',
        name: 'startAttestationRes',
        params: { result: false, errorData: { code: '00004' } },
      },
    },
  };
  const listeners: Array<(c: unknown, a: string) => void> = [];
  (globalThis as { chrome?: unknown }).chrome = {
    storage: {
      local: {
        get: async (keys: string[]) =>
          Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
        remove: async () => undefined,
      },
      onChanged: {
        addListener: (fn: (c: unknown, a: string) => void) => listeners.push(fn),
        removeListener: () => undefined,
      },
    },
  };
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k1',
        name: 'startAttestationRes',
        params: { result: true, data: { ok: true } },
      },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 300);
  const { waitForDetachedAttestation } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForDetachedAttestation(5_000, { expectedKaitoRequestId: 'k1' }), {
    ok: true,
  });
});
