import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mock, test } from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/lib/env') {
      return { url: 'data:text/javascript,export const logDev = () => {};', shortCircuit: true };
    }
    if (specifier.startsWith('@/')) {
      return nextResolve(new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});

let row: unknown;
let store: Record<string, unknown> = {};
let resultPolls = 0;
let closedDocuments = 0;
const area = {
  get: async (keys?: string | string[]) => {
    const list = typeof keys === 'string' ? [keys] : (keys ?? []);
    const out: Record<string, unknown> = {};
    for (const key of list) {
      if (key === 'kaitoPreAlgorithmDebug') {
        out[key] = typeof row === 'function' ? row() : row;
      } else if (key in store) {
        out[key] = store[key];
      }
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
    tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
    storage: { local: area, session: area },
    runtime: {
      sendMessage: async (message: { method?: string }) => {
        if (message?.method === 'getAttestationResult') resultPolls += 1;
      },
      getContexts: async () => [{}],
    },
    offscreen: {
      closeDocument: async () => {
        closedDocuments += 1;
      },
    },
  },
});

type Settled = { value: unknown } | { error: Error } | undefined;
const { withAttestationTimeout, resumeRunInFlight } = (await import(
  '../src/background/primus-adapter.ts'
)) as unknown as {
  withAttestationTimeout: <T>(promise: Promise<T>, options?: Record<string, unknown>) => Promise<T>;
  resumeRunInFlight: (options: Record<string, unknown>) => Promise<unknown>;
};

const START = 1_000_000;

async function watch(
  makeRow: (now: number) => unknown,
  options: Record<string, unknown> = {},
  maxMs = 420_000,
) {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  resultPolls = 0;
  closedDocuments = 0;
  try {
    row = () => makeRow(Date.now());
    const state = { done: false, value: undefined as unknown, error: undefined as Error | undefined, at: 0 };
    const pending = withAttestationTimeout(new Promise(() => {}), options).then(
      (value) => {
        state.done = true;
        state.value = value;
        state.at = Date.now() - START;
      },
      (error: Error) => {
        state.done = true;
        state.error = error;
        state.at = Date.now() - START;
      },
    );
    for (let t = 0; t < maxMs && !state.done; t += 3_000) {
      mock.timers.tick(3_000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    assert.ok(state.done, 'watch settled');
    await pending;
    return state;
  } finally {
    mock.timers.reset();
  }
}

test('an engine that stops answering is polled directly and declared stalled after a minute of silence', async () => {
  const state = await watch(() => ({
    at: START + 3_000,
    details: { offline: { statusDescription: 'RUNNING', elapsed: 35 } },
  }));
  const message = state.error?.message ?? '';
  assert.match(message, /^proof_engine_stalled: Proof generation stopped reporting progress/);
  assert.match(message, /offline running at 35s\) watch=\d+s sample_age=6\ds/);
  assert.match(message, /result_polls=\d+$/);
  assert.ok(state.at < 90_000, `stalled early, at ${state.at}ms`);
  assert.ok(resultPolls >= 15);
  assert.equal(closedDocuments, 1);
});

test('an engine still advancing at the offline limit is left to the total timeout', async () => {
  const state = await watch((now) => ({
    at: now,
    details: {
      offline: { statusDescription: 'RUNNING', elapsed: Math.round((now - START) / 1000) },
      online: { statusDescription: 'DONE', elapsed: 5 },
    },
  }));
  assert.match(state.error?.message ?? '', /^primus_attestation_total_timeout watch=/);
  assert.ok(state.at >= 389_000, `ran to the total timeout, at ${state.at}ms`);
  assert.equal(resultPolls, 0);
  assert.equal(closedDocuments, 1);
});

test('an engine that answers without progress still stalls at the offline limit', async () => {
  const state = await watch((now) => ({
    at: now,
    details: { offline: { statusDescription: 'RUNNING', elapsed: 12 } },
  }));
  assert.match(state.error?.message ?? '', /^proof_engine_stalled: Proof generation reports no progress/);
  assert.ok(state.at >= 240_000 && state.at < 260_000, `stalled at ${state.at}ms`);
});

test('a result Primus recorded while the page was silent settles the attestation', async () => {
  const state = await watch(
    () => ({
      at: START + 3_000,
      requestid: 'req-1',
      details: { offline: { statusDescription: 'RUNNING', elapsed: 4 } },
    }),
    {
      outcome: async () => (resultPolls >= 2 ? { value: { attestation: 'ok' } } : undefined),
    },
  );
  assert.deepEqual(state.value, { attestation: 'ok' });
  assert.equal(closedDocuments, 0);
});

test('a recorded result is picked up even before the engine wrote any progress', async () => {
  let asked = 0;
  const state = await watch(() => undefined, {
    outcome: async () => {
      asked += 1;
      return asked >= 3 ? { value: { attestation: 'early' } } : undefined;
    },
  });
  assert.deepEqual(state.value, { attestation: 'early' });
  assert.equal(resultPolls, 0);
});

test('a failed attempt leaves the busy mark for the next attempt unless it reset the engine', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = { kaitoPrimusEngineBusy: { at: START } };
  closedDocuments = 0;
  try {
    row = undefined;
    await assert.rejects(
      withAttestationTimeout(Promise.reject(new Error('primus_attestation_failed: 10003'))),
      /10003/,
    );
    assert.ok(store.kaitoPrimusEngineBusy);
    assert.equal(closedDocuments, 0);
    await withAttestationTimeout(Promise.resolve('ok'));
    assert.equal(store.kaitoPrimusEngineBusy, undefined);
  } finally {
    mock.timers.reset();
  }
});

