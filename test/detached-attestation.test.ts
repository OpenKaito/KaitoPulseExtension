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

function mockOutcomeStore(store: Record<string, unknown>): Set<(changes: unknown, area: string) => void> {
  const listeners = new Set<(changes: unknown, area: string) => void>();
  (globalThis as { chrome?: unknown }).chrome = {
    storage: {
      local: {
        get: async (keys: string[] | string) =>
          Object.fromEntries(
            (Array.isArray(keys) ? keys : [keys]).filter((k) => k in store).map((k) => [k, store[k]]),
          ),
        remove: async () => undefined,
      },
      onChanged: {
        addListener: (fn: (changes: unknown, area: string) => void) => listeners.add(fn),
        removeListener: (fn: (changes: unknown, area: string) => void) => listeners.delete(fn),
      },
    },
  };
  return listeners;
}

test('a busy reply waits for the start this run already has in flight', async () => {
  const store: Record<string, unknown> = {
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true },
      r0: { requestid: 'r0', kaitoRequestId: 'k-other', params: { result: true, data: { other: 1 } } },
    },
  };
  const listeners = mockOutcomeStore(store);
  const { waitForRunInFlight } = await import('../src/background/detached-attestation.ts');
  const waiting = waitForRunInFlight(2_000, { expectedKaitoRequestId: 'k-run' });
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { mine: 1 } } },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 100);
  assert.deepEqual(await waiting, { mine: 1 });
});

test('a busy reply with nothing in flight for this run does not wait', async () => {
  mockOutcomeStore({
    kaitoAttestationOutcomes: {
      r0: { requestid: 'r0', kaitoRequestId: 'k-other', params: { result: true, data: {} } },
    },
  });
  const { waitForRunInFlight } = await import('../src/background/detached-attestation.ts');
  assert.equal(await waitForRunInFlight(2_000, { expectedKaitoRequestId: 'k-run' }), undefined);
  assert.equal(await waitForRunInFlight(2_000, {}), undefined);
});
