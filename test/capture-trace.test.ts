import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createCaptureTrace,
  formatCaptureTrace,
  joinForFallback,
  targetLabel,
} from '../src/shared/capture-trace.ts';

const matches = (url: string, target: string) => new RegExp(`^${target}`).test(url);

const VARIATIONAL = [
  'https://omni\\.variational\\.io/api/points/summary(?:\\?.*)?$',
  'https://omni.variational.io/api/portfolio/timeseries\\?period=one_day&kaito_pf=1$',
  'https://omni.variational.io/api/referrals\\?limit=\\d+&offset=\\d+$',
];

test('labels keep the last two path segments of a target expression', () => {
  assert.deepEqual(VARIATIONAL.map(targetLabel), [
    'points/summary',
    'portfolio/timeseries',
    'api/referrals',
  ]);
});

test('a target nobody requested reads none, and a missing window is called out', () => {
  const trace = createCaptureTrace(VARIATIONAL, matches);
  trace.record('https://omni.variational.io/api/points/summary?kaito_pf=1', { status: 200, at: 1 });
  trace.record('https://omni.variational.io/api/points/summary', { status: 200, at: 2 });
  assert.equal(
    trace.describe(),
    'capture=0[points/summary]:200x2,1[portfolio/timeseries]:none,2[api/referrals]:none window=never',
  );
});

test('requests before the capture window are split out, statuses and errors are tallied', () => {
  const trace = createCaptureTrace(VARIATIONAL, matches);
  trace.record('https://omni.variational.io/api/points/summary', { status: 200, at: 10 });
  trace.openWindow(20);
  trace.openWindow(99);
  trace.record('https://omni.variational.io/api/points/summary?kaito_pf=1', { status: 403, at: 21 });
  trace.record('https://omni.variational.io/api/points/summary?kaito_pf=1', { status: 403, at: 22 });
  trace.record('https://omni.variational.io/api/portfolio/timeseries?period=one_day&kaito_pf=1', {
    error: 'net::ERR_BLOCKED_BY_CLIENT',
    at: 23,
  });
  assert.equal(
    trace.describe(),
    'capture=0[points/summary]:403x2(pre 200),1[portfolio/timeseries]:ERR_BLOCKED_BY_CLIENT,2[api/referrals]:none',
  );
});

test('only hits before the window still say the window never saw the target', () => {
  assert.equal(
    formatCaptureTrace([[{ status: 200, at: 1 }]], 5),
    'capture=0:none(pre 200)',
  );
});

test('the 256-char fallback keeps the diagnostics prefix and cuts the error instead', () => {
  const prefix = 'env=chrome/155 mac mobile=0 ext=1.0.4 | capture=0:none';
  const message = `00013: ${'x'.repeat(400)}`;
  const sent = joinForFallback(prefix, message, 256);
  assert.equal(sent.length, 256);
  assert.ok(sent.startsWith(`${prefix} | 00013: `));
  assert.equal(joinForFallback('', message, 256), message.slice(0, 256));
  assert.equal(joinForFallback('p'.repeat(300), message, 256), 'p'.repeat(256));
});

test('a signed-out Polymarket, Variational or Lighter page is recognised before Primus gives up', async () => {
  const { signedOutBeforeProof } = await import('../src/shared/capture-trace.ts');
  assert.equal(
    signedOutBeforeProof('polymarket_wallet', [
      { label: 'referral-partner', outcomes: ['401', '401'] },
      { label: 'referral-codes', outcomes: ['401', '401'] },
    ], undefined),
    'third_party_login_required',
  );
  assert.equal(
    signedOutBeforeProof('variational_portfolio', [
      { label: 'rewards/vip', outcomes: ['403', '403', '403'] },
      { label: 'points/history', outcomes: ['403', '403'] },
    ], undefined),
    'third_party_login_required',
  );
  assert.equal(
    signedOutBeforeProof('lighter_wallet', [
      { label: 'referral/userReferrals', outcomes: [] },
      { label: 'v1/accountLimits', outcomes: [] },
      { label: 'v1/account', outcomes: ['ERR_FAILED', 'ERR_FAILED', '400'] },
    ], undefined),
    'platform_account_not_found',
  );
});

