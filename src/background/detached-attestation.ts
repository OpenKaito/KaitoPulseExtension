import type { Attestation } from '@/shared/contracts';

export const DETACHED_ATTESTATION_KEY = 'kaitoDetachedAttestation';
export const ATTESTATION_OUTCOMES_KEY = 'kaitoAttestationOutcomes';
const SDK_BEGIN_ATTEST_KEY = 'padoZKAttestationJSSDKBeginAttest';
const ACTIVE_REQUEST_KEY = 'activeRequestAttestation';
const CURRENT_REQUEST_KEY = 'kaitoCurrentAttestationRequestid';
const MAX_REPLACEMENT_HOPS = 3;
const REGISTRATION_GRACE_MS = 5_000;
const STORAGE_RECHECK_MS = 500;

const DETACH_NOTICE_WAIT_MS = 3_000;
const USER_CANCEL_CODE = '00004';
const FAILURE_SETTLE_MS = 2_000;

export class DetachedAttestationError extends Error {
  readonly detached = true;
  tabDetached = false;
}

export function isTabDetachedError(error: unknown): boolean {
  return error instanceof DetachedAttestationError && error.tabDetached;
}

export function isDetachedAttestationError(error: unknown): boolean {
  return error instanceof DetachedAttestationError;
}

export interface DetachedWaitOptions {
  isCanceled?: () => boolean;
  onDetached?: () => void;
  expectedKaitoRequestId?: string;
  sdkVersion?: string;
}

export interface DetachedOutcome {
  requestid?: string;
  kaitoRequestId?: string;
  name?: string;
  pending?: boolean;
  transient?: boolean;
  params?: { result?: boolean; data?: unknown; errorData?: unknown };
}

interface DetachedMarker {
  requestid?: string;
  kaitoRequestId?: string;
}

export async function consumeRunOutcome(
  kaitoRequestId: string | undefined,
  stillLive: () => boolean = () => true,
): Promise<void> {
  if (!kaitoRequestId) return;
  const stored = await chrome.storage.local.get(ATTESTATION_OUTCOMES_KEY).catch(() => ({}));
  const outcomes = (stored as Record<string, unknown>)[ATTESTATION_OUTCOMES_KEY] as
    | Record<string, DetachedOutcome>
    | undefined;
  if (!outcomes) return;
  const kept = Object.fromEntries(
    Object.entries(outcomes).filter(([, entry]) => entry?.kaitoRequestId !== kaitoRequestId),
  );
  if (Object.keys(kept).length === Object.keys(outcomes).length) return;
  if (!stillLive()) return;
  await chrome.storage.local.set({ [ATTESTATION_OUTCOMES_KEY]: kept }).catch(() => undefined);
}

export async function clearDetachedMarker(): Promise<void> {
  await chrome.storage.local.remove(DETACHED_ATTESTATION_KEY).catch(() => undefined);
}

async function retireDetachedMarker(requestid: string): Promise<void> {
  const stored = await chrome.storage.local.get(DETACHED_ATTESTATION_KEY).catch(() => undefined);
  const marker = stored?.[DETACHED_ATTESTATION_KEY] as DetachedMarker | undefined;
  if (!marker || typeof marker !== 'object' || marker.requestid !== requestid) return;
  await chrome.storage.local
    .set({ [DETACHED_ATTESTATION_KEY]: { ...marker, done: true } })
    .catch(() => undefined);
}

export function formatPrimusErrorData(fallback: string, errorData: unknown): string {
  if (!errorData || typeof errorData !== 'object') return fallback;
  const value = errorData as Record<string, unknown>;
  const code = typeof value.code === 'string' ? value.code : '';
  const detail =
    (typeof value.data === 'string' && value.data) ||
    (typeof value.desc === 'string' && value.desc) ||
    (typeof value.message === 'string' && value.message) ||
    '';
  const debug = JSON.stringify(errorData, (_key, jsonValue) =>
    typeof jsonValue === 'bigint' ? jsonValue.toString() : jsonValue,
  );
  return [code, detail, debug].filter(Boolean).join(': ') || fallback;
}

