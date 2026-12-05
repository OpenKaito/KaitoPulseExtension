import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      return nextResolve(new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});

let store: Record<string, unknown> = {};
let contexts: unknown[] = [{}];
let closed = 0;
const area = {
  get: async (keys: string | string[]) => {
    const out: Record<string, unknown> = {};
    for (const key of typeof keys === 'string' ? [keys] : keys) {
      if (key in store) out[key] = store[key];
    }
    return out;
  },
  set: async (items: Record<string, unknown>) => {
    Object.assign(store, items);
  },
  remove: async (keys: string | string[]) => {
    for (const key of typeof keys === 'string' ? [keys] : keys) delete store[key];
  },
};
Object.assign(globalThis, {
  chrome: {
    storage: { local: area },
    runtime: { getContexts: async () => contexts, sendMessage: async () => undefined },
    offscreen: {
      closeDocument: async () => {
        closed += 1;
      },
    },
  },
});

const engine = await import('../src/background/primus-engine.ts');
const guard = await import('../src/background/vendor-listener-guard.ts');
const reach = await import('../src/background/primus-reachability.ts');

function reset(next: Record<string, unknown> = {}) {
  store = { ...next };
  contexts = [{}];
  closed = 0;
}

test('resetting closes the live engine and forgets the job it was running', async () => {
  reset({ kaitoPrimusEngineBusy: { at: 1 }, activeRequestAttestation: '{}', kaitoDetachedAttestation: {}, other: 1 });
  assert.equal(await engine.resetPrimusEngine(), 'closed');
  assert.equal(closed, 1);
  assert.deepEqual(Object.keys(store), ['other']);
});

test('resetting with no engine document does not try to close one', async () => {
  reset({ kaitoPrimusEngineBusy: { at: 1 } });
  contexts = [];
  assert.equal(await engine.resetPrimusEngine(), 'absent');
  assert.equal(closed, 0);
  assert.deepEqual(store, {});
});

test('an engine left busy by an earlier run is reset before the next attempt, an idle one is not', async () => {
  reset();
  assert.equal(await engine.resetEngineLeftBusy(), 'idle');
  assert.equal(closed, 0);
  await engine.markEngineBusy('kreq');
  assert.equal(await engine.resetEngineLeftBusy(), 'reset');
  assert.equal(closed, 1);
  await engine.markEngineBusy('kreq');
  await engine.clearEngineBusy();
  assert.equal(await engine.resetEngineLeftBusy(), 'idle');
});

test('an engine that cannot be stopped holds back the next attempt instead of being reused', async () => {
  reset({ kaitoPrimusEngineBusy: { at: 1 }, activeRequestAttestation: '{}' });
  const close = globalThis.chrome.offscreen.closeDocument;
  globalThis.chrome.offscreen.closeDocument = async () => {
    throw new Error('closing');
  };
  try {
    assert.equal(await engine.resetEngineLeftBusy(), 'still_running');
  } finally {
    globalThis.chrome.offscreen.closeDocument = close;
  }
  assert.ok(store.activeRequestAttestation);
  contexts = [];
  assert.equal(await engine.resetEngineLeftBusy(), 'reset');
});

test('only the current attempt\'s recorded success settles, never a failure or another run', async () => {
  const outcomes = {
    a: { requestid: 'a', kaitoRequestId: 'k', params: { result: true, data: { sig: 1 } } },
    b: {
      requestid: 'b',
      kaitoRequestId: 'k',
      params: { result: false, errorData: { code: '10003', desc: 'connect to pado error' } },
    },
    c: { requestid: 'c', kaitoRequestId: 'k', pending: true },
  };
  reset({ kaitoAttestationOutcomes: outcomes, kaitoCurrentAttestationRequestid: 'a' });
  assert.deepEqual(await engine.readSettledAttestation('k'), { sig: 1 });
  assert.equal(await engine.readSettledAttestation('other'), undefined);
  assert.equal(await engine.readSettledAttestation(undefined), undefined);
  reset({ kaitoAttestationOutcomes: outcomes, kaitoCurrentAttestationRequestid: 'b' });
  assert.equal(await engine.readSettledAttestation('k'), undefined);
  reset({ kaitoAttestationOutcomes: outcomes, kaitoCurrentAttestationRequestid: 'c' });
  assert.equal(await engine.readSettledAttestation('k'), undefined);
  reset({ kaitoAttestationOutcomes: outcomes });
  assert.equal(await engine.readSettledAttestation('k'), undefined);
});

