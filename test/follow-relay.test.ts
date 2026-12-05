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
    querySelectorAll: (sel: string) => (sel === FOLLOW_CONTROL ? controls.filter((c) => c.isConnected) : []),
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

test('a follow seen just before the watch limit is still confirmed', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'data-testid': '55-follow' });
    controls = [control];
    await request('55');
    for (let t = 0; t < 58; t++) mock.timers.tick(1_000);
    control.setAttribute('data-testid', '55-unfollow');
    for (let t = 0; t < 3; t++) mock.timers.tick(1_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, ['55']);
  } finally {
    mock.timers.reset();
  }
});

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

test('a watch nobody acts on is released', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'aria-label': 'Follow @carol' });
    controls = [control];
    await request('77', 'carol');
    assert.equal(observers.some((o) => o.target === control), true);
    mock.timers.tick(60_000);
    assert.equal(observers.some((o) => o.target === control), false);
  } finally {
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

test('a button removed from the page before the settle wait ends is not confirmed', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'aria-label': 'Follow @erin' });
    controls = [control];
    await request('61', 'erin');
    control.setAttribute('aria-label', 'Following @erin');
    control.setAttribute('aria-haspopup', 'dialog');
    control.isConnected = false;
    mock.timers.tick(3_000);
    await Promise.resolve();
    assert.deepEqual(confirmed, []);
  } finally {
    mock.timers.reset();
  }
});

test('re-applying the same following state does not postpone the confirmation', async () => {
  confirmed.length = 0;
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const control = new FakeControl({ 'aria-label': 'Follow @frank' });
    controls = [control];
    await request('62', 'frank');
    control.setAttribute('aria-haspopup', 'dialog');
    control.setAttribute('aria-label', 'Following @frank');
    for (let t = 0; t < 4; t++) {
      mock.timers.tick(1_000);
      control.setAttribute('aria-label', 'Following @frank');
    }
    await Promise.resolve();
    assert.deepEqual(confirmed, ['62']);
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
