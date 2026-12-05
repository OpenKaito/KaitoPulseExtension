import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const STUBS: Record<string, string> = {
  './selectors': `export const SIGNAL_DOM_SELECTORS = { FOLLOW_CONTROL: 'follow-control', AVATAR: 'avatar' }; export const SIGNAL_DOM_ATTRS = {};`,
  './queries': `export const canonicalAvatarRoot = (e) => e; export const classifyAddedNodes = () => ({}); export const findPrimaryAvatarRoot = () => null; export const surfaceForAvatarHost = () => null;`,
  '../identity': `export * from '${new URL('../src/signal/identity.ts', import.meta.url).href}';`,
  './twitter-id-map': `export const twitterIdMap = { resolveAsync: async (h) => ({ '12345': '987654321' })[h] ?? null };`,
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

const { resolveTwitterId } = await import('../src/signal/identity.ts');
const { getContainerUserId } = await import('../src/signal/dom/adapter.ts');

function container(followTestId: string | null, handle: string) {
  const avatar = {
    getAttribute: (name: string) => (name === 'data-testid' ? `UserAvatar-Container-${handle}` : null),
    matches: () => false,
    querySelector: () => null,
  };
  const follow = followTestId ? { getAttribute: (name: string) => (name === 'data-testid' ? followTestId : null) } : null;
  return {
    querySelector: (sel: string) => (sel === 'follow-control' ? follow : sel === 'avatar' ? avatar : null),
  } as never;
}

test('a numeric id read from a legacy follow button is used as is', async () => {
  const hint = getContainerUserId(container('42-follow', 'someone'));
  assert.equal(await resolveTwitterId('someone', hint), '42');
});

test('an all-digit handle with no follow button id resolves through the handle map', async () => {
  const hint = getContainerUserId(container(null, '12345'));
  assert.equal(await resolveTwitterId('12345', hint), '987654321');
});
