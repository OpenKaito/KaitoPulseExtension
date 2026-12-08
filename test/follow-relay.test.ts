import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { mock, test } from 'node:test';

const FOLLOW_CONTROL = 'follow-control';
const STUBS: Record<string, string> = {
  './dom/selectors': `export const SIGNAL_DOM_SELECTORS = { FOLLOW_CONTROL: '${FOLLOW_CONTROL}' };`,
  './logger': `export const createLogger = () => ({ log() {}, error() {}, warn() {} });`,
  './twitter-id-map': `export const twitterIdMap = { resolve: (h) => globalThis.__known?.[h.toLowerCase()] ?? null };`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUBS) return { url: `stub:${specifier}`, shortCircuit: true };
    if (specifier.startsWith('./') && !specifier.endsWith('.ts')) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url.startsWith('stub:')) {
      return { format: 'module', source: STUBS[url.slice(5)], shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

class FakeControl {
  readonly attrs = new Map<string, string>();
  isConnected = true;
  constructor(attrs: Record<string, string>) {
    for (const [k, v] of Object.entries(attrs)) this.attrs.set(k, v);
  }
  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    for (const o of observers) if (o.target === this && o.filter.includes(name)) o.cb();
  }
}

const observers: Array<{ target: unknown; filter: string[]; cb: () => void }> = [];
let controls: FakeControl[] = [];
let runtimeListener: ((message: unknown, sender: unknown, reply: (r: unknown) => void) => boolean) | undefined;
const confirmed: string[] = [];

Object.assign(globalThis, {
  document: {
    querySelector(sel: string) {
      return this.querySelectorAll(sel)[0] ?? null;
    },
    querySelectorAll: (sel: string) => {
      const parts = sel.split(',').map((p) => p.trim());
      const ids = parts.map((p) => p.match(/^\[data-testid="([^"]+)"\]$/)?.[1]).filter(Boolean);
      const shared = parts.includes(FOLLOW_CONTROL) && !globalThis.__legacyOverrideHidden;
      return controls.filter(
        (c) => c.isConnected && (shared || ids.includes(c.getAttribute('data-testid') ?? '')),
      );
    },
  },
  MutationObserver: class {
    private readonly cb: () => void;
    constructor(cb: () => void) {
      this.cb = cb;
    }
    observe(target: unknown, opts: { attributeFilter: string[] }) {
      observers.push({ target, filter: opts.attributeFilter, cb: this.cb });
    }
    disconnect() {
      for (let i = observers.length - 1; i >= 0; i--) if (observers[i].cb === this.cb) observers.splice(i, 1);
    }
  },
  chrome: {
    runtime: {
      onMessage: {
        addListener: (fn: typeof runtimeListener) => {
          runtimeListener = fn;
        },
        removeListener: () => {},
      },
      sendMessage: async (message: { twitterId: string }) => {
        confirmed.push(message.twitterId);
      },
    },
  },
});

let clock = 0;
performance.now = () => clock;

const { followRelay } = await import('../src/signal/follow-relay.ts');
followRelay.start();

function request(twitterId: string, handle?: string): Promise<unknown> {
  return new Promise((resolve) => {
    runtimeListener!({ type: 'kaito:followFromRecommendation', twitterId, handle }, {}, resolve);
  });
}

test('xweb: an already-followed account is confirmed by its handle', async () => {
  confirmed.length = 0;
  controls = [
    new FakeControl({ 'aria-label': 'Follow @someone_else' }),
    new FakeControl({ 'aria-label': 'Following @Alice', 'aria-haspopup': 'dialog' }),
  ];
  assert.deepEqual(await request('42', 'alice'), { ok: true });
  assert.deepEqual(confirmed, ['42']);
});

test('legacy: an already-followed account is confirmed by its id', async () => {
  confirmed.length = 0;
  controls = [new FakeControl({ 'data-testid': '42-unfollow', 'aria-label': 'Following @Alice' })];
  assert.deepEqual(await request('42'), { ok: true });
  assert.deepEqual(confirmed, ['42']);
});

test("xweb: another account's button is never taken for the target", async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    controls = [new FakeControl({ 'aria-label': 'Following @bob', 'aria-haspopup': 'dialog' })];
    const done = request('42', 'alice');
    for (let i = 0; i < 60; i++) {
      clock += 100;
      mock.timers.tick(100);
      await Promise.resolve();
    }
    assert.deepEqual(await done, { ok: true });
    assert.deepEqual(confirmed, []);
  } finally {
    mock.timers.reset();
  }
});

test('xweb: a follow made after the page opened is confirmed once it settles', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'aria-label': 'Follow @Alice' });
    controls = [control];
    assert.deepEqual(await request('42', 'Alice'), { ok: true });
    assert.deepEqual(confirmed, []);
    control.setAttribute('aria-label', 'Following @Alice');
    control.setAttribute('aria-haspopup', 'dialog');
    mock.timers.tick(3_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, ['42']);
  } finally {
    mock.timers.reset();
  }
});

test('a watched button reused for another account is not confirmed', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const legacy = new FakeControl({ 'data-testid': '42-follow' });
    const xweb = new FakeControl({ 'aria-label': 'Follow @alice' });
    controls = [legacy];
    await request('42');
    legacy.setAttribute('data-testid', '99-unfollow');
    controls = [xweb];
    await request('43', 'alice');
    xweb.setAttribute('aria-label', 'Following @bob');
    xweb.setAttribute('aria-haspopup', 'dialog');
    mock.timers.tick(3_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, []);
  } finally {
    mock.timers.reset();
  }
});