test('a live detached job is marked finished before the engine closes, so its poller stands down', async () => {
  reset({ kaitoDetachedAttestation: { requestid: 'r', done: false } });
  const seen: unknown[] = [];
  const close = globalThis.chrome.offscreen.closeDocument;
  globalThis.chrome.offscreen.closeDocument = async () => {
    seen.push(store.kaitoDetachedAttestation);
    closed += 1;
  };
  try {
    assert.equal(await engine.resetPrimusEngine(), 'closed');
  } finally {
    globalThis.chrome.offscreen.closeDocument = close;
  }
  assert.deepEqual(seen, [{ requestid: 'r', done: true }]);
  assert.equal(store.kaitoDetachedAttestation, undefined);
});

test('a marker already retired is still given a poll tick before the engine closes and it is deleted', async () => {
  reset({ kaitoDetachedAttestation: { requestid: 'r', done: true } });
  const started = Date.now();
  assert.equal(await engine.resetPrimusEngine(), 'closed');
  assert.ok(Date.now() - started >= 1_100, 'waited for the poller');
  assert.equal(store.kaitoDetachedAttestation, undefined);
});

test('a recorded failure of the current attempt is reported, a success or another run is not', async () => {
  const outcomes = {
    a: { requestid: 'a', kaitoRequestId: 'k', name: 'getAttestationRes', params: { result: true, data: { sig: 1 } } },
    b: {
      requestid: 'b',
      kaitoRequestId: 'k',
      name: 'getAttestationRes',
      params: { result: false, errorData: { code: '10004', desc: '[TlsNetworkError]connect to proxy error' } },
    },
  };
  reset({ kaitoAttestationOutcomes: outcomes, kaitoCurrentAttestationRequestid: 'b' });
  assert.match((await engine.readRecordedFailure('k')) ?? '', /^10004: \[TlsNetworkError\]connect to proxy error/);
  assert.equal(await engine.readRecordedFailure('other'), undefined);
  reset({ kaitoAttestationOutcomes: outcomes, kaitoCurrentAttestationRequestid: 'a' });
  assert.equal(await engine.readRecordedFailure('k'), undefined);
});

test('an engine that would not close keeps its busy mark for the next attempt', async () => {
  reset({ kaitoPrimusEngineBusy: { at: 1 } });
  const close = globalThis.chrome.offscreen.closeDocument;
  globalThis.chrome.offscreen.closeDocument = async () => {
    throw new Error('closing');
  };
  try {
    assert.equal(await engine.resetPrimusEngine(), 'still_running');
  } finally {
    globalThis.chrome.offscreen.closeDocument = close;
  }
  assert.ok(store.kaitoPrimusEngineBusy);
});

test('only failures the extension caused itself reset the engine', () => {
  for (const message of [
    'proof_engine_stalled: Proof generation stopped reporting progress',
    'primus_attestation_total_timeout watch=390s',
    'verification_interrupted: canceled mid-flight',
    'target_data_not_ready: 401',
    'attestation_timeout',
    'primus_attestation_no_response',
  ]) {
    assert.equal(engine.shouldResetEngineAfter(new Error(message)), true, message);
  }
  for (const message of ['primus_attestation_failed: 10003 PrimusServerNetworkError', '00013: Target data missing']) {
    assert.equal(engine.shouldResetEngineAfter(new Error(message)), false, message);
  }
});

test('a probe tells a refused connection from a slow one', async () => {
  const refused = (async () => {
    throw new TypeError('Failed to fetch');
  }) as unknown as typeof fetch;
  const answered = (async () => new Response(null)) as unknown as typeof fetch;
  const hangs = ((_url: string, init?: RequestInit) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
    })) as unknown as typeof fetch;
  assert.equal(await reach.probeOrigin('https://api.padolabs.org/', 50, refused), 'unreachable');
  assert.equal(await reach.probeOrigin('https://api.padolabs.org/', 50, answered), 'ok');
  assert.equal(await reach.probeOrigin('https://api.padolabs.org/', 20, hangs), 'slow');
});

