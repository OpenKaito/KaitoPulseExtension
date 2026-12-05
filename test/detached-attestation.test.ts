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
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true },
      r0: { requestid: 'r0', kaitoRequestId: 'k-other', params: { result: true, data: { other: 1 } } },
    },
  };
  const listeners = mockOutcomeStore(store);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  const waiting = waitForAttestingRun(2_000, { expectedKaitoRequestId: 'k-run' });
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
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.equal(await waitForAttestingRun(2_000, { expectedKaitoRequestId: 'k-run' }), undefined);
  assert.equal(await waitForAttestingRun(2_000, {}), undefined);
});

test('a waiter that times out retires only its own detached job, never the one that replaced it', async () => {
  for (const [marker, expected] of [
    [{ requestid: 'r2', done: false }, { requestid: 'r2', done: false }],
    [{ requestid: 'r1', done: false }, { requestid: 'r1', done: true }],
  ] as const) {
    const store: Record<string, unknown> = {
      kaitoDetachedAttestation: { ...marker },
      activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: { r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true } },
    };
    mockOutcomeStore(store);
    const local = (globalThis as { chrome: { storage: { local: Record<string, unknown> } } }).chrome
      .storage.local;
    local.set = async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    };
    const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
    await assert.rejects(
      waitForAttestingRun(200, { expectedKaitoRequestId: 'k-run' }),
      /detached attestation did not finish/,
    );
    assert.deepEqual(store.kaitoDetachedAttestation, expected);
  }
});

test('waiting on a job already in flight reports when its tab detaches', async () => {
  const store: Record<string, unknown> = {
    kaitoDetachedAttestation: { requestid: 'r1', kaitoRequestId: 'k-run' },
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: true, data: { ok: 1 } } },
    },
  };
  mockOutcomeStore(store);
  let detached = 0;
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(
    await waitForAttestingRun(1_000, { expectedKaitoRequestId: 'k-run', onDetached: () => (detached += 1) }),
    { ok: 1 },
  );
  assert.equal(detached, 1);
});

test('a tab closed mid-proof reports the detach once', async () => {
  const store: Record<string, unknown> = {
    kaitoDetachedAttestation: { requestid: 'r1', kaitoRequestId: 'k-run' },
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: true, data: { ok: 2 } } },
    },
  };
  mockOutcomeStore(store);
  let detached = 0;
  const { waitForDetachedAttestation } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(
    await waitForDetachedAttestation(1_000, { expectedKaitoRequestId: 'k-run', onDetached: () => (detached += 1) }),
    { ok: 2 },
  );
  assert.equal(detached, 1);
});

test('a busy reply recorded for the job is not taken as its outcome; the waiter keeps waiting for the real one', async () => {
  const store: Record<string, unknown> = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-run',
        name: 'getAttestationRes',
        params: { result: false, errorData: { code: '10001', desc: 'can not re-run online' } },
      },
    },
  };
  const listeners = mockOutcomeStore(store);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: true, data: { ok: 3 } } },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 2_500);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(5_000, { expectedKaitoRequestId: 'k-run' }), { ok: 3 });
});

test('a proof written as the waiter expires is still taken by a last lookup', async () => {
  const store: Record<string, unknown> = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: { r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true } },
  };
  mockOutcomeStore(store);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: true, data: { ok: 4 } } },
    };
  }, 100);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(300, { expectedKaitoRequestId: 'k-run' }), { ok: 4 });
});

test('a proof Primus finished just before a busy reply is taken even after the attesting marker is gone', async () => {
  mockOutcomeStore({
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { ok: 5 } } },
    },
  });
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(1_000, { expectedKaitoRequestId: 'k-run' }), { ok: 5 });
  assert.equal(await waitForAttestingRun(1_000, { expectedKaitoRequestId: 'k-other' }), undefined);
});

test('recovery reports a failure Primus recorded for the current request instead of starting again', async () => {
  mockOutcomeStore({
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-run',
        name: 'getAttestationRes',
        params: { result: false, errorData: { code: '00103', desc: 'template failed' } },
      },
    },
  });
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  await assert.rejects(waitForAttestingRun(1_000, { expectedKaitoRequestId: 'k-run' }), /^Error: 00103/);
});