export function attestationFromDetachedOutcome(outcome: DetachedOutcome): Attestation {
  const params = outcome.params;
  if (params?.result) {
    if (!params.data || typeof params.data !== 'object') {
      throw new DetachedAttestationError('attestation_missing_result');
    }
    return params.data as Attestation;
  }
  const code = (params?.errorData as { code?: unknown } | undefined)?.code;
  if (code === USER_CANCEL_CODE) {
    throw new DetachedAttestationError('verification_interrupted: verifier tab was closed');
  }
  const fallback =
    outcome.name === 'getAttestationRes' ? 'primus_attestation_failed' : 'primus_start_failed';
  throw new DetachedAttestationError(formatPrimusErrorData(fallback, params?.errorData));
}

export function isBusyAlgorithmReply(outcome: DetachedOutcome | undefined): boolean {
  if (!outcome || outcome.params?.result) return false;
  return /can not re-run online/i.test(JSON.stringify(outcome.params ?? {}));
}

export function activeAttestingRequest(active: unknown): string | undefined {
  try {
    const requestid = JSON.parse(String(active ?? '')).requestid;
    return typeof requestid === 'string' && requestid.length > 0 ? requestid : undefined;
  } catch {
    return undefined;
  }
}

export function hasLiveAttestingJob(
  active: unknown,
  outcomes: Record<string, DetachedOutcome> | undefined,
  kaitoRequestId: string | undefined,
): boolean {
  const requestid = activeAttestingRequest(active);
  return Boolean(requestid) && isRegisteredIn(outcomes, requestid as string, kaitoRequestId);
}

export function isIgnorableBusyReply(
  outcome: DetachedOutcome | undefined,
  liveJob: boolean,
): boolean {
  return liveJob && isBusyAlgorithmReply(outcome);
}

function isRegisteredIn(
  outcomes: Record<string, DetachedOutcome> | undefined,
  requestid: string,
  kaitoRequestId: string | undefined,
): boolean {
  if (!kaitoRequestId) return false;
  return Object.values(outcomes ?? {}).some(
    (entry) => entry?.requestid === requestid && entry.kaitoRequestId === kaitoRequestId,
  );
}

function matchesRun(entry: DetachedMarker | undefined, expectedKaitoRequestId?: string): boolean {
  if (!entry || typeof entry !== 'object') return false;
  return !expectedKaitoRequestId || entry.kaitoRequestId === expectedKaitoRequestId;
}

export function findRunOutcome(
  outcomes: Record<string, DetachedOutcome> | undefined,
  expectedKaitoRequestId: string | undefined,
  requestid?: string,
): DetachedOutcome | undefined {
  if (!outcomes || typeof outcomes !== 'object') return undefined;
  return Object.values(outcomes).find(
    (entry) =>
      !entry.pending &&
      matchesRun(entry, expectedKaitoRequestId) &&
      (!requestid || entry.requestid === requestid),
  );
}

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([x], [y]) =>
            x < y ? -1 : x > y ? 1 : 0,
          ),
        )
      : typeof item === 'bigint'
        ? item.toString()
        : item,
  );
}

export async function isCurrentRunProof(
  attestation: unknown,
  kaitoRequestId: string,
): Promise<boolean> {
  const { outcomes, current } = await readDetachedState();
  if (!current || !isRegisteredIn(outcomes, current, kaitoRequestId)) return false;
  const recorded = findRunOutcome(outcomes, kaitoRequestId, current);
  return Boolean(
    recorded?.params?.result && canonical(recorded.params.data) === canonical(attestation),
  );
}

async function readDetachedState(): Promise<{
  detached: DetachedMarker | undefined;
  outcomes: Record<string, DetachedOutcome> | undefined;
  current: string | undefined;
  active: unknown;
  sdkMode: boolean;
}> {
  const stored = await chrome.storage.local.get([
    DETACHED_ATTESTATION_KEY,
    ATTESTATION_OUTCOMES_KEY,
    CURRENT_REQUEST_KEY,
    ACTIVE_REQUEST_KEY,
    SDK_BEGIN_ATTEST_KEY,
  ]);
  const current = stored[CURRENT_REQUEST_KEY];
  return {
    detached: stored[DETACHED_ATTESTATION_KEY] as DetachedMarker | undefined,
    outcomes: stored[ATTESTATION_OUTCOMES_KEY] as Record<string, DetachedOutcome> | undefined,
    current: typeof current === 'string' && current ? current : undefined,
    active: stored[ACTIVE_REQUEST_KEY],
    sdkMode: Boolean(stored[SDK_BEGIN_ATTEST_KEY]),
  };
}

