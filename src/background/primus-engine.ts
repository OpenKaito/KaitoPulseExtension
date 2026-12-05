import type { Attestation } from '@/shared/contracts';
import {
  ATTESTATION_OUTCOMES_KEY,
  attestationFromDetachedOutcome,
  DETACHED_ATTESTATION_KEY,
  findRunOutcome,
  hasLiveAttestingJob,
  isIgnorableBusyReply,
  type DetachedOutcome,
} from '@/background/detached-attestation';
import { dispatchToVendorListeners } from '@/background/vendor-listener-guard';

export const ENGINE_BUSY_KEY = 'kaitoPrimusEngineBusy';
let currentAttemptToken: string | undefined;
let lastAlgorithmReply: { at: number; response: unknown; requestid: unknown } | undefined;

export function noteAlgorithmReply(message: unknown): void {
  if (!message || typeof message !== 'object') return;
  const { resType, resMethodName, res, requestid } = message as {
    resType?: unknown;
    resMethodName?: unknown;
    res?: unknown;
    requestid?: unknown;
  };
  if (resType !== 'algorithm') return;
  if (resMethodName !== 'getAttestation' && resMethodName !== 'getAttestationResult') return;
  lastAlgorithmReply = { at: Date.now(), response: res ?? null, requestid: requestid ?? null };
}

export function lastAlgorithmReplySample(): unknown {
  return lastAlgorithmReply;
}
const ATTEMPT_SCOPED_MESSAGES = new Set([
  'initAttestation',
  'startAttestation',
  'getAttestationResultTimeout',
]);

export function beginAttestationAttempt(): string {
  currentAttemptToken = `${Date.now()}:${Math.random().toString(36).slice(2)}`;
  return currentAttemptToken;
}

export function endAttestationAttempt(token: string): void {
  if (currentAttemptToken === token) currentAttemptToken = undefined;
}

export function isStaleAttemptStart(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const { type, name, params } = message as {
    type?: unknown;
    name?: unknown;
    params?: { kaitoAttemptToken?: unknown };
  };
  if (type !== 'padoZKAttestationJSSDK' || typeof name !== 'string') return false;
  if (!ATTEMPT_SCOPED_MESSAGES.has(name)) return false;
  const token = params?.kaitoAttemptToken;
  return typeof token === 'string' && token !== currentAttemptToken;
}
const ACTIVE_REQUEST_KEY = 'activeRequestAttestation';
const CURRENT_REQUEST_KEY = 'kaitoCurrentAttestationRequestid';
const CANCELED_REQUEST_KEY = 'kaitoCanceledAttestationRequestid';
const DETACHED_POLL_SETTLE_MS = 1_200;

export function isPageTimeoutStop(message: unknown): boolean {
  if (!message || typeof message !== 'object') return false;
  const { type, name } = message as { type?: unknown; name?: unknown };
  return type === 'padoZKAttestationJSSDK' && name === 'getAttestationResultTimeout';
}