test('a failure the extension caused retires the detached job before anything clears its marker', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = { kaitoDetachedAttestation: { requestid: 'r' } };
  closedDocuments = 0;
  const seen: unknown[] = [];
  const close = globalThis.chrome.offscreen.closeDocument;
  globalThis.chrome.offscreen.closeDocument = async () => {
    seen.push(store.kaitoDetachedAttestation);
    closedDocuments += 1;
  };
  try {
    row = undefined;
    const pending = assert.rejects(
      withAttestationTimeout(Promise.reject(new Error('verification_interrupted: canceled mid-flight'))),
      /canceled mid-flight/,
    );
    for (let i = 0; i < 20; i++) await Promise.resolve();
    mock.timers.tick(1_500);
    await pending;
  } finally {
    globalThis.chrome.offscreen.closeDocument = close;
    mock.timers.reset();
  }
  assert.deepEqual(seen, [{ requestid: 'r', done: true }]);
  assert.equal(store.kaitoDetachedAttestation, undefined);
});

test('a watchdog that wakes from a long pause restarts the silence window instead of stalling at once', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  resultPolls = 0;
  closedDocuments = 0;
  try {
    row = () => ({ at: START + 3_000, details: { offline: { statusDescription: 'RUNNING', elapsed: 9 } } });
    const state = { done: false, error: undefined as Error | undefined };
    const pending = withAttestationTimeout(new Promise(() => {})).catch((error: Error) => {
      state.done = true;
      state.error = error;
    });
    const step = async (ms: number) => {
      mock.timers.tick(ms);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    for (let t = 0; t < 12_000; t += 3_000) await step(3_000);
    assert.ok(resultPolls >= 1);
    mock.timers.setTime(Date.now() + 61_000);
    await step(3_000);
    assert.equal(state.done, false, 'no stall on the first tick after the pause');
    for (let t = 0; t < 70_000 && !state.done; t += 3_000) await step(3_000);
    assert.match(state.error?.message ?? '', /stopped reporting progress/);
    await pending;
  } finally {
    mock.timers.reset();
  }
});