test('xweb: a handle the page already maps to another id is not taken for the target', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  (globalThis as { __known?: Record<string, string> }).__known = { alice: '99' };
  try {
    controls = [new FakeControl({ 'aria-label': 'Following @Alice', 'aria-haspopup': 'dialog' })];
    const done = request('42', 'alice');
    for (let i = 0; i < 60; i++) {
      clock += 100;
      mock.timers.tick(100);
      await Promise.resolve();
    }
    assert.deepEqual(await done, { ok: true });
    assert.deepEqual(confirmed, []);
  } finally {
    (globalThis as { __known?: Record<string, string> }).__known = undefined;
    mock.timers.reset();
  }
});

test('xweb: a mapping learned during the settle wait is checked before confirming', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'aria-label': 'Follow @dave' });
    controls = [control];
    await request('42', 'dave');
    control.setAttribute('aria-label', 'Following @dave');
    control.setAttribute('aria-haspopup', 'dialog');
    (globalThis as { __known?: Record<string, string> }).__known = { dave: '99' };
    mock.timers.tick(3_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, []);
  } finally {
    (globalThis as { __known?: Record<string, string> }).__known = undefined;
    mock.timers.reset();
  }
});

test('legacy: a follow followed by navigating away within the settle wait is confirmed', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'data-testid': '64-follow' });
    controls = [control];
    await request('64');
    control.setAttribute('data-testid', '64-unfollow');
    mock.timers.tick(1_000);
    control.isConnected = false;
    controls = [];
    mock.timers.tick(2_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, ['64']);
  } finally {
    mock.timers.reset();
  }
});

test('legacy: a follow whose button is replaced by a new one for the same account is confirmed', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'data-testid': '63-follow' });
    controls = [control];
    await request('63');
    control.setAttribute('data-testid', '63-unfollow');
    mock.timers.tick(1_000);
    control.isConnected = false;
    controls = [new FakeControl({ 'data-testid': '63-unfollow' })];
    mock.timers.tick(2_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, ['63']);
  } finally {
    mock.timers.reset();
  }
});

test('legacy: a follow made after several minutes on the page is still confirmed', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'data-testid': '65-follow' });
    controls = [control];
    await request('65');
    for (let t = 0; t < 5 * 60; t++) mock.timers.tick(1_000);
    control.setAttribute('data-testid', '65-unfollow');
    for (let t = 0; t < 3; t++) mock.timers.tick(1_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, ['65']);
  } finally {
    mock.timers.reset();
  }
});

test('legacy: the id button is found even when the shared selector misses it', async () => {
  confirmed.length = 0;
  (globalThis as { __legacyOverrideHidden?: boolean }).__legacyOverrideHidden = true;
  try {
    mock.timers.enable({ apis: ['setTimeout'] });
    controls = [new FakeControl({ 'data-testid': '66-unfollow' })];
    const done = request('66');
    for (let i = 0; i < 60; i++) {
      clock += 100;
      mock.timers.tick(100);
      await Promise.resolve();
    }
    assert.deepEqual(await done, { ok: true });
    assert.deepEqual(confirmed, ['66']);
  } finally {
    (globalThis as { __legacyOverrideHidden?: boolean }).__legacyOverrideHidden = undefined;
    mock.timers.reset();
  }
});

test('legacy: a follow made long after the page opened is still confirmed', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'data-testid': '67-follow' });
    controls = [control];
    await request('67');
    for (let t = 0; t < 20 * 60; t++) mock.timers.tick(1_000);
    control.setAttribute('data-testid', '67-unfollow');
    for (let t = 0; t < 3; t++) mock.timers.tick(1_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, ['67']);
  } finally {
    mock.timers.reset();
  }
});

test('legacy: a follow undone during the settle wait is not confirmed', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'data-testid': '68-follow' });
    controls = [control];
    await request('68');
    control.setAttribute('data-testid', '68-unfollow');
    mock.timers.tick(2_000);
    control.setAttribute('data-testid', '68-unfollow');
    mock.timers.tick(2_000);
    control.setAttribute('data-testid', '68-follow');
    mock.timers.tick(5_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, []);
  } finally {
    mock.timers.reset();
  }
});

test('legacy: a label-only change after the flip does not postpone the confirmation', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'data-testid': '69-follow', 'aria-label': 'Follow @gina' });
    controls = [control];
    await request('69', 'gina');
    control.setAttribute('data-testid', '69-unfollow');
    mock.timers.tick(2_000);
    control.setAttribute('aria-label', 'Following @gina');
    mock.timers.tick(1_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, ['69']);
  } finally {
    mock.timers.reset();
  }
});

test('legacy: a watched button that loses its id is never judged by its label', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'data-testid': '70-follow', 'aria-label': 'Follow @hank' });
    controls = [control];
    await request('70', 'hank');
    control.attrs.delete('data-testid');
    control.setAttribute('aria-haspopup', 'dialog');
    control.setAttribute('aria-label', 'Following @hank');
    mock.timers.tick(5_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, []);
  } finally {
    mock.timers.reset();
  }
});

test('legacy: a button found by its id stays judged by its id even if it changes before the watch starts', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'data-testid': '71-follow', 'aria-label': 'Follow @ivy' });
    controls = [control];
    const done = request('71', 'ivy');
    control.attrs.delete('data-testid');
    control.attrs.set('aria-label', 'Following @ivy');
    control.attrs.set('aria-haspopup', 'dialog');
    await done;
    mock.timers.tick(5_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, []);
  } finally {
    mock.timers.reset();
  }
});