test('Primus counts as unreachable only when both hosts refuse, never when slow or half up', async () => {
  reset();
  await reach.checkPrimusReachable(async () => 'ok');
  await reach.checkPrimusReachable(async () => 'slow');
  await reach.checkPrimusReachable(async (url) =>
    url.includes('api.padolabs.org') ? 'unreachable' : 'ok',
  );
  await reach.checkPrimusReachable(async (url) =>
    url.includes('api.padolabs.org') ? 'unreachable' : 'slow',
  );
  await assert.rejects(
    reach.checkPrimusReachable(async () => 'unreachable'),
    /^Error: primus_unreachable: api\.padolabs\.org,api2\.padolabs\.org failed to connect$/,
  );
});

test('the attestor host follows what Primus stored, and only for its own domain', async () => {
  reset();
  assert.equal(await reach.attestorOrigin(), 'https://api2.padolabs.org/');
  reset({ algorithmUrl: JSON.stringify({ padoUrl: 'wss://api1.padolabs.org/algorithm' }) });
  assert.equal(await reach.attestorOrigin(), 'https://api1.padolabs.org/');
  reset({
    algorithmUrl: JSON.stringify({
      padoUrl: 'wss://api1.padolabs.org/algorithm',
      zkPadoUrl: 'wss://api3.padolabs.org/algorithm-proxy',
    }),
  });
  assert.equal(await reach.attestorOrigin(), 'https://api3.padolabs.org/');
  reset({ algorithmUrl: JSON.stringify({ padoUrl: 'wss://evil.example/algorithm' }) });
  assert.equal(await reach.attestorOrigin(), 'https://api2.padolabs.org/');
  reset({ algorithmUrl: 'not json' });
  assert.equal(await reach.attestorOrigin(), 'https://api2.padolabs.org/');
});

test('one read tells a recorded success from a recorded failure, and ignores a busy reply only while a job is live', async () => {
  const run = (params: unknown) => ({
    kaitoAttestationOutcomes: { a: { requestid: 'a', kaitoRequestId: 'k', name: 'getAttestationRes', params } },
    kaitoCurrentAttestationRequestid: 'a',
  });
  reset(run({ result: true, data: { sig: 2 } }));
  assert.deepEqual(await engine.readSettledOutcome('k'), { value: { sig: 2 } });
  reset(run({ result: false, errorData: { code: '00012', desc: 'Invalid Template ID' } }));
  assert.match((await engine.readSettledOutcome('k') as { failure: string }).failure, /^00012: Invalid Template ID/);
  const busy = run({ result: false, errorData: { code: '10001', desc: 'can not re-run online' } });
  reset({ ...busy, activeRequestAttestation: JSON.stringify({ requestid: 'a' }) });
  assert.equal(await engine.readSettledOutcome('k'), undefined);
  reset(busy);
  assert.match(
    (await engine.readSettledOutcome('k') as { failure: string }).failure,
    /can not re-run online/,
  );
  reset(run({ result: false, errorData: { code: '00001', desc: 'algorithm has not been initialized' } }));
  assert.match(
    (await engine.readSettledOutcome('k') as { failure: string }).failure,
    /^primus_algorithm_not_initialized \(recorded\) 00001/,
  );
  reset();
  assert.equal(await engine.readSettledOutcome('k'), undefined);
});

test('only the running attempt may start Primus; a page from an ended attempt is dropped', () => {
  const start = (token?: string) => ({
    type: 'padoZKAttestationJSSDK',
    name: 'startAttestation',
    params: token ? { kaitoAttemptToken: token } : {},
  });
  const a = engine.beginAttestationAttempt();
  assert.equal(engine.isStaleAttemptStart(start(a)), false);
  const b = engine.beginAttestationAttempt();
  assert.equal(engine.isStaleAttemptStart(start(a)), true);
  assert.equal(engine.isStaleAttemptStart(start(b)), false);
  engine.endAttestationAttempt(a);
  assert.equal(engine.isStaleAttemptStart(start(b)), false);
  engine.endAttestationAttempt(b);
  assert.equal(engine.isStaleAttemptStart(start(b)), true);
  assert.equal(engine.isStaleAttemptStart(start()), false);
  for (const name of ['initAttestation', 'getAttestationResultTimeout']) {
    assert.equal(engine.isStaleAttemptStart({ type: 'padoZKAttestationJSSDK', name, params: { kaitoAttemptToken: a } }), true, name);
  }
  assert.equal(engine.isStaleAttemptStart({ type: 'padoZKAttestationJSSDK', name: 'getAttestationResult', params: { kaitoAttemptToken: a } }), false);
  assert.equal(engine.isStaleAttemptStart({ type: 'kaito', action: 'x' }), false);
});