test('resuming a pending job of this run restores the SDK mode Primus needs to record its result', async () => {
  const store: Record<string, unknown> = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: { r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true } },
  };
  const listeners = mockOutcomeStore(store);
  const local = (globalThis as { chrome: { storage: { local: Record<string, unknown> } } }).chrome.storage.local;
  local.set = async (items: Record<string, unknown>) => {
    Object.assign(store, items);
  };
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: true, data: { ok: 6 } } },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 100);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(
    await waitForAttestingRun(1_000, { expectedKaitoRequestId: 'k-run', sdkVersion: '0.3.14' }),
    { ok: 6 },
  );
  assert.equal(store.padoZKAttestationJSSDKBeginAttest, '0.3.14');
});

test('recovery follows a replacement request that started attesting while the old failure settled', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-run',
        name: 'getAttestationRes',
        params: { result: false, errorData: { code: '00001', desc: 'algorithm has not been initialized' } },
      },
    },
  };
  mockOutcomeStore(store);
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'r2';
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: true, data: { ok: 'r2' } } },
    };
  }, 500);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(1_000, { expectedKaitoRequestId: 'k-run' }), { ok: 'r2' });
});

test('recovery that started on a pending request follows its replacement if that request then fails', async () => {
  const store: Record<string, unknown> = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: { r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true } },
  };
  const listeners = mockOutcomeStore(store);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-run',
        name: 'getAttestationRes',
        params: { result: false, errorData: { code: '00001', desc: 'algorithm has not been initialized' } },
      },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 100);
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'r2';
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: true, data: { ok: 'r2' } } },
    };
  }, 600);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(1_000, { expectedKaitoRequestId: 'k-run' }), { ok: 'r2' });
});

test('recovery follows a registered replacement even while it is still capturing', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-run',
        name: 'getAttestationRes',
        params: { result: false, errorData: { code: '00001', desc: 'algorithm has not been initialized' } },
      },
    },
  };
  const listeners = mockOutcomeStore(store);
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'r2';
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', pending: true },
    };
  }, 100);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: true, data: { ok: 'r2-late' } } },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 2_300);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(5_000, { expectedKaitoRequestId: 'k-run' }), { ok: 'r2-late' });
});

test('a final busy reply with no live job is surfaced instead of waited on', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-run',
        name: 'getAttestationRes',
        params: { result: false, errorData: { code: '10001', desc: 'can not re-run online' } },
      },
    },
  };
  mockOutcomeStore(store);
  (globalThis as { chrome: { storage: { local: Record<string, unknown> } } }).chrome.storage.local.set =
    async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    };
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  await assert.rejects(
    waitForAttestingRun(5_000, { expectedKaitoRequestId: 'k-run' }),
    /can not re-run online/,
  );
});

test('a waiter follows a replacement request of the run before taking a late result of the old one', async () => {
  const store: Record<string, unknown> = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: { r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true } },
  };
  const listeners = mockOutcomeStore(store);
  const fire = () => {
    for (const fn of listeners) fn({}, 'local');
  };
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'r2';
    store.kaitoAttestationOutcomes = {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { old: 1 } } },
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', pending: true },
    };
    fire();
  }, 100);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { new: 2 } } },
    };
    fire();
  }, 250);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(2_000, { expectedKaitoRequestId: 'k-run' }), { new: 2 });
});

test('a page-returned proof counts only as the current request\'s recorded proof, whatever the key order', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r2',
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-a', name: 'startAttestationRes', params: { result: true, data: { old: 1 } } },
      r2: { requestid: 'r2', kaitoRequestId: 'k-a', name: 'startAttestationRes', params: { result: true, data: { a: 1, b: 2 } } },
    },
  };
  mockOutcomeStore(store);
  const { isCurrentRunProof } = await import('../src/background/detached-attestation.ts');
  assert.equal(await isCurrentRunProof({ b: 2, a: 1 }, 'k-a'), true);
  assert.equal(await isCurrentRunProof({ old: 1 }, 'k-a'), false);
  assert.equal(await isCurrentRunProof({ a: 1, b: 2 }, 'k-b'), false);
});

test('an active job of another run does not hide this run\'s final busy failure', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r1',
    activeRequestAttestation: JSON.stringify({ requestid: 'rB' }),
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: false, errorData: { code: '10001', desc: 'can not re-run online' } } },
      rB: { requestid: 'rB', kaitoRequestId: 'k-other', pending: true },
    },
  };
  mockOutcomeStore(store);
  (globalThis as { chrome: { storage: { local: Record<string, unknown> } } }).chrome.storage.local.set =
    async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    };
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  await assert.rejects(
    waitForAttestingRun(5_000, { expectedKaitoRequestId: 'k-run' }),
    /can not re-run online/,
  );
});

