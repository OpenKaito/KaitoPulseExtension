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
const area = {
  get: async () => ({ kaitoPreAlgorithmDebug: typeof row === 'function' ? row() : row }),
  set: async () => {},
  remove: async () => {},
};
Object.assign(globalThis, {
  chrome: {
    tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} } },
    storage: { local: area, session: area },
  },
});

const { withAttestationTimeout } = (await import(
  '../src/background/primus-adapter.ts'
)) as unknown as {
  withAttestationTimeout: <T>(promise: Promise<T>, options?: Record<string, unknown>) => Promise<T>;
};

async function runFor(ms: number, settledRef: { done: boolean }) {
  for (let t = 0; t < ms && !settledRef.done; t += 3_000) {
    mock.timers.tick(3_000);
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }
}

async function stallWith(makeRow: (now: number) => unknown, options: Record<string, unknown> = {}) {
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  try {
    row = () => makeRow(Date.now());
    const state = { done: false, error: undefined as Error | undefined };
    const pending = withAttestationTimeout(new Promise(() => {}), options).catch((error: Error) => {
      state.done = true;
      state.error = error;
    });
    await runFor(250_000, state);
    assert.ok(state.done, 'watchdog rejected before the total timeout');
    await pending;
    return state.error?.message ?? '';
  } finally {
    mock.timers.reset();
  }
}

test('frozen engine row rejects at the four-minute stall with the not_reporting message', async () => {
  const startedAt = 1_000_000;
  const message = await stallWith(() => ({
    at: startedAt + 3_000,
    details: { offline: { statusDescription: 'RUNNING', elapsed: 35 } },
  }));
  assert.match(message, /^proof_engine_stalled: Proof generation stopped reporting progress/);
  assert.match(message, /offline running at 35s\) watch=24\ds sample_age=24\ds/);
});

test('a DONE row read right at the deadline is not overtaken by the stall', async () => {
  const startedAt = 1_000_000;
  mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: startedAt });
  try {
    let resolveProof: (value: string) => void = () => {};
    const proof = new Promise<string>((resolve) => {
      resolveProof = resolve;
    });
    row = () => {
      const now = Date.now();
      return now - startedAt >= 242_000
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
      for (let i = 0; i < 10; i++) await Promise.resolve();
    }
    await pending;
    assert.equal(outcome, 'proof');
  } finally {
    mock.timers.reset();
  }
});
