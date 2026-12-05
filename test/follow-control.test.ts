import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const FOLLOW_CONTROL = 'follow-control';
const STUBS: Record<string, string> = {
  '@/signal/dom/selectors': `export const SIGNAL_DOM_SELECTORS = { FOLLOW_CONTROL: '${FOLLOW_CONTROL}' }; export const SIGNAL_DOM_ATTRS = {};`,
  './dom/selectors': `export const SIGNAL_DOM_SELECTORS = { FOLLOW_CONTROL: '${FOLLOW_CONTROL}' }; export const SIGNAL_DOM_ATTRS = {};`,
  './dom-helpers': `export const ARTICLE_SELECTOR = 'article'; export const isPromotedArticle = () => false;`,
  '@/signal/dom/adapter': `export const getArticleTweetId = () => null;`,
  '@/signal/twitter-id-map': `export const twitterIdMap = { resolveAsync: async (h) => globalThis.__ids?.[h.toLowerCase()] ?? null };`,
  './logger': `export const createLogger = () => ({ log() {}, error() {}, warn() {} });`,
};

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier in STUBS) return { url: `stub:${specifier}`, shortCircuit: true };
    if (specifier.startsWith('@/')) {
      return nextResolve(new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href, context);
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
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  matches(selector: string): boolean {
    return selector === FOLLOW_CONTROL;
  }
  closest(selector: string): FakeControl | null {
    return selector === FOLLOW_CONTROL ? this : null;
  }
  getBoundingClientRect() {
    return { top: 0, height: 0 };
  }
}

let clock = 0;
let frames: Array<() => void> = [];
Object.assign(globalThis, {
  requestAnimationFrame: (cb: () => void) => frames.push(cb),
  window: { innerWidth: 1000, innerHeight: 800, scrollY: 0 },
  location: { href: 'https://x.com/home' },
});
performance.now = () => clock;
const runFrame = () => {
  const due = frames;
  frames = [];
  for (const cb of due) cb();
};

const { readFollowState, isFollowControlFor } = await import('../src/signal/dom/follow-control.ts');
const { FollowTracker } = await import('../src/behavior/follow-tracker.ts');

test('legacy and xweb follow buttons read the same state', () => {
  const legacy = new FakeControl({ 'data-testid': '42-unfollow', 'aria-label': 'Following @Alice' });
  const xweb = new FakeControl({ 'aria-label': 'Following @Alice', 'aria-haspopup': 'dialog' });
  assert.deepEqual(readFollowState(legacy as never), { targetTwitterId: '42', targetHandle: 'Alice', state: 'unfollow' });
  assert.deepEqual(readFollowState(xweb as never), { targetTwitterId: null, targetHandle: 'Alice', state: 'unfollow' });
  assert.equal(readFollowState(new FakeControl({ 'aria-label': 'Follow @alice' }) as never)?.state, 'follow');
});

test('a button is matched by id on legacy and by handle, case-insensitively, on xweb', () => {
  const legacy = readFollowState(new FakeControl({ 'data-testid': '42-follow' }) as never)!;
  const xweb = readFollowState(new FakeControl({ 'aria-label': 'Follow @Alice' }) as never)!;
  assert.equal(isFollowControlFor(legacy, '42', null), true);
  assert.equal(isFollowControlFor(legacy, '43', 'alice'), false);
  assert.equal(isFollowControlFor(xweb, '42', 'alice'), true);
  assert.equal(isFollowControlFor(xweb, '42', 'bob'), false);
  assert.equal(isFollowControlFor(xweb, '42', null), false);
});

function harness() {
  let listener: ((event: unknown) => void) | undefined;
  let dialogOpen = false;
  const doc = {
    addEventListener: (_: string, fn: (event: unknown) => void) => {
      listener = fn;
    },
    removeEventListener: () => {},
    querySelector: () => (dialogOpen ? {} : null),
  };
  const behavior: Array<{ kind: string; payload: unknown }> = [];
  const attention: Array<{ type: string }> = [];
  const tracker = new FollowTracker(
    doc as never,
    () => ({}) as never,
    (event) => behavior.push(event as never),
    (event) => attention.push(event as never),
  );
  tracker.start();
  return {
    click: (control: FakeControl) => listener!({ target: control }),
    setDialog: (open: boolean) => {
      dialogOpen = open;
    },
    behavior,
    attention,
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

for (const [client, attrs, flip] of [
  ['legacy', { 'data-testid': '42-follow', 'aria-label': 'Follow @Alice' }, (c: FakeControl) => c.setAttribute('data-testid', '42-unfollow')],
  ['xweb', { 'aria-label': 'Follow @Alice' }, (c: FakeControl) => {
    c.setAttribute('aria-label', 'Following @Alice');
    c.setAttribute('aria-haspopup', 'dialog');
  }],
] as const) {
  test(`${client}: a follow that flipped while frames were paused is still recorded`, async () => {
    (globalThis as { __ids?: Record<string, string> }).__ids = { alice: '42' };
    clock = 0;
    frames = [];
    const h = harness();
    const control = new FakeControl(attrs);
    h.click(control);
    flip(control);
    clock = 5_000;
    runFrame();
    await settle();
    assert.deepEqual(h.behavior.map((e) => e.kind), ['follow']);
    assert.deepEqual(h.attention.map((e) => e.type), ['follow']);
  });

  test(`${client}: a click that never flips stops watching after the window`, async () => {
    clock = 0;
    frames = [];
    const h = harness();
    h.click(new FakeControl(attrs));
    clock = 5_000;
    runFrame();
    await settle();
    assert.equal(frames.length, 0);
    assert.deepEqual(h.behavior, []);
  });
}

test('an unfollow confirmed late in its dialog is still recorded', async () => {
  (globalThis as { __ids?: Record<string, string> }).__ids = { alice: '42' };
  clock = 0;
  frames = [];
  const h = harness();
  const control = new FakeControl({ 'aria-label': 'Following @Alice', 'aria-haspopup': 'dialog' });
  h.click(control);
  h.setDialog(true);
  for (clock = 100; clock <= 10_000; clock += 100) runFrame();
  h.setDialog(false);
  control.setAttribute('aria-label', 'Follow @Alice');
  control.removeAttribute('aria-haspopup');
  runFrame();
  await settle();
  assert.deepEqual(h.behavior.map((e) => e.kind), ['unfollow']);
});

test('a flip first seen long after the click is not credited to it', async () => {
  clock = 0;
  frames = [];
  const h = harness();
  const control = new FakeControl({ 'aria-label': 'Following @Alice', 'aria-haspopup': 'dialog' });
  h.click(control);
  control.setAttribute('aria-label', 'Follow @Alice');
  control.removeAttribute('aria-haspopup');
  clock = 60_000;
  runFrame();
  await settle();
  assert.deepEqual(h.behavior, []);
});