test('a DONE row read right at the deadline is not overtaken by the stall', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  try {
    let resolveProof: (value: string) => void = () => {};
    const proof = new Promise<string>((resolve) => {
      resolveProof = resolve;
    });
    row = () => {
      const now = Date.now();
      return now - START >= 242_000
        ? { at: now, details: { offline: { statusDescription: 'DONE', elapsed: 240 } } }
        : { at: now, details: { offline: { statusDescription: 'RUNNING', elapsed: 9 } } };
    };
    const state = { done: false };
    let outcome = '';
    const pending = withAttestationTimeout(proof).then(
      (value) => {
        outcome = value;
        state.done = true;
      },
      (error: Error) => {
        outcome = error.message;
        state.done = true;
      },
    );
    for (let t = 3_000; t <= 246_000 && !state.done; t += 3_000) {
      if (t === 246_000) resolveProof('proof');
      mock.timers.tick(3_000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    await pending;
    assert.equal(outcome, 'proof');
  } finally {
    mock.timers.reset();
  }
});

test('a stall reports the failure Primus already recorded instead of a generic stall', async () => {
  const state = await watch(
    () => ({ at: START + 3_000, details: { offline: { statusDescription: 'RUNNING', elapsed: 20 } } }),
    {
      outcome: async () =>
        resultPolls >= 1 ? { failure: '10004: [TlsNetworkError]connect to proxy error' } : undefined,
    },
  );
  assert.equal(state.error?.message, '10004: [TlsNetworkError]connect to proxy error');
  assert.equal(closedDocuments, 0);
});

test('an advancing engine that crosses the offline limit while the machine sleeps gets a minute after waking', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  resultPolls = 0;
  try {
    let frozenAt: number | undefined;
    row = () => {
      const now = frozenAt ?? Date.now();
      return {
        at: now,
        details: { offline: { statusDescription: 'RUNNING', elapsed: Math.round((now - START) / 1000) } },
      };
    };
    const state = { done: false, error: undefined as Error | undefined };
    const pending = withAttestationTimeout(new Promise(() => {})).catch((error: Error) => {
      state.done = true;
      state.error = error;
    });
    const step = async (ms: number) => {
      mock.timers.tick(ms);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    for (let t = 0; t < 210_000; t += 3_000) await step(3_000);
    frozenAt = Date.now();
    mock.timers.setTime(Date.now() + 61_000);
    await step(3_000);
    assert.equal(state.done, false, 'no stall on the first tick after waking');
    frozenAt = undefined;
    for (let t = 0; t < 30_000; t += 3_000) await step(3_000);
    assert.equal(state.done, false, 'still advancing after waking');
    mock.timers.setTime(Date.now() + 400_000);
    await step(3_000);
    await pending;
  } finally {
    mock.timers.reset();
  }
});

test('an engine that could not be closed keeps the job state so the next attempt holds back', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = { activeRequestAttestation: '{}', kaitoPrimusEngineBusy: { at: START } };
  const close = globalThis.chrome.offscreen.closeDocument;
  globalThis.chrome.offscreen.closeDocument = async () => {
    throw new Error('closing');
  };
  try {
    row = undefined;
    await assert.rejects(
      withAttestationTimeout(Promise.reject(new Error('proof_engine_stalled: stuck'))),
      /stuck/,
    );
    assert.ok(store.activeRequestAttestation);
    assert.ok(store.kaitoPrimusEngineBusy);
  } finally {
    globalThis.chrome.offscreen.closeDocument = close;
    mock.timers.reset();
  }
});

test('a proof that lands between the last tick and the stall decision is taken, not stalled', async () => {
  let lastReadAt = -1;
  const state = await watch(
    () => ({ at: START + 3_000, details: { offline: { statusDescription: 'RUNNING', elapsed: 20 } } }),
    {
      outcome: async () => {
        const now = Date.now();
        const sameTick = now === lastReadAt;
        lastReadAt = now;
        return sameTick ? { value: { attestation: 'late' } } : undefined;
      },
    },
  );
  assert.deepEqual(state.value, { attestation: 'late' });
  assert.equal(closedDocuments, 0);
});

test('a startup failure Primus recorded with no progress at all is reported after a minute, not at the deadline', async () => {
  const state = await watch(() => undefined, {
    outcome: async () => ({ failure: '00012: Invalid Template ID' }),
  });
  assert.equal(state.error?.message, '00012: Invalid Template ID');
  assert.ok(state.at >= 60_000 && state.at < 90_000, `reported at ${state.at}ms`);
});

test('the hard deadline takes a proof recorded at the last moment instead of timing out', async () => {
  const state = await watch((now) => ({
    at: now,
    details: { offline: { statusDescription: 'RUNNING', elapsed: Math.round((now - START) / 1000) } },
  }), {
    outcome: async () => (Date.now() - START >= 389_000 ? { value: { attestation: 'deadline' } } : undefined),
  });
  assert.deepEqual(state.value, { attestation: 'deadline' });
});

