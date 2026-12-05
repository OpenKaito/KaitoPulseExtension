import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@/')) {
      return nextResolve(new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});

let store: Record<string, unknown> = {};
Object.assign(globalThis, {
  chrome: {
    runtime: { id: 'ext' },
    storage: {
      local: {
        get: async (keys: string[]) =>
          Object.fromEntries(keys.filter((k) => k in store).map((k) => [k, store[k]])),
      },
    },
  },
});

const { beginAttestationAttempt, forwardPageTimeoutStop, isPageTimeoutStop } = await import(
  '../src/background/primus-engine.ts'
);
const { guardVendorMessageListeners } = await import('../src/background/vendor-listener-guard.ts');

const forwarded: unknown[] = [];
const event = {
  addListener: () => {},
  removeListener: () => {},
  hasListener: () => false,
};
guardVendorMessageListeners(event as never, () => false);
(event.addListener as (fn: (message: unknown) => unknown) => void)((message) => {
  forwarded.push(message);
});

const stop = {
  type: 'padoZKAttestationJSSDK',
  name: 'getAttestationResultTimeout',
  params: { kaitoAttemptToken: 't' },
};

test('the page timeout stop is recognised', () => {
  assert.equal(isPageTimeoutStop(stop), true);
  assert.equal(isPageTimeoutStop({ ...stop, name: 'startAttestation' }), false);
});

test('a page timeout stop is not forwarded once Primus recorded a finished proof', async () => {
  forwarded.length = 0;
  store = {
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: {
      r1: { requestid: 'r1', kaitoRequestId: 'k', params: { result: true, data: {} } },
    },
  };
  assert.equal(await forwardPageTimeoutStop(stop, { id: 'ext' }), false);
  assert.deepEqual(forwarded, []);
});

test('a page timeout stop reaches Primus when nothing finished', async () => {
  forwarded.length = 0;
  store = {
    kaitoCurrentAttestationRequestid: 'r1',
    kaitoAttestationOutcomes: { r1: { requestid: 'r1', kaitoRequestId: 'k', pending: true } },
  };
  const current = { ...stop, params: { kaitoAttemptToken: beginAttestationAttempt() } };
  assert.equal(await forwardPageTimeoutStop(current, { id: 'ext' }), true);
  assert.deepEqual(forwarded, [current]);
});

test('a stop whose attempt ended while the outcome was being read is dropped', async () => {
  forwarded.length = 0;
  const token = beginAttestationAttempt();
  store = {};
  const read = forwardPageTimeoutStop({ ...stop, params: { kaitoAttemptToken: token } }, { id: 'ext' });
  beginAttestationAttempt();
  assert.equal(await read, false);
  assert.deepEqual(forwarded, []);
});