test('a reset first ends the vendor capture session for the current request, then closes the engine', async () => {
  const order: string[] = [];
  const listeners = new Set<(...args: unknown[]) => unknown>();
  const event = {
    addListener: (l: (...args: unknown[]) => unknown) => void listeners.add(l),
    removeListener: (l: (...args: unknown[]) => unknown) => void listeners.delete(l),
    hasListener: (l: (...args: unknown[]) => unknown) => listeners.has(l),
  };
  guard.guardVendorMessageListeners(event as never, () => false);
  event.addListener((message: unknown, _sender: unknown, sendResponse: (r?: unknown) => void) => {
    const { type, name, params } = message as { type?: string; name?: string; params?: { requestid?: string } };
    if (type !== 'pageDecode' || name !== 'end') return false;
    setTimeout(() => {
      order.push(`end:${params?.requestid}`);
      sendResponse(null);
    }, 20);
    return true;
  });
  reset({ kaitoCurrentAttestationRequestid: 'req-9', kaitoPrimusEngineBusy: { at: 1 } });
  const close = globalThis.chrome.offscreen.closeDocument;
  globalThis.chrome.offscreen.closeDocument = async () => {
    order.push('close');
  };
  try {
    assert.equal(await engine.resetPrimusEngine(), 'closed');
  } finally {
    globalThis.chrome.offscreen.closeDocument = close;
  }
  assert.deepEqual(order, ['end:req-9', 'close']);
  assert.equal(store.kaitoCanceledAttestationRequestid, 'req-9');
});

test('the reachability check finishes as soon as one host answers, without waiting on a hanging probe', async () => {
  reset();
  const started = Date.now();
  await reach.checkPrimusReachable((url) =>
    url.includes('api2') ? Promise.resolve('ok') : new Promise(() => {}),
  );
  assert.ok(Date.now() - started < 200);
});

test('a snapshot whose storage read fails reports nothing rather than an empty run', async () => {
  const local = (globalThis as { chrome: { storage: { local: { get: unknown } } } }).chrome.storage
    .local;
  const original = local.get;
  local.get = async () => {
    throw new Error('storage unavailable');
  };
  try {
    assert.equal(await engine.readRunSnapshot('k'), undefined);
  } finally {
    local.get = original;
  }
});

test('an abandoned reset stops before any destructive step', async () => {
  reset({
    kaitoCurrentAttestationRequestid: 'a',
    activeRequestAttestation: JSON.stringify({ requestid: 'a' }),
  });
  assert.equal(await engine.resetPrimusEngine(() => false), 'still_running');
  const stored = await chrome.storage.local.get([
    'kaitoCanceledAttestationRequestid',
    'activeRequestAttestation',
  ]);
  assert.equal(stored.kaitoCanceledAttestationRequestid, undefined);
  assert.ok(stored.activeRequestAttestation);
});

test('a reset abandoned while it looks up the engine never closes the document', async () => {
  reset({ kaitoPrimusEngineBusy: { at: 1 } });
  let live = true;
  const runtime = (globalThis as { chrome: { runtime: { getContexts: unknown } } }).chrome.runtime;
  const original = runtime.getContexts;
  runtime.getContexts = async () => {
    live = false;
    return contexts;
  };
  try {
    assert.equal(await engine.resetEngineLeftBusy(() => live), 'still_running');
    assert.equal(closed, 0);
    assert.ok(store.kaitoPrimusEngineBusy);
  } finally {
    runtime.getContexts = original;
  }
});
