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

Object.assign(globalThis, {
  chrome: { tabs: { onRemoved: { addListener() {} }, onUpdated: { addListener() {} } }, storage: { local: {} } },
});

type Tracker = {
  tick(now: number): void;
  sample(debug: unknown, now: number): void;
  kind(now: number): string;
  stalledMessage(now: number): string;
  evidence(now: number): string;
};

const { formatAlgorithmDebug, normalizeAlgorithmDebug, createEngineProgressTracker } = (await import(
  '../src/background/primus-adapter.ts'
)) as unknown as {
  formatAlgorithmDebug: (debug: unknown) => string | undefined;
  normalizeAlgorithmDebug: (raw: unknown) => unknown;
  createEngineProgressTracker: (startedAt: number) => Tracker;
};

const snap = (at: number, offlineElapsed: number, online = 'RUNNING') => ({
  at,
  details: {
    initialization: { statusDescription: 'DONE', elapsed: 1 },
    offline: { statusDescription: 'RUNNING', elapsed: offlineElapsed },
    online: { statusDescription: online, elapsed: 2 },
  },
});

function drive(tracker: Tracker, from: number, to: number, sampleAt: (t: number) => unknown) {
  for (let t = from; t <= to; t += 3_000) {
    tracker.tick(t);
    tracker.sample(sampleAt(t), t);
  }
}

test('no debug / no details → undefined', () => {
  assert.equal(formatAlgorithmDebug(undefined), undefined);
  assert.equal(formatAlgorithmDebug({}), undefined);
  assert.equal(formatAlgorithmDebug({ details: {} }), undefined);
});

test('offline RUNNING carries the 00014 boundary (phase + elapsed)', () => {
  // offline is the MPC proof-generation phase; RUNNING at ~128s is exactly a 00014.
  assert.equal(
    formatAlgorithmDebug({ details: { offline: { statusDescription: 'RUNNING', elapsed: 128 } } }),
    'algo=offline:RUNNING/128s',
  );
});

test('all three phases render in order', () => {
  assert.equal(
    formatAlgorithmDebug({
      details: {
        initialization: { statusDescription: 'DONE', elapsed: 1 },
        offline: { statusDescription: 'RUNNING', elapsed: 128 },
        online: { statusDescription: 'DONE', elapsed: 2 },
      },
    }),
    'algo=init:DONE/1s offline:RUNNING/128s online:DONE/2s',
  );
});

test('elapsed as a string is parsed and rounded; missing elapsed is omitted', () => {
  assert.equal(
    formatAlgorithmDebug({ details: { offline: { statusDescription: 'RUNNING', elapsed: '127.6' } } }),
    'algo=offline:RUNNING/128s',
  );
  assert.equal(
    formatAlgorithmDebug({ details: { online: { statusDescription: 'DONE' } } }),
    'algo=online:DONE',
  );
});

test('statusDescription is sanitized so it cannot break the diagnostics delimiters', () => {
  assert.equal(
    formatAlgorithmDebug({ details: { offline: { statusDescription: 'run | plain {x}', elapsed: 5 } } }),
    'algo=offline:run_plain_x_/5s',
  );
});

test('the phases Primus stores inside its getAttestationResult response are read', () => {
  const stored = {
    at: 1_000,
    resMethodName: 'getAttestationResult',
    hasResponse: true,
    response: JSON.stringify({
      retcode: '1',
      details: {
        initialization: { statusDescription: 'DONE', elapsed: '0' },
        offline: { statusDescription: 'RUNNING', elapsed: '131' },
        online: { statusDescription: 'DONE', elapsed: '3' },
      },
    }),
  };
  assert.equal(
    formatAlgorithmDebug(normalizeAlgorithmDebug(stored)),
    'algo=init:DONE/0s offline:RUNNING/131s online:DONE/3s',
  );
  assert.deepEqual(normalizeAlgorithmDebug({ at: 5, response: 'not json' }), { at: 5 });
  assert.equal(formatAlgorithmDebug(normalizeAlgorithmDebug({ at: 5, response: '{}' })), undefined);
});