function waitForStorage<T>(
  read: () => Promise<T | undefined>,
  timeoutMs: number,
  isCanceled?: () => boolean,
): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(cancelPoll);
      chrome.storage.onChanged.removeListener(onChanged);
      resolve(value);
    };
    const check = () => {
      void read().then((value) => {
        if (value !== undefined) finish(value);
      });
    };
    const onChanged = (_changes: unknown, area: string) => {
      if (area === 'local') check();
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    const cancelPoll = setInterval(() => {
      if (isCanceled?.()) finish(undefined);
      else check();
    }, STORAGE_RECHECK_MS);
    chrome.storage.onChanged.addListener(onChanged);
    check();
  });
}

export async function waitForDetachedAttestation(
  timeoutMs: number,
  options: DetachedWaitOptions = {},
): Promise<Attestation> {
  const { isCanceled, expectedKaitoRequestId } = options;
  const requestid = await waitForStorage(
    async () => {
      const { detached, outcomes } = await readDetachedState();
      const entry = matchesRun(detached, expectedKaitoRequestId)
        ? detached
        : findRunOutcome(outcomes, expectedKaitoRequestId);
      return typeof entry?.requestid === 'string' && entry.requestid ? entry.requestid : undefined;
    },
    DETACH_NOTICE_WAIT_MS,
    isCanceled,
  );
  if (!requestid) {
    throw new Error('verification_interrupted: verifier tab was closed');
  }
  options.onDetached?.();
  return awaitRecordedOutcome(requestid, timeoutMs, options, true);
}

async function awaitRecordedOutcome(
  requestid: string,
  timeoutMs: number,
  options: DetachedWaitOptions,
  alreadyDetached = false,
): Promise<Attestation> {
  let detachedSeen = alreadyDetached;
  try {
    return await waitRecordedOutcome(requestid, timeoutMs, options, () => {
      if (detachedSeen) return;
      detachedSeen = true;
      options.onDetached?.();
    });
  } catch (error) {
    if (detachedSeen && error instanceof DetachedAttestationError) error.tabDetached = true;
    throw error;
  }
}

type RecordedWake = { entry: DetachedOutcome } | { replacedBy: string } | { exhausted: true };