test('an engine that answers every poll is not stalled when the watchdog ticks slowly', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  resultPolls = 0;
  closedDocuments = 0;
  try {
    let answeredAt = START;
    row = () => ({
      at: answeredAt,
      details: { offline: { statusDescription: 'RUNNING', elapsed: Math.round((answeredAt - START) / 1000) } },
    });
    const state = { done: false, error: undefined as Error | undefined };
    const pending = withAttestationTimeout(new Promise(() => {})).catch((error: Error) => {
      state.done = true;
      state.error = error;
    });
    for (let t = 0; t < 200_000 && !state.done; t += 9_000) {
      answeredAt = Date.now();
      mock.timers.setTime(Date.now() + 6_000);
      mock.timers.tick(3_000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    assert.equal(state.done, false, state.error?.message);
    assert.ok(resultPolls >= 10);
    mock.timers.setTime(Date.now() + 400_000);
    mock.timers.tick(3_000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await pending;
  } finally {
    mock.timers.reset();
  }
});

test('a page deadline does not discard a proof Primus already recorded', async () => {
  for (const reason of ['attestation_timeout', 'primus_attestation_no_response']) {
    mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
    store = { kaitoPrimusEngineBusy: { at: START } };
    closedDocuments = 0;
    try {
      row = undefined;
      const value = await withAttestationTimeout(Promise.reject(new Error(reason)), {
        outcome: async () => ({ value: { attestation: reason } }),
      });
      assert.deepEqual(value, { attestation: reason });
      assert.equal(closedDocuments, 0);
      assert.equal(store.kaitoPrimusEngineBusy, undefined);
    } finally {
      mock.timers.reset();
    }
  }
});

test('a page deadline reports the failure Primus already recorded so the retry rules see it', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  closedDocuments = 0;
  try {
    row = undefined;
    await assert.rejects(
      withAttestationTimeout(Promise.reject(new Error('attestation_timeout')), {
        outcome: async () => ({ failure: '10004: [TlsNetworkError]connect to proxy error' }),
      }),
      /^Error: 10004: \[TlsNetworkError\]/,
    );
    assert.equal(closedDocuments, 0);
  } finally {
    mock.timers.reset();
  }
});

test('resuming after a reload during the engine warm-up keeps the bounded warm-up retry', async () => {
  store = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-run',
        name: 'getAttestationRes',
        params: { result: false, errorData: { code: '00001', desc: 'algorithm has not been initialized' } },
      },
    },
  };
  Object.assign(globalThis.chrome.storage, {
    onChanged: { addListener() {}, removeListener() {} },
  });
  await assert.rejects(
    resumeRunInFlight({ expectedKaitoRequestId: 'k-run' }),
    /^Error: primus_algorithm_not_initialized \(resumed after frame loss\)/,
  );
});

test('a resumed job whose tab the user closed fails as detached, so no replacement tab is opened', async () => {
  store = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r1' }),
    kaitoDetachedAttestation: { requestid: 'r1', kaitoRequestId: 'k-run' },
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-run',
        name: 'getAttestationRes',
        params: { result: false, errorData: { code: '10004', desc: '[TlsNetworkError]connect to proxy error' } },
      },
    },
  };
  Object.assign(globalThis.chrome.storage, { onChanged: { addListener() {}, removeListener() {} } });
  const { isDetachedAttestationError } = await import('../src/background/detached-attestation.ts');
  let detached = 0;
  const error = await resumeRunInFlight({
    expectedKaitoRequestId: 'k-run',
    onDetached: () => (detached += 1),
  }).then(
    () => undefined,
    (e: unknown) => e,
  );
  assert.equal(isDetachedAttestationError(error), true);
  assert.match(String((error as Error).message), /^10004/);
  assert.equal(detached, 1);
});

test('the attempt is retired before any cleanup step runs', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  const order: string[] = [];
  const close = globalThis.chrome.offscreen.closeDocument;
  globalThis.chrome.offscreen.closeDocument = async () => {
    order.push('close');
  };
  try {
    row = undefined;
    await assert.rejects(
      withAttestationTimeout(Promise.reject(new Error('proof_engine_stalled: stuck')), {
        onSettled: () => order.push('retired'),
      }),
      /stuck/,
    );
    await withAttestationTimeout(Promise.resolve('ok'), { onSettled: () => order.push('retired-ok') });
  } finally {
    globalThis.chrome.offscreen.closeDocument = close;
    mock.timers.reset();
  }
  assert.deepEqual(order, ['retired', 'close', 'retired-ok']);
});