test('rereading the same stored snapshot is not a new sample (engine stopped writing)', () => {
  const tr = createEngineProgressTracker(0);
  drive(tr, 3_000, 30_000, (t) => snap(Math.min(t, 30_000), Math.round(Math.min(t, 30_000) / 1000)));
  drive(tr, 33_000, 246_000, () => snap(30_000, 30));
  assert.equal(tr.kind(246_000), 'not_reporting');
  const message = tr.stalledMessage(246_000);
  assert.match(message, /^proof_engine_stalled: Proof generation stopped reporting progress/);
  assert.match(message, /offline running at 30s, online running/);
  assert.match(message, /watch=246s sample_age=216s change_age=216s tick_gap=3s samples=10$/);
});

test('fresh replies with frozen counters are no_progress, not not_reporting', () => {
  const tr = createEngineProgressTracker(0);
  drive(tr, 3_000, 246_000, (t) => snap(t, t < 62_000 ? Math.round(t / 1000) : 62));
  assert.equal(tr.kind(246_000), 'no_progress');
  assert.match(tr.stalledMessage(246_000), /reports no progress .* sample_age=0s change_age=183s/);
});

test('advancing counters past the limit are reported as still running', () => {
  const tr = createEngineProgressTracker(0);
  drive(tr, 3_000, 246_000, (t) => snap(t, Math.round(t / 1000), 'DONE'));
  assert.equal(tr.kind(246_000), 'advancing');
  assert.match(
    tr.stalledMessage(246_000),
    /still running past the offline limit \(last Primus sample: offline running at 246s, online done\)/,
  );
});

test('no samples at all', () => {
  const tr = createEngineProgressTracker(0);
  drive(tr, 3_000, 240_000, () => undefined);
  assert.equal(tr.kind(240_000), 'no_samples');
  assert.match(tr.evidence(240_000), /sample_age=none change_age=none tick_gap=3s samples=0/);
});

test('a long worker pause is visible as the max tick gap even after progress resumes', () => {
  const tr = createEngineProgressTracker(0);
  drive(tr, 3_000, 30_000, (t) => snap(t, Math.round(t / 1000)));
  drive(tr, 120_000, 150_000, (t) => snap(t, Math.round(t / 1000)));
  assert.equal(tr.kind(150_000), 'advancing');
  assert.match(tr.evidence(150_000), /tick_gap=90s/);
});

test('a ticking worker with stale samples is told apart from a suspended worker', () => {
  const ticking = createEngineProgressTracker(0);
  drive(ticking, 3_000, 35_000, (t) => snap(Math.min(t, 35_000), 35));
  drive(ticking, 36_000, 246_000, () => snap(33_000, 35));
  assert.match(ticking.evidence(246_000), /tick_gap=3s/);
  assert.equal(ticking.kind(246_000), 'not_reporting');

  const suspended = createEngineProgressTracker(0);
  drive(suspended, 3_000, 33_000, (t) => snap(t, Math.round(t / 1000)));
  assert.match(suspended.evidence(248_000), /tick_gap=215s/);
});

test('a read that resolves late is aged by the row write time, not the read time', () => {
  const tr = createEngineProgressTracker(0);
  for (let t = 3_000; t <= 243_000; t += 3_000) tr.tick(t);
  tr.sample(snap(6_000, 6, 'DONE'), 243_000);
  assert.equal(tr.kind(243_000), 'not_reporting');
  assert.match(tr.evidence(243_000), /sample_age=237s change_age=237s tick_gap=3s samples=1/);
  tr.sample(snap(5_000, 5), 244_000);
  assert.match(tr.evidence(244_000), /samples=1/);
});

test('free-text phase status never reaches the message', () => {
  const tr = createEngineProgressTracker(0);
  tr.sample(
    {
      at: 3_000,
      details: {
        offline: { statusDescription: 'RUNNING', elapsed: 3 },
        online: { statusDescription: '00014: sign_in_required', elapsed: 1 },
      },
    },
    3_000,
  );
  const message = tr.stalledMessage(246_000);
  assert.match(message, /offline running at 3s, online other\)/);
  assert.doesNotMatch(message, /00014|sign_in/);
});