test('a replacement that registers while a failure settles is followed', async () => {
  const store: Record<string, unknown> = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: false, errorData: { code: '00103' } } },
    },
  };
  const listeners = mockOutcomeStore(store);
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'r2';
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { r2: 1 } } },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 300);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(5_000, { expectedKaitoRequestId: 'k-run' }), { r2: 1 });
});

test('a late result of the old request is not taken while its replacement is still registering', async () => {
  const store: Record<string, unknown> = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: { r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true } },
  };
  const listeners = mockOutcomeStore(store);
  const fire = () => {
    for (const fn of listeners) fn({}, 'local');
  };
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'r2';
    store.kaitoAttestationOutcomes = {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { old: 1 } } },
    };
    fire();
  }, 100);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { new: 2 } } },
    };
    fire();
  }, 600);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(5_000, { expectedKaitoRequestId: 'k-run' }), { new: 2 });
});

test('a late page failure is resolved against the current request of the run', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r2',
    kaitoAttestationOutcomes: { r2: { requestid: 'r2', kaitoRequestId: 'k-run', pending: true } },
  };
  const listeners = mockOutcomeStore(store);
  const { awaitCurrentRunRequest } = await import('../src/background/detached-attestation.ts');
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { r2: 1 } } },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 100);
  assert.deepEqual(await awaitCurrentRunRequest(2_000, { expectedKaitoRequestId: 'k-run' }), { r2: 1 });
  store.kaitoAttestationOutcomes = {
    r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: false, errorData: { code: '10004', desc: 'TlsNetworkError' } } },
  };
  await assert.rejects(
    awaitCurrentRunRequest(2_000, { expectedKaitoRequestId: 'k-run' }),
    /10004: TlsNetworkError/,
  );
  store.kaitoCurrentAttestationRequestid = undefined;
  assert.equal(await awaitCurrentRunRequest(2_000, { expectedKaitoRequestId: 'k-run' }), undefined);
});

test('failure settling waits out the registration grace of a new current request', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: false, errorData: { code: '00103' } } },
    },
  };
  const listeners = mockOutcomeStore(store);
  const fire = () => {
    for (const fn of listeners) fn({}, 'local');
  };
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'r2';
    fire();
  }, 1_500);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { r2: 2 } } },
    };
    fire();
  }, 2_500);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(8_000, { expectedKaitoRequestId: 'k-run' }), { r2: 2 });
});

test('running out of replacement hops surfaces as a retryable stale reply', async () => {
  const ids = ['r1', 'r2', 'r3', 'r4', 'r5'];
  const store: Record<string, unknown> = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: Object.fromEntries(
      ids.map((id) => [id, { requestid: id, kaitoRequestId: 'k-run', pending: true }]),
    ),
  };
  const listeners = mockOutcomeStore(store);
  ids.slice(1).forEach((id, index) => {
    setTimeout(() => {
      store.kaitoCurrentAttestationRequestid = id;
      for (const fn of listeners) fn({}, 'local');
    }, 100 * (index + 1));
  });
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  await assert.rejects(
    waitForAttestingRun(3_000, { expectedKaitoRequestId: 'k-run' }),
    /primus_stale_reply/,
  );
});

test('a current request that registers within the grace is awaited, with SDK mode restored', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r2',
    kaitoAttestationOutcomes: {},
  };
  const listeners = mockOutcomeStore(store);
  (globalThis as { chrome: { storage: { local: Record<string, unknown> } } }).chrome.storage.local.set =
    async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    };
  const fire = () => {
    for (const fn of listeners) fn({}, 'local');
  };
  setTimeout(() => {
    store.kaitoAttestationOutcomes = { r2: { requestid: 'r2', kaitoRequestId: 'k-run', pending: true } };
    fire();
  }, 800);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { late: 1 } } },
    };
    fire();
  }, 1_200);
  const { awaitCurrentRunRequest } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(
    await awaitCurrentRunRequest(3_000, { expectedKaitoRequestId: 'k-run', sdkVersion: '2.1.0' }),
    { late: 1 },
  );
  assert.equal(store.padoZKAttestationJSSDKBeginAttest, '2.1.0');
});

test('a recorded failure of the old request does not hide the current request\'s proof', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: false, errorData: { code: '00103' } } },
    },
  };
  const listeners = mockOutcomeStore(store);
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'r2';
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { r2: 3 } } },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 200);
  const { awaitCurrentRunRequest } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await awaitCurrentRunRequest(3_000, { expectedKaitoRequestId: 'k-run' }), { r2: 3 });
});