async function waitRecordedOutcome(
  requestid: string,
  timeoutMs: number,
  options: DetachedWaitOptions,
  noticeDetached: () => void,
  hops = 0,
): Promise<Attestation> {
  const { isCanceled, expectedKaitoRequestId } = options;
  let unregisteredSince: number | undefined;
  let unregisteredId: string | undefined;
  let unregisteredSeen = 0;
  const readOutcome = async (): Promise<RecordedWake | undefined> => {
    const { detached, outcomes, current, active, sdkMode } = await readDetachedState();
    if (detached?.requestid === requestid) noticeDetached();
    if (current && current !== requestid && expectedKaitoRequestId) {
      if (isRegisteredIn(outcomes, current, expectedKaitoRequestId)) {
        return hops < MAX_REPLACEMENT_HOPS ? { replacedBy: current } : { exhausted: true };
      }
      if (unregisteredId !== current) {
        unregisteredId = current;
        unregisteredSince = Date.now();
        unregisteredSeen += 1;
      }
      if (unregisteredSeen > MAX_REPLACEMENT_HOPS + 1) return { exhausted: true };
      if (
        unregisteredSince !== undefined &&
        Date.now() - unregisteredSince < REGISTRATION_GRACE_MS
      ) {
        return undefined;
      }
    } else {
      unregisteredSince = undefined;
      unregisteredId = undefined;
    }
    const liveJob = hasLiveAttestingJob(active, outcomes, expectedKaitoRequestId);
    const entry = findRunOutcome(outcomes, expectedKaitoRequestId, requestid);
    if (
      !sdkMode &&
      options.sdkVersion &&
      isRegisteredIn(outcomes, requestid, expectedKaitoRequestId) &&
      (!entry || entry.transient || isBusyAlgorithmReply(entry))
    ) {
      void restoreSdkMode(options.sdkVersion);
    }
    return entry && !entry.transient && !isIgnorableBusyReply(entry, liveJob)
      ? { entry }
      : undefined;
  };
  const follow = (wake: RecordedWake): Promise<Attestation> | undefined => {
    if ('replacedBy' in wake) {
      return waitRecordedOutcome(wake.replacedBy, timeoutMs, options, noticeDetached, hops + 1);
    }
    if ('exhausted' in wake) {
      return Promise.reject(
        new Error('primus_stale_reply: the run kept replacing its Primus request'),
      );
    }
    return undefined;
  };
  const wake =
    (await waitForStorage(readOutcome, timeoutMs, isCanceled)) ??
    (isCanceled?.() ? undefined : await readOutcome().catch(() => undefined));
  const followed = wake && follow(wake);
  if (followed) return followed;
  const outcome = wake && 'entry' in wake ? wake.entry : undefined;
  if (!outcome) {
    await retireDetachedMarker(requestid);
    if (isCanceled?.()) {
      throw new DetachedAttestationError('verification_interrupted: canceled by user');
    }
    throw new DetachedAttestationError(
      'primus_attestation_timeout: detached attestation did not finish',
    );
  }
  if (outcome.params?.result) {
    return attestationFromDetachedOutcome(outcome);
  }
  const settleRead = async (): Promise<RecordedWake | undefined> => {
    const next = await readOutcome();
    if (!next || 'entry' in next) return next?.entry.params?.result ? next : undefined;
    return next;
  };
  let settled = await waitForStorage(settleRead, FAILURE_SETTLE_MS, isCanceled);
  while (!settled && !isCanceled?.()) {
    const last = await readOutcome().catch(() => undefined);
    if (last && (!('entry' in last) || last.entry.params?.result)) {
      settled = last;
      break;
    }
    const remaining =
      unregisteredSince === undefined ? 0 : unregisteredSince + REGISTRATION_GRACE_MS - Date.now();
    if (remaining <= 0) break;
    settled = await waitForStorage(settleRead, remaining, isCanceled);
  }
  const followedAfterFailure = settled && follow(settled);
  if (followedAfterFailure) return followedAfterFailure;
  return attestationFromDetachedOutcome(settled && 'entry' in settled ? settled.entry : outcome);
}

export async function waitForAttestingRun(
  timeoutMs: number,
  options: DetachedWaitOptions,
  followed = false,
): Promise<Attestation | undefined> {
  const stored = await chrome.storage.local
    .get(['activeRequestAttestation', ATTESTATION_OUTCOMES_KEY, 'kaitoCurrentAttestationRequestid'])
    .catch(() => undefined);
  const currentRequestid = stored?.kaitoCurrentAttestationRequestid;
  if (options.expectedKaitoRequestId && typeof currentRequestid === 'string' && currentRequestid) {
    const done = findRunOutcome(
      stored?.[ATTESTATION_OUTCOMES_KEY] as Record<string, DetachedOutcome> | undefined,
      options.expectedKaitoRequestId,
      currentRequestid,
    );
    if (done?.params?.result) return attestationFromDetachedOutcome(done);
    const liveJob = hasLiveAttestingJob(
      stored?.activeRequestAttestation,
      stored?.[ATTESTATION_OUTCOMES_KEY] as Record<string, DetachedOutcome> | undefined,
      options.expectedKaitoRequestId,
    );
    if (done && !done.transient && !isIgnorableBusyReply(done, liveJob)) {
      return awaitFollowingReplacement(currentRequestid, timeoutMs, options, followed);
    }
  }
  let requestid: unknown;
  try {
    requestid = JSON.parse(String(stored?.activeRequestAttestation ?? '')).requestid;
  } catch {
    return undefined;
  }
  if (typeof requestid !== 'string' || !requestid) return undefined;
  const outcomes = stored?.[ATTESTATION_OUTCOMES_KEY] as
    | Record<string, DetachedOutcome>
    | undefined;
  const registered = Object.values(outcomes ?? {}).some(
    (entry) => entry?.requestid === requestid && matchesRun(entry, options.expectedKaitoRequestId),
  );
  if (!registered || !options.expectedKaitoRequestId) return undefined;
  const sdkMode = await chrome.storage.local.get(SDK_BEGIN_ATTEST_KEY).catch(() => undefined);
  if (!sdkMode?.[SDK_BEGIN_ATTEST_KEY] && options.sdkVersion) {
    await chrome.storage.local
      .set({ [SDK_BEGIN_ATTEST_KEY]: options.sdkVersion })
      .catch(() => undefined);
  }
  return awaitFollowingReplacement(requestid, timeoutMs, options, followed);
}