export async function forwardPageTimeoutStop(
  message: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<boolean> {
  const stored = await chrome.storage.local
    .get([ATTESTATION_OUTCOMES_KEY, CURRENT_REQUEST_KEY])
    .catch(() => undefined);
  const requestid = stored?.[CURRENT_REQUEST_KEY];
  const outcomes = stored?.[ATTESTATION_OUTCOMES_KEY] as
    | Record<string, DetachedOutcome>
    | undefined;
  const finished =
    typeof requestid === 'string' &&
    Boolean(requestid) &&
    Object.values(outcomes ?? {}).some(
      (entry) => entry?.requestid === requestid && entry.params?.result === true,
    );
  if (finished || isStaleAttemptStart(message)) return false;
  await dispatchToVendorListeners(message, sender);
  return true;
}

export async function markEngineBusy(kaitoRequestId: string | undefined): Promise<void> {
  await chrome.storage.local
    .set({ [ENGINE_BUSY_KEY]: { at: Date.now(), kaitoRequestId: kaitoRequestId ?? null } })
    .catch(() => undefined);
}

export async function clearEngineBusy(): Promise<void> {
  await chrome.storage.local.remove(ENGINE_BUSY_KEY).catch(() => undefined);
}

async function hasOffscreenDocument(): Promise<boolean> {
  const getContexts = chrome.runtime?.getContexts;
  if (typeof getContexts !== 'function') return true;
  try {
    const contexts = await getContexts({
      contextTypes: ['OFFSCREEN_DOCUMENT' as chrome.runtime.ContextType],
    });
    return contexts.length > 0;
  } catch {
    return true;
  }
}

export type EngineResetResult = 'closed' | 'absent' | 'still_running';

export async function resetPrimusEngine(
  stillLive: () => boolean = () => true,
): Promise<EngineResetResult> {
  const stored = await chrome.storage.local.get(DETACHED_ATTESTATION_KEY).catch(() => undefined);
  const detached = stored?.[DETACHED_ATTESTATION_KEY] as { done?: boolean } | undefined;
  if (detached && typeof detached === 'object' && stillLive()) {
    if (!detached.done) {
      await chrome.storage.local
        .set({ [DETACHED_ATTESTATION_KEY]: { ...detached, done: true } })
        .catch(() => undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, DETACHED_POLL_SETTLE_MS));
  }
  const current = await chrome.storage.local.get(CURRENT_REQUEST_KEY).catch(() => undefined);
  const requestid = current?.[CURRENT_REQUEST_KEY];
  if (!stillLive()) return 'still_running';
  if (typeof requestid === 'string' && requestid) {
    await chrome.storage.local.set({ [CANCELED_REQUEST_KEY]: requestid }).catch(() => undefined);
    if (!stillLive()) return 'still_running';
    await dispatchToVendorListeners({
      type: 'pageDecode',
      name: 'end',
      params: { requestid, result: 'warn' },
    }).catch(() => undefined);
  }
  let result: EngineResetResult = 'absent';
  const offscreen = chrome.offscreen;
  if (!stillLive()) return 'still_running';
  if (typeof offscreen?.closeDocument === 'function' && (await hasOffscreenDocument())) {
    if (!stillLive()) return 'still_running';
    const closed = await offscreen
      .closeDocument()
      .then(() => true)
      .catch(() => false);
    if (!closed && (await hasOffscreenDocument())) return 'still_running';
    result = closed ? 'closed' : 'absent';
  }
  if (!stillLive()) return result;
  await chrome.storage.local
    .remove([ENGINE_BUSY_KEY, ACTIVE_REQUEST_KEY, DETACHED_ATTESTATION_KEY])
    .catch(() => undefined);
  return result;
}

export async function resetEngineLeftBusy(
  stillLive: () => boolean = () => true,
): Promise<'idle' | 'reset' | 'still_running'> {
  const stored = await chrome.storage.local.get(ENGINE_BUSY_KEY).catch(() => undefined);
  if (!stored?.[ENGINE_BUSY_KEY]) return 'idle';
  if (!stillLive()) return 'still_running';
  return (await resetPrimusEngine(stillLive)) === 'still_running' ? 'still_running' : 'reset';
}

export function requestPrimusResult(): void {
  try {
    const sent = chrome.runtime.sendMessage({
      type: 'algorithm',
      method: 'getAttestationResult',
      params: {},
    }) as Promise<unknown> | undefined;
    sent?.catch?.(() => undefined);
  } catch {}
}

export function attestationFromOutcome(
  outcome: DetachedOutcome | undefined,
): Attestation | undefined {
  if (!outcome || outcome.pending || outcome.transient || !outcome.params?.result) return undefined;
  const data = outcome.params.data;
  return data && typeof data === 'object' ? (data as Attestation) : undefined;
}

async function readCurrentOutcome(
  kaitoRequestId: string | undefined,
): Promise<{ outcome?: DetachedOutcome; liveJob: boolean }> {
  if (!kaitoRequestId) return { liveJob: false };
  const stored = await chrome.storage.local
    .get([ATTESTATION_OUTCOMES_KEY, CURRENT_REQUEST_KEY, ACTIVE_REQUEST_KEY])
    .catch(() => undefined);
  const outcomes = stored?.[ATTESTATION_OUTCOMES_KEY] as
    | Record<string, DetachedOutcome>
    | undefined;
  const liveJob = hasLiveAttestingJob(stored?.[ACTIVE_REQUEST_KEY], outcomes, kaitoRequestId);
  const requestid = stored?.[CURRENT_REQUEST_KEY];
  if (typeof requestid !== 'string' || !requestid) return { liveJob };
  return { outcome: findRunOutcome(outcomes, kaitoRequestId, requestid), liveJob };
}

export async function readSettledAttestation(
  kaitoRequestId: string | undefined,
): Promise<Attestation | undefined> {
  return attestationFromOutcome((await readCurrentOutcome(kaitoRequestId)).outcome);
}

function failureFromOutcome(
  outcome: DetachedOutcome | undefined,
  liveJob: boolean,
): string | undefined {
  if (!outcome || outcome.pending || outcome.transient || outcome.params?.result) return undefined;
  if (isIgnorableBusyReply(outcome, liveJob)) return undefined;
  const params = JSON.stringify(outcome.params ?? {});
  let message: string | undefined;
  try {
    attestationFromDetachedOutcome(outcome);
  } catch (error) {
    message = error instanceof Error ? error.message : undefined;
  }
  if (message && /has not been initialized/i.test(params)) {
    return `primus_algorithm_not_initialized (recorded) ${message}`;
  }
  return message;
}

export async function readRecordedFailure(
  kaitoRequestId: string | undefined,
): Promise<string | undefined> {
  const { outcome, liveJob } = await readCurrentOutcome(kaitoRequestId);
  return failureFromOutcome(outcome, liveJob);
}

export async function readSettledOutcome(
  kaitoRequestId: string | undefined,
): Promise<{ value: Attestation } | { failure: string; requestid?: string } | undefined> {
  const { outcome, liveJob } = await readCurrentOutcome(kaitoRequestId);
  const value = attestationFromOutcome(outcome);
  if (value) return { value };
  const failure = failureFromOutcome(outcome, liveJob);
  return failure ? { failure, requestid: outcome?.requestid } : undefined;
}

export async function readRunSnapshot(kaitoRequestId: string | undefined): Promise<
  | {
      requestid?: string;
      observed?: string;
      outcome?: { value: Attestation } | { failure: string; requestid?: string };
    }
  | undefined
> {
  if (!kaitoRequestId) return {};
  const stored = await chrome.storage.local
    .get([ATTESTATION_OUTCOMES_KEY, CURRENT_REQUEST_KEY, ACTIVE_REQUEST_KEY])
    .catch(() => undefined);
  if (!stored) return undefined;
  const requestid = stored[CURRENT_REQUEST_KEY];
  if (typeof requestid !== 'string' || !requestid) return {};
  const outcomes = stored?.[ATTESTATION_OUTCOMES_KEY] as
    | Record<string, DetachedOutcome>
    | undefined;
  const ours = Object.values(outcomes ?? {}).some(
    (entry) => entry?.requestid === requestid && entry.kaitoRequestId === kaitoRequestId,
  );
  if (!ours) return { observed: requestid };
  const found = findRunOutcome(outcomes, kaitoRequestId, requestid);
  const value = attestationFromOutcome(found);
  if (value) return { requestid, observed: requestid, outcome: { value } };
  const failure = failureFromOutcome(
    found,
    hasLiveAttestingJob(stored?.[ACTIVE_REQUEST_KEY], outcomes, kaitoRequestId),
  );
  return failure
    ? { requestid, observed: requestid, outcome: { failure, requestid } }
    : { requestid, observed: requestid };
}

export async function readRunRequest(
  kaitoRequestId: string | undefined,
): Promise<{ requestid?: string; attesting: boolean }> {
  if (!kaitoRequestId) return { attesting: false };
  const stored = await chrome.storage.local
    .get([ATTESTATION_OUTCOMES_KEY, CURRENT_REQUEST_KEY, ACTIVE_REQUEST_KEY])
    .catch(() => undefined);
  const requestid = stored?.[CURRENT_REQUEST_KEY];
  if (typeof requestid !== 'string' || !requestid) return { attesting: false };
  const outcomes = stored?.[ATTESTATION_OUTCOMES_KEY] as
    | Record<string, DetachedOutcome>
    | undefined;
  const ours = Object.values(outcomes ?? {}).some(
    (entry) => entry?.requestid === requestid && entry.kaitoRequestId === kaitoRequestId,
  );
  if (!ours) return { attesting: false };
  let active: unknown;
  try {
    active = JSON.parse(String(stored?.[ACTIVE_REQUEST_KEY] ?? '')).requestid;
  } catch {}
  return { requestid, attesting: active === requestid };
}

export function shouldResetEngineAfter(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /proof_engine_stalled|primus_attestation_total_timeout|verification_interrupted|target_data_not_ready|attestation_timeout|primus_attestation_no_response/.test(
    message,
  );
}