test('malformed fields do not throw and missing elapsed is not invented', () => {
  const tr = createEngineProgressTracker(0);
  const weird = { toString: null } as unknown;
  assert.doesNotThrow(() =>
    tr.sample(
      {
        at: 3_000,
        details: {
          initialization: { statusDescription: weird, elapsed: weird },
          offline: { statusDescription: 'RUNNING' },
        },
      },
      3_000,
    ),
  );
  assert.match(tr.stalledMessage(246_000), /\(last Primus sample: offline running\) watch=246s/);
});

test('engine instance switches and request ids are counted when the snapshot carries them', () => {
  const tr = createEngineProgressTracker(0);
  tr.sample({ ...snap(3_000, 3), instance: 'oabc123', requestid: 'r1' }, 3_000);
  tr.sample({ ...snap(6_000, 6), instance: 'oabc123', requestid: 'r1' }, 6_000);
  tr.sample({ ...snap(9_000, 1), instance: 'oxyz789', requestid: 'r2' }, 9_000);
  tr.sample({ ...snap(12_000, 1), instance: 'oxyz789', requestid: 'r2' }, 12_000);
  assert.match(tr.evidence(12_000), / engine_switches=1 reqs=2$/);
  const plain = createEngineProgressTracker(0);
  plain.sample(snap(3_000, 3), 3_000);
  assert.doesNotMatch(plain.evidence(3_000), /engine_switches=|reqs=/);
});

test('normalize keeps the request id and engine instance', () => {
  assert.deepEqual(normalizeAlgorithmDebug({ at: 5, requestid: 'r1', instance: 'oabc', response: '{}' }), {
    at: 5,
    requestid: 'r1',
    instance: 'oabc',
  });
});

test('stall and timeout evidence never looks like a Primus code', () => {
  const tr = createEngineProgressTracker(0);
  drive(tr, 3_000, 390_000, (t) => ({ ...snap(t, 35), instance: 'o1234567890ab' }));
  for (const text of [tr.stalledMessage(390_000), `primus_attestation_total_timeout ${tr.evidence(390_000)}`]) {
    assert.doesNotMatch(text, /\b\d{5}\b/);
    assert.doesNotMatch(text, /\b00014\b|login|upstream_|sign_in|session/);
  }
  assert.match(tr.stalledMessage(390_000), /^proof_engine_stalled: /);
});

test('an out-of-order older row neither counts nor resets the stamp', () => {
  const tr = createEngineProgressTracker(0);
  tr.sample(snap(6_000, 6), 6_000);
  tr.sample(snap(5_000, 5), 7_000);
  tr.sample(snap(6_000, 6), 8_000);
  assert.match(tr.evidence(8_000), /samples=1$/);
});

test('running_pause is a known phase label', () => {
  const tr = createEngineProgressTracker(0);
  tr.sample(
    { at: 3_000, details: { offline: { statusDescription: 'RUNNING_PAUSE', elapsed: 3 } } },
    3_000,
  );
  assert.match(tr.stalledMessage(3_000), /offline running_pause at 3s/);
});

test('engine instance text never reaches the evidence', () => {
  const tr = createEngineProgressTracker(0);
  tr.sample({ ...snap(3_000, 3), instance: 'session-revoked' }, 3_000);
  tr.sample({ ...snap(6_000, 6), instance: 'alice@example.com' }, 6_000);
  const text = tr.evidence(6_000);
  assert.doesNotMatch(text, /session|revoked|alice|example/);
  assert.match(text, /engine_switches=1$/);
});

test('a blank elapsed string is not rendered as 0s', () => {
  const tr = createEngineProgressTracker(0);
  tr.sample({ at: 3_000, details: { offline: { statusDescription: 'RUNNING', elapsed: '  ' } } }, 3_000);
  assert.match(tr.stalledMessage(3_000), /offline running\) watch=/);
});