test('a reload before capture finished does not wait on the job; a reload while attesting follows the attesting request', async () => {
  Object.assign(globalThis.chrome.storage, { onChanged: { addListener() {}, removeListener() {} } });
  store = {
    kaitoAttestationOutcomes: { r1: { requestid: 'r1', kaitoRequestId: 'k-run', pending: true } },
  };
  assert.equal(await resumeRunInFlight({ expectedKaitoRequestId: 'k-run' }), undefined);
  store = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r2' }),
    kaitoAttestationOutcomes: {
      r1: {
        requestid: 'r1',
        kaitoRequestId: 'k-run',
        name: 'getAttestationRes',
        params: { result: false, errorData: { code: '00001', desc: 'algorithm has not been initialized' } },
      },
      r2: { requestid: 'r2', kaitoRequestId: 'k-run', name: 'getAttestationRes', params: { result: true, data: { ok: 'r2' } } },
    },
  };
  assert.deepEqual(await resumeRunInFlight({ expectedKaitoRequestId: 'k-run' }), { ok: 'r2' });
  store = {
    activeRequestAttestation: JSON.stringify({ requestid: 'r9' }),
    kaitoAttestationOutcomes: { r9: { requestid: 'r9', kaitoRequestId: 'other-run', pending: true } },
  };
  assert.equal(await resumeRunInFlight({ expectedKaitoRequestId: 'k-run' }), undefined);
});

test('an engine that answers the direct polls is not declared silent even when its progress row stops updating', async () => {
  const engine = await import('../src/background/primus-engine.ts');
  const send = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (message: { method?: string }) => {
    if (message?.method === 'getAttestationResult') {
      resultPolls += 1;
      engine.noteAlgorithmReply({ resType: 'algorithm', resMethodName: 'getAttestationResult' });
    }
  };
  try {
    const state = await watch(() => ({
      at: START + 3_000,
      details: { offline: { statusDescription: 'RUNNING', elapsed: 35 } },
    }));
    assert.doesNotMatch(state.error?.message ?? '', /result_polls=/);
    assert.ok(state.at >= 240_000, `held until the offline limit, at ${state.at}ms`);
  } finally {
    globalThis.chrome.runtime.sendMessage = send;
  }
});

test('progress carried by direct engine replies counts even when the stored row is frozen', async () => {
  const engine = await import('../src/background/primus-engine.ts');
  const send = globalThis.chrome.runtime.sendMessage;
  globalThis.chrome.runtime.sendMessage = async (message: { method?: string }) => {
    if (message?.method === 'getAttestationResult') {
      resultPolls += 1;
      engine.noteAlgorithmReply({
        resType: 'algorithm',
        resMethodName: 'getAttestationResult',
        res: JSON.stringify({
          details: {
            offline: { statusDescription: 'RUNNING', elapsed: Math.round((Date.now() - START) / 1000) },
            online: { statusDescription: 'DONE', elapsed: 5 },
          },
        }),
      });
    }
  };
  try {
    const state = await watch(() => ({
      at: START + 3_000,
      details: { offline: { statusDescription: 'RUNNING', elapsed: 3 } },
    }));
    assert.match(state.error?.message ?? '', /^primus_attestation_total_timeout/);
    assert.ok(state.at >= 389_000, `ran to the total timeout, at ${state.at}ms`);
  } finally {
    globalThis.chrome.runtime.sendMessage = send;
  }
});

test('a recorded terminal failure surfaces after a minute even when progress samples exist', async () => {
  const state = await watch(
    (now) => ({ at: now, details: { offline: { statusDescription: 'DONE', elapsed: 40 } } }),
    { outcome: async () => ({ failure: '00103: template failed' }) },
  );
  assert.equal(state.error?.message, '00103: template failed');
  assert.ok(state.at >= 60_000 && state.at < 90_000, `reported at ${state.at}ms`);
});