function isReplacementExhausted(error: unknown): boolean {
  return error instanceof Error && /^primus_stale_reply\b/.test(error.message);
}

async function isRegisteredForRun(
  requestid: string,
  kaitoRequestId: string | undefined,
): Promise<boolean> {
  if (!kaitoRequestId) return false;
  const stored = await chrome.storage.local.get(ATTESTATION_OUTCOMES_KEY).catch(() => undefined);
  const outcomes = stored?.[ATTESTATION_OUTCOMES_KEY] as
    | Record<string, DetachedOutcome>
    | undefined;
  return Object.values(outcomes ?? {}).some(
    (entry) => entry?.requestid === requestid && entry.kaitoRequestId === kaitoRequestId,
  );
}

async function awaitFollowingReplacement(
  requestid: string,
  timeoutMs: number,
  options: DetachedWaitOptions,
  followed: boolean,
): Promise<Attestation> {
  try {
    return await awaitRecordedOutcome(requestid, timeoutMs, options);
  } catch (error) {
    if (followed || isReplacementExhausted(error)) throw error;
    const now = await chrome.storage.local
      .get('kaitoCurrentAttestationRequestid')
      .catch(() => undefined);
    const next = now?.kaitoCurrentAttestationRequestid;
    if (typeof next !== 'string' || !next || next === requestid) throw error;
    if (await isRegisteredForRun(next, options.expectedKaitoRequestId)) {
      return awaitRecordedOutcome(next, timeoutMs, options);
    }
    const replacement = await waitForAttestingRun(timeoutMs, options, true);
    if (replacement === undefined) throw error;
    return replacement;
  }
}

async function restoreSdkMode(sdkVersion: string | undefined): Promise<void> {
  if (!sdkVersion) return;
  const sdkMode = await chrome.storage.local.get(SDK_BEGIN_ATTEST_KEY).catch(() => undefined);
  if (sdkMode?.[SDK_BEGIN_ATTEST_KEY]) return;
  await chrome.storage.local.set({ [SDK_BEGIN_ATTEST_KEY]: sdkVersion }).catch(() => undefined);
}

export async function awaitCurrentRunRequest(
  timeoutMs: number,
  options: DetachedWaitOptions,
): Promise<Attestation | undefined> {
  const expected = options.expectedKaitoRequestId;
  if (!expected) return undefined;
  let observed: string | undefined;
  let observedAt = 0;
  let observedCount = 0;
  const readOwned = async (): Promise<string | null | undefined> => {
    const state = await readDetachedState().catch(() => undefined);
    if (!state) return undefined;
    const { outcomes, current } = state;
    if (!current) return null;
    if (isRegisteredIn(outcomes, current, expected)) return current;
    if (observed !== current) {
      observed = current;
      observedAt = Date.now();
      observedCount += 1;
      if (observedCount > MAX_REPLACEMENT_HOPS + 1) return null;
    }
    return Date.now() - observedAt >= REGISTRATION_GRACE_MS ? null : undefined;
  };
  const owned = await waitForStorage(
    readOwned,
    REGISTRATION_GRACE_MS * (MAX_REPLACEMENT_HOPS + 1),
    options.isCanceled,
  );
  if (!owned) return undefined;
  const { outcomes } = await readDetachedState().catch(() => ({ outcomes: undefined }));
  const done = findRunOutcome(outcomes, expected, owned);
  if (!done || done.transient || isBusyAlgorithmReply(done)) {
    await restoreSdkMode(options.sdkVersion);
  }
  return awaitRecordedOutcome(owned, timeoutMs, options);
}
