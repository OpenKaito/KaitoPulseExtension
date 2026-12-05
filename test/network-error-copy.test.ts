import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const stub = (source: string) => ({
  url: `data:text/javascript,${encodeURIComponent(source)}`,
  shortCircuit: true,
});

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@/lib/env') return stub('export const ENV = {};');
    if (specifier === '@/shared/storage') {
      return stub(
        'const item = { getValue: async () => null, watch: () => () => {} }; export const meCacheItem = item, sessionItem = item, verifySnapshotItem = item;',
      );
    }
    if (specifier === './catalog') {
      return stub(
        'export const buildTasks = () => [], statusFor = () => undefined, statusEquals = () => true;',
      );
    }
    if (specifier === './messaging')
      return stub('export const sendVerifyMessage = async () => undefined;');
    if (specifier.startsWith('@/')) {
      return nextResolve(new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href, context);
    }
    return nextResolve(specifier, context);
  },
});

const { errorDescription } = await import('../src/verify/controller.ts');
const { isPrimusConnectivityFailure } = await import('../src/shared/primus-connectivity.ts');

test('only failures reaching Primus itself tell the user to check their VPN or network', () => {
  for (const message of [
    'primus_unreachable: api.padolabs.org,api2.padolabs.org failed to connect',
    'primus_identity_initialization_failed: no_identity attempts=3 last=fetch_error=TypeError',
    '10003: {"retdesc":"10003:run_client do_offline exception: [PrimusServerNetworkError]connect to pado error"}',
    '0: {"retdesc":"10004:run_client do_online exception: [TlsNetworkError]connect to proxy error"}',
  ]) {
    assert.equal(isPrimusConnectivityFailure(message), true, message);
    assert.match(errorDescription('network_error', 'X', message), /can't reach Primus/);
  }
  for (const message of [
    'POST /api/v1/extension/proof/submit 503: upstream_unavailable',
    'primus_identity_initialization_failed: no_identity attempts=3 last=http=500 rc=1',
    undefined,
  ]) {
    assert.equal(isPrimusConnectivityFailure(message), false, String(message));
    assert.match(errorDescription('network_error', 'X', message), /^A network problem interrupted/);
  }
});