test('a late reply from the previous request does not arm the silence window for the current one', async () => {
  const engine = await import('../src/background/primus-engine.ts');
  engine.noteAlgorithmReply({ resType: 'algorithm', resMethodName: 'getAttestationResult', requestid: 'old' });
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  resultPolls = 0;
  try {
    engine.noteAlgorithmReply({ resType: 'algorithm', resMethodName: 'getAttestationResult', requestid: 'old' });
    row = undefined;
    const state = { done: false, error: undefined as Error | undefined };
    const pending = withAttestationTimeout(new Promise(() => {}), {
      runRequest: async () => ({ requestid: 'new', attesting: false }),
    }).catch((error: Error) => {
      state.done = true;
      state.error = error;
    });
    mock.timers.tick(3_000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    engine.noteAlgorithmReply({ resType: 'algorithm', resMethodName: 'getAttestationResult', requestid: 'old' });
    for (let t = 0; t < 120_000 && !state.done; t += 3_000) {
      mock.timers.tick(3_000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    assert.equal(state.done, false, state.error?.message);
    assert.equal(resultPolls, 0);
    mock.timers.setTime(Date.now() + 400_000);
    mock.timers.tick(3_000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await pending;
  } finally {
    mock.timers.reset();
  }
});

test('a request that enters attestation and never answers is probed and stalled after a minute', async () => {
  const state = await watch(() => undefined, {
    runRequest: async () => ({ requestid: 'r1', attesting: true }),
  });
  assert.match(state.error?.message ?? '', /result_polls=\d+$/);
  assert.ok(resultPolls >= 10);
  assert.ok(state.at < 90_000, `stalled at ${state.at}ms`);
});

test('a failure confirmation that finds a replacement request pending keeps watching', async () => {
  let lastReadAt = -1;
  let confirmations = 0;
  const state = await watch(() => undefined, {
    runRequest: async () => ({ attesting: false }),
    outcome: async () => {
      const now = Date.now();
      const sameTick = now === lastReadAt;
      lastReadAt = now;
      if (now - START >= 150_000) return { value: { attestation: 'replacement' } };
      if (sameTick) {
        confirmations += 1;
        return undefined;
      }
      return { failure: '00001: old warm-up failure', requestid: 'r1' };
    },
  });
  assert.deepEqual(state.value, { attestation: 'replacement' });
  assert.ok(confirmations >= 1);
});

test('when the current request changes, the old request\'s silence does not stall the new one', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  resultPolls = 0;
  closedDocuments = 0;
  try {
    row = () => ({ at: START + 3_000, requestid: 'r1', details: { offline: { statusDescription: 'RUNNING', elapsed: 4 } } });
    const state = { done: false, error: undefined as Error | undefined };
    const pending = withAttestationTimeout(new Promise(() => {}), {
      runRequest: async () => ({ requestid: Date.now() - START < 30_000 ? 'r1' : 'r2', attesting: false }),
    }).catch((error: Error) => {
      state.done = true;
      state.error = error;
    });
    for (let t = 0; t < 150_000 && !state.done; t += 3_000) {
      mock.timers.tick(3_000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    assert.equal(state.done, false, state.error?.message);
    assert.equal(closedDocuments, 0);
    mock.timers.setTime(Date.now() + 400_000);
    mock.timers.tick(3_000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await pending;
  } finally {
    mock.timers.reset();
  }
});

test('time the machine spent asleep does not count toward the recorded-failure grace', async () => {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  try {
    row = undefined;
    const state = { done: false, error: undefined as Error | undefined };
    const pending = withAttestationTimeout(new Promise(() => {}), {
      runRequest: async () => ({ attesting: false }),
      outcome: async () => ({ failure: 'primus_algorithm_not_initialized (recorded) 00001', requestid: 'r1' }),
    }).catch((error: Error) => {
      state.done = true;
      state.error = error;
    });
    const step = async (ms: number) => {
      mock.timers.tick(ms);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    };
    for (let t = 0; t < 15_000; t += 3_000) await step(3_000);
    mock.timers.setTime(Date.now() + 70_000);
    await step(3_000);
    assert.equal(state.done, false, 'no rejection on the first tick after waking');
    for (let t = 0; t < 70_000 && !state.done; t += 3_000) await step(3_000);
    assert.match(state.error?.message ?? '', /primus_algorithm_not_initialized/);
    await pending;
  } finally {
    mock.timers.reset();
  }
});

async function watchUntil(ms: number, options: Record<string, unknown>) {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: START });
  store = {};
  resultPolls = 0;
  closedDocuments = 0;
  const state = { done: false, error: undefined as Error | undefined };
  try {
    const pending = withAttestationTimeout(new Promise(() => {}), options).catch((error: Error) => {
      state.done = true;
      state.error = error;
    });
    for (let t = 0; t < ms && !state.done; t += 3_000) {
      mock.timers.tick(3_000);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    const snapshot = { ...state, closed: closedDocuments };
    mock.timers.setTime(Date.now() + 400_000);
    mock.timers.tick(3_000);
    for (let i = 0; i < 20; i++) await Promise.resolve();
    await pending;
    return snapshot;
  } finally {
    mock.timers.reset();
  }
}

test('a row from the previous request seen before the new request registers does not start the silence clock', async () => {
  row = () => ({ at: START + 3_000, requestid: 'r1', details: { offline: { statusDescription: 'RUNNING', elapsed: 4 } } });
  const state = await watchUntil(150_000, {
    runRequest: async () =>
      Date.now() - START < 9_000 ? { attesting: false } : { requestid: 'r2', attesting: false },
  });
  assert.equal(state.done, false, state.error?.message);
  assert.equal(state.closed, 0);
});

test('a request switch between the stall decision and its final read keeps watching the new request', async () => {
  row = () => ({ at: START + 3_000, requestid: 'r1', details: { offline: { statusDescription: 'RUNNING', elapsed: 4 } } });
  let lastReadAt = -1;
  let switched = false;
  const state = await watchUntil(150_000, {
    runRequest: async () => {
      const now = Date.now();
      const sameTick = now === lastReadAt;
      lastReadAt = now;
      if (switched || (sameTick && now - START >= 60_000)) {
        switched = true;
        return { requestid: 'r2', attesting: false };
      }
      return { requestid: 'r1', attesting: false };
    },
  });
  assert.equal(switched, true);
  assert.equal(state.done, false, state.error?.message);
  assert.equal(state.closed, 0);
});

test('while the new request has not registered yet, rows of the previous request are ignored', async () => {
  row = () => ({ at: START + 3_000, requestid: 'r1', details: { offline: { statusDescription: 'RUNNING', elapsed: 4 } } });
  const state = await watchUntil(120_000, { runRequest: async () => ({ attesting: false }) });
  assert.equal(state.done, false, state.error?.message);
  assert.equal(state.closed, 0);
});

test('the stall decision reads the current request and its outcome together', async () => {
  row = () => ({ at: START + 3_000, requestid: 'r1', details: { offline: { statusDescription: 'RUNNING', elapsed: 4 } } });
  let snapshots = 0;
  const state = await watchUntil(150_000, {
    runRequest: async () => ({ requestid: 'r1', attesting: false }),
    runSnapshot: async () => {
      snapshots += 1;
      return { requestid: 'r2' };
    },
  });
  assert.ok(snapshots >= 1);
  assert.equal(state.done, false, state.error?.message);
  assert.equal(state.closed, 0);
});

test('a stall that lands while the replacement request is still registering waits for it', async () => {
  row = () => ({ at: START + 3_000, requestid: 'r1', details: { offline: { statusDescription: 'RUNNING', elapsed: 4 } } });
  let firstSnapshotAt: number | undefined;
  const state = await watchUntil(150_000, {
    runRequest: async () => ({ requestid: 'r1', attesting: false }),
    runSnapshot: async () => {
      firstSnapshotAt ??= Date.now();
      return Date.now() - firstSnapshotAt < 3_000 ? { observed: 'r2' } : { requestid: 'r2', observed: 'r2' };
    },
  });
  assert.equal(state.done, false, state.error?.message);
  assert.equal(state.closed, 0);
});

test('a request of another run that stays current does not hold the stall back forever', async () => {
  row = () => ({ at: START + 3_000, requestid: 'r1', details: { offline: { statusDescription: 'RUNNING', elapsed: 4 } } });
  const state = await watchUntil(150_000, {
    runRequest: async () => ({ requestid: 'r1', attesting: false }),
    runSnapshot: async () => ({ observed: 'foreign' }),
  });
  assert.equal(state.done, true);
  assert.match(state.error?.message ?? '', /proof_engine_stalled/);
});

test('the hard deadline releases the run even when the outcome read never returns', async () => {
  const state = await watch(
    (now) => ({
      at: now,
      details: { offline: { statusDescription: 'RUNNING', elapsed: Math.round((now - START) / 1000) } },
    }),
    { outcome: () => new Promise(() => {}) },
    480_000,
  );
  assert.match(state.error?.message ?? '', /primus_attestation_total_timeout/);
  assert.ok(state.at < 420_000, `settled at ${state.at}`);
});

test('a failed snapshot read never turns into an early stall reset', async () => {
  row = () => ({ at: START + 3_000, requestid: 'r1', details: { offline: { statusDescription: 'RUNNING', elapsed: 4 } } });
  const state = await watchUntil(150_000, {
    runRequest: async () => ({ requestid: 'r1', attesting: false }),
    runSnapshot: async () => {
      throw new Error('storage unavailable');
    },
  });
  assert.equal(state.done, false, state.error?.message);
  assert.equal(state.closed, 0);
});