test('any success, a single failing target, a lone failure, or another verifier never fails fast', async () => {
  const { signedOutBeforeProof } = await import('../src/shared/capture-trace.ts');
  assert.equal(
    signedOutBeforeProof(
      'variational_portfolio',
      [
        { label: 'rewards/vip', outcomes: ['401', '401', '401', '200'] },
        { label: 'points/history', outcomes: ['401', '401'] },
      ],
      undefined,
    ),
    undefined,
  );
  assert.equal(
    signedOutBeforeProof(
      'polymarket_wallet',
      [{ label: 'referral-partner', outcomes: ['401', '401', '401'] }],
      undefined,
    ),
    undefined,
  );
  assert.equal(
    signedOutBeforeProof(
      'polymarket_wallet',
      [
        { label: 'referral-partner', outcomes: ['401', '401'] },
        { label: 'referral-codes', outcomes: ['401'] },
      ],
      undefined,
    ),
    undefined,
  );
  assert.equal(
    signedOutBeforeProof(
      'polymarket_wallet',
      [
        { label: 'referral-partner', outcomes: ['401', '401'] },
        { label: 'referral-codes', outcomes: ['401', '401'] },
      ],
      { targets: { 'https://gamma-api.polymarket.com/referral-codes': { outcome: 'ok', at: 5 } } },
    ),
    undefined,
  );
  assert.equal(
    signedOutBeforeProof('lighter_wallet', [{ label: 'v1/account', outcomes: ['400'] }], undefined),
    undefined,
  );
  assert.equal(
    signedOutBeforeProof(
      'x_analytics_overview',
      [
        { label: 'graphql/.', outcomes: ['403', '403', '403'] },
        { label: 'other', outcomes: ['403', '403'] },
      ],
      undefined,
    ),
    undefined,
  );
});

test('mixed failures are not taken as signed out, and Lighter needs only failed account lookups', async () => {
  const { signedOutBeforeProof } = await import('../src/shared/capture-trace.ts');
  assert.equal(
    signedOutBeforeProof(
      'polymarket_wallet',
      [
        { label: 'referral-partner', outcomes: ['401', '401'] },
        { label: 'referral-codes', outcomes: ['500', '500'] },
      ],
      undefined,
    ),
    undefined,
  );
  assert.equal(
    signedOutBeforeProof(
      'lighter_wallet',
      [
        { label: 'v1/account', outcomes: ['400', '400'] },
        { label: 'v1/accountLimits', outcomes: ['401', '401'] },
      ],
      undefined,
    ),
    undefined,
  );
});

test('only responses inside the capture window and after generation started are counted', async () => {
  const { createCaptureTrace } = await import('../src/shared/capture-trace.ts');
  const trace = createCaptureTrace(['https://a.example/x'], (url, target) => url === target);
  trace.record('https://a.example/x', { status: 401, at: 10 });
  assert.deepEqual(trace.outcomesSince(0), [{ label: 'x', outcomes: [] }]);
  trace.openWindow(20);
  trace.record('https://a.example/x', { status: 401, at: 25 });
  trace.record('https://a.example/x', { status: 401, at: 30 });
  assert.deepEqual(trace.outcomesSince(0)[0].outcomes, ['401', '401']);
  assert.deepEqual(trace.outcomesSince(28)[0].outcomes, ['401']);
});

test('network failures alone on Lighter do not claim the wallet has no account', async () => {
  const { signedOutBeforeProof } = await import('../src/shared/capture-trace.ts');
  assert.equal(
    signedOutBeforeProof('lighter_wallet', [{ label: 'v1/account', outcomes: ['ERR_FAILED', 'ERR_FAILED'] }], undefined),
    undefined,
  );
  assert.equal(
    signedOutBeforeProof('lighter_wallet', [{ label: 'v1/account', outcomes: ['ERR_FAILED', '400'] }], undefined),
    'platform_account_not_found',
  );
});