test('each newly observed request gets its own registration window', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r-prev',
    kaitoAttestationOutcomes: {},
  };
  const listeners = mockOutcomeStore(store);
  (globalThis as { chrome: { storage: { local: Record<string, unknown> } } }).chrome.storage.local.set =
    async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    };
  const fire = () => {
    for (const fn of listeners) fn({}, 'local');
  };
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'r2';
    fire();
  }, 4_750);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { r2: 4 } } },
    };
    fire();
  }, 5_150);
  const { awaitCurrentRunRequest } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await awaitCurrentRunRequest(3_000, { expectedKaitoRequestId: 'k-run' }), { r2: 4 });
});

test('a recorded busy reply of a live job still gets SDK mode restored before waiting', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r1',
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: false, errorData: { code: '10001', desc: 'can not re-run online' } } },
    },
  };
  const listeners = mockOutcomeStore(store);
  (globalThis as { chrome: { storage: { local: Record<string, unknown> } } }).chrome.storage.local.set =
    async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    };
  setTimeout(() => {
    if (store.padoZKAttestationJSSDKBeginAttest !== '2.1.0') return;
    store.kaitoAttestationOutcomes = {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { sdk: 1 } } },
    };
    for (const fn of listeners) fn({}, 'local');
  }, 300);
  const { awaitCurrentRunRequest } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(
    await awaitCurrentRunRequest(2_000, { expectedKaitoRequestId: 'k-run', sdkVersion: '2.1.0' }),
    { sdk: 1 },
  );
});

test('a second replacement gets its own registration window while a failure settles', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'rA',
    kaitoAttestationOutcomes: {
      rA: { requestid: 'rA', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: false, errorData: { code: '00103' } } },
    },
  };
  const listeners = mockOutcomeStore(store);
  const fire = () => {
    for (const fn of listeners) fn({}, 'local');
  };
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'rB';
    fire();
  }, 100);
  setTimeout(() => {
    store.kaitoCurrentAttestationRequestid = 'rC';
    fire();
  }, 4_900);
  setTimeout(() => {
    store.kaitoAttestationOutcomes = {
      ...(store.kaitoAttestationOutcomes as object),
      rC: { requestid: 'rC', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { c: 1 } } },
    };
    fire();
  }, 5_200);
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(await waitForAttestingRun(9_000, { expectedKaitoRequestId: 'k-run' }), { c: 1 });
});

test('exceeding the replacement limit with unregistered requests never falls back to the old proof', async () => {
  const store: Record<string, unknown> = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { old: 1 } } },
    },
  };
  const listeners = mockOutcomeStore(store);
  const wakeAll = () => {
    for (const fn of listeners) fn({}, 'local');
  };
  ['b1', 'b2', 'b3', 'b4', 'b5'].forEach((id, index) => {
    setTimeout(() => {
      store.kaitoCurrentAttestationRequestid = id;
      wakeAll();
    }, 50 * index);
  });
  store.kaitoCurrentAttestationRequestid = 'b0';
  const { waitForAttestingRun } = await import('../src/background/detached-attestation.ts');
  await assert.rejects(
    waitForAttestingRun(3_000, { expectedKaitoRequestId: 'k-run' }),
    /primus_stale_reply/,
  );
});

test('SDK mode cleared by a duplicate start during recovery is restored', async () => {
  const store: Record<string, unknown> = {
    kaitoCurrentAttestationRequestid: 'r1',
    padoZKAttestationJSSDKBeginAttest: '2.1.0',
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: { r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true } },
  };
  const listeners = mockOutcomeStore(store);
  (globalThis as { chrome: { storage: { local: Record<string, unknown> } } }).chrome.storage.local.set =
    async (items: Record<string, unknown>) => {
      Object.assign(store, items);
    };
  const wakeAll = () => {
    for (const fn of listeners) fn({}, 'local');
  };
  setTimeout(() => {
    delete store.padoZKAttestationJSSDKBeginAttest;
    wakeAll();
  }, 100);
  setTimeout(() => {
    if (store.padoZKAttestationJSSDKBeginAttest !== '2.1.0') return;
    store.kaitoAttestationOutcomes = {
      r1: { requestid: 'r1', kaitoRequestId: 'k-run', name: 'startAttestationRes', params: { result: true, data: { kept: 1 } } },
    };
    wakeAll();
  }, 900);
  const { awaitCurrentRunRequest } = await import('../src/background/detached-attestation.ts');
  assert.deepEqual(
    await awaitCurrentRunRequest(2_000, { expectedKaitoRequestId: 'k-run', sdkVersion: '2.1.0' }),
    { kept: 1 },
  );
});
