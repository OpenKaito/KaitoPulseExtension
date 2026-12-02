import type { Attestation } from '@/shared/contracts';

export const DETACHED_ATTESTATION_KEY = 'kaitoDetachedAttestation';
export const ATTESTATION_OUTCOMES_KEY = 'kaitoAttestationOutcomes';

const DETACH_NOTICE_WAIT_MS = 3_000;
const USER_CANCEL_CODE = '00004';
const FAILURE_SETTLE_MS = 2_000;

export class DetachedAttestationError extends Error {
  readonly detached = true;
}

export function isDetachedAttestationError(error: unknown): boolean {
  return error instanceof DetachedAttestationError;
}

export interface DetachedWaitOptions {
  isCanceled?: () => boolean;
  onDetached?: () => void;
  expectedKaitoRequestId?: string;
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

export async function consumeRunOutcome(kaitoRequestId: string | undefined): Promise<void> {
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
  await chrome.storage.local.set({ [ATTESTATION_OUTCOMES_KEY]: kept }).catch(() => undefined);
}

export async function clearDetachedMarker(): Promise<void> {
  await chrome.storage.local.remove(DETACHED_ATTESTATION_KEY).catch(() => undefined);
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

async function readDetachedState(): Promise<{
  detached: DetachedMarker | undefined;
  outcomes: Record<string, DetachedOutcome> | undefined;
}> {
  const stored = await chrome.storage.local.get([
    DETACHED_ATTESTATION_KEY,
    ATTESTATION_OUTCOMES_KEY,
  ]);
  return {
    detached: stored[DETACHED_ATTESTATION_KEY] as DetachedMarker | undefined,
    outcomes: stored[ATTESTATION_OUTCOMES_KEY] as Record<string, DetachedOutcome> | undefined,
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
    }, 500);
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
  return awaitRecordedOutcome(requestid, timeoutMs, options);
}

export async function findRunRequestid(
  kaitoRequestId: string | undefined,
): Promise<string | undefined> {
  if (!kaitoRequestId) return undefined;
  const { outcomes } = await readDetachedState();
  if (!outcomes || typeof outcomes !== 'object') return undefined;
  const entry = Object.values(outcomes).find((item) => item?.kaitoRequestId === kaitoRequestId);
  return typeof entry?.requestid === 'string' && entry.requestid ? entry.requestid : undefined;
}

async function awaitRecordedOutcome(
  requestid: string,
  timeoutMs: number,
  options: DetachedWaitOptions,
): Promise<Attestation> {
  const { isCanceled, expectedKaitoRequestId } = options;
  const outcome = await waitForStorage(
    async () => {
      const { outcomes } = await readDetachedState();
      const entry = findRunOutcome(outcomes, expectedKaitoRequestId, requestid);
      return entry && !entry.transient ? entry : undefined;
    },
    timeoutMs,
    isCanceled,
  );
  if (!outcome) {
    await clearDetachedMarker();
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
  const replacement = await waitForStorage(
    async () => {
      const { outcomes } = await readDetachedState();
      const entry = findRunOutcome(outcomes, expectedKaitoRequestId, requestid);
      return entry?.params?.result ? entry : undefined;
    },
    FAILURE_SETTLE_MS,
    isCanceled,
  );
  return attestationFromDetachedOutcome(replacement ?? outcome);
}

export async function waitForRunInFlight(
  timeoutMs: number,
  options: DetachedWaitOptions,
): Promise<Attestation | undefined> {
  const requestid = await findRunRequestid(options.expectedKaitoRequestId);
  if (!requestid) return undefined;
  return awaitRecordedOutcome(requestid, timeoutMs, options);
}
