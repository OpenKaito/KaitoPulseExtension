import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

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

type Injection = { world: string; func: (...args: unknown[]) => unknown; args?: unknown[] };
const injections: Injection[] = [];
const events: string[] = [];
const removed: string[] = [];
Object.assign(globalThis, {
  document: {
    dispatchEvent: (event: Event) => events.push(event.type),
    documentElement: { removeAttribute: (name: string) => removed.push(name) },
  },
  sessionStorage: { removeItem: (key: string) => removed.push(key) },
  chrome: {
    scripting: {
      getRegisteredContentScripts: async () => [{ id: 'kaito-proof-arming' }],
      unregisterContentScripts: async () => undefined,
      registerContentScripts: async () => undefined,
      executeScript: (injection: Injection & { files?: string[] }) => {
        injections.push(injection);
        return injection.files ? Promise.resolve([]) : new Promise(() => {});
      },
    },
    permissions: { contains: async () => true },
    tabs: {
      query: async () => [{ id: 7, url: 'https://omni.variational.io/portfolio' }],
      get: async () => ({ id: 7, status: 'complete', url: 'https://omni.variational.io/portfolio' }),
    },
  },
});

test('each teardown step runs if Chrome executes it in time and leaves the page alone once its budget has lapsed', async () => {
  const { initializeVerifierRuntime } = await import('../src/background/verifier-runtime.ts');
  await initializeVerifierRuntime();
  assert.equal(injections.length, 2);
  const [dispatch, unmark] = injections;
  const run = (injection: Injection | undefined, lateMs: number) => {
    const realNow = Date.now;
    const deadline = injection?.args?.at(-1) as number;
    Date.now = () => deadline - 2_000 + lateMs;
    try {
      injection?.func(...(injection.args ?? []));
    } finally {
      Date.now = realNow;
    }
  };
  run(dispatch, 500);
  run(unmark, 500);
  assert.equal(events.length, 1);
  assert.ok(removed.includes('kaito.proofArmed'));
  events.length = 0;
  removed.length = 0;
  run(dispatch, 2_500);
  run(unmark, 2_500);
  assert.deepEqual(events, []);
  assert.deepEqual(removed, []);
});

