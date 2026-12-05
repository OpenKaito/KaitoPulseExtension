import { logDev } from '@/lib/env';
import type { Attestation, PrimusTemplateMetadata } from '@/shared/contracts';
import { verifierOriginMatches, verifierTabKey, verifierUrlMatches } from '@/shared/verifier-url';
import {
  GRAPHQL_PREFETCH_REQUEST_MESSAGE,
  X_PREFETCH_OPERATION_NAMES,
} from '@/verify/x-graphql-prefetch-message';
import { hasMainWorldPrefetch } from '@/background/verifier-runtime';
import { describeTabForLog } from '@/background/page-state-tracker';
import { startCaptureTrace, stopCaptureTrace } from '@/background/capture-trace-recorder';
import { watchPrimusCaptureComplete } from '@/background/capture-signal';
import { PROOF_RUNTIME_TEARDOWN_EVENT } from '@/shared/proof-arming';
import { OPENING_PAGE_SLOW_MESSAGE } from '@/shared/messages';
import { optionalPatternsForUrl } from '@/shared/proof-targets';
import {
  clearDetachedMarker,
  consumeRunOutcome,
  type DetachedWaitOptions,
  isDetachedAttestationError,
  isTabDetachedError,
  waitForDetachedAttestation,
  awaitCurrentRunRequest,
  isCurrentRunProof,
  waitForAttestingRun,
} from '@/background/detached-attestation';
import { isPrimusBusyError } from '@/background/primus-error-codes';
import {
  beginAttestationAttempt,
  clearEngineBusy,
  endAttestationAttempt,
  lastAlgorithmReplySample,
  markEngineBusy,
  readRunRequest,
  readRunSnapshot,
  readSettledOutcome,
  requestPrimusResult,
  resetEngineLeftBusy,
  resetPrimusEngine,
  shouldResetEngineAfter,
} from '@/background/primus-engine';
import { retryTransientTab } from '@/background/transient-tab-error';

const ATTEST_TIMEOUT_MS = 10 * 60 * 1000;
const PRIMUS_RESPONSE_TIMEOUT_MS = 6 * 60 * 1000;
const RUN_ATTESTATION_TOTAL_TIMEOUT_MS = PRIMUS_RESPONSE_TIMEOUT_MS + 30_000;
const ATTESTATION_KEEPALIVE_MS = 12 * 60 * 1000;
const BRIDGE_CHECK_TIMEOUT_MS = 1500;
const BRIDGE_READY_WAIT_MS = 4_000;

const BRIDGE_READY_POLL_MS = 250;
const PRIMUS_SDK_VERSION = '0.3.14';
const PRIMUS_CLIENT_TYPE = '@primuslabs/zktls-js-sdk';
const RUN_ATTESTATION_RETRIES = 3;
// A `00014` is the Primus attestor not responding within its 2-minute watchdog —
// usually a slow client/attestor network, where each attempt burns ~128s. Retrying
// it the full RUN_ATTESTATION_RETRIES times leaves the user staring at "Generating
// proof" for 8+ minutes (a top driver of page_interrupted) and can push the whole
// flow past the signed-request TTL (request_expired). Give a timeout ONE more shot,
// not the full budget; a 10003 attestor network error shares that one shot.
// Genuinely transient errors (frame removed, parse error, 30001 5xx) keep
// RUN_ATTESTATION_RETRIES.
const TIMEOUT_ATTESTATION_RETRIES = 1;
const EXECUTE_ATTESTATION_RETRIES = 4;
const POST_NAVIGATION_SETTLE_MS = 1500;
const TAB_OPEN_TIMEOUT_MS = 60_000;
const TAB_OPEN_SLOW_AFTER_MS = 20_000;
const TAB_SETTLE_MAX_MS = 10_000;
const TAB_STABLE_POLL_MS = 250;
const TARGET_DATA_READY_TIMEOUT_MS = 5 * 60 * 1000;
const TARGET_DATA_READY_POLL_MS = 3_000;
const PRIMUS_ALGORITHM_PROGRESS_POLL_MS = 3_000;
const SIGNED_OUT_FAST_FAIL_AFTER_MS = 25_000;
const PRIMUS_OFFLINE_PROGRESS_AFTER_MS = 60_000;
const PRIMUS_OFFLINE_STALL_TIMEOUT_MS = 4 * 60 * 1000;
const PRIMUS_RESULT_POLL_AFTER_MS = 6_000;
const PRIMUS_SILENT_STALL_MS = 60_000;
const PRIMUS_WATCH_RESUME_GAP_MS = 15_000;
const RUNTIME_GUARD_SCRIPT = 'kaito-runtime-guard.js';
const PRIMUS_BRIDGE_SCRIPT = 'padoZKAttestationJSSDK.bundle.js';
const PRIMUS_MARKER_SCRIPT = 'primus.js';
const PRIMUS_INIT_RESPONSE_TIMEOUT_MS = 20_000;
const BRIDGE_GENERATION_SESSION_KEY = 'kaitoPrimusBridgeGeneration';
const BRIDGE_GENERATION_PAGE_GLOBAL = '__kaitoPrimusBridgeGeneration';
const BRIDGE_GENERATION_ISOLATED_GLOBAL = '__kaitoPrimusBridgeInstalledGeneration';
const PRIMUS_ACTIVE_STATE_KEYS = [
  'padoZKAttestationJSSDKBeginAttest',
  'padoZKAttestationJSSDKWalletAddress',
  'padoZKAttestationJSSDKAttestationPresetParams',
  'padoZKAttestationJSSDKXFollowerCount',
  'activeRequestAttestation',
  'beginAttest',
  'getAttestationResultRes',
];
const PRIMUS_DAPP_TAB_ID_KEY = 'padoZKAttestationJSSDKDappTabId';
const PRIMUS_ALGORITHM_DEBUG_KEY = 'kaitoPreAlgorithmDebug';
const PRIMUS_DISALLOW_TAB_CREATE_KEY = 'kaitoPrimusDisallowTabCreate';

const tabsWithFreshBridge = new Set<number>();

let bridgeGenerationPromise: Promise<string> | undefined;

function bridgeGeneration(): Promise<string> {
  bridgeGenerationPromise ??= (async () => {
    const stored = await chrome.storage.session.get(BRIDGE_GENERATION_SESSION_KEY);
    const existing = stored?.[BRIDGE_GENERATION_SESSION_KEY];
    if (typeof existing === 'string' && existing) return existing;
    const fresh = crypto.randomUUID();
    await chrome.storage.session.set({ [BRIDGE_GENERATION_SESSION_KEY]: fresh });
    return fresh;
  })();
  return bridgeGenerationPromise;
}

const extensionCreatedTabs = new Set<number>();
const verifierTabsByKey = new Map<string, number>();
const verifierTabCreations = new Map<string, Promise<number>>();

type SignedRequestPayload = {
  attRequest: {
    timeout?: number;
    [key: string]: unknown;
  };
  appSignature?: string;
  kaitoRawAttRequest?: string;
  [key: string]: unknown;
};

type PrimusStartPayload = SignedRequestPayload & {
  kaitoTemplate?: PrimusTemplateMetadata;
  kaitoRequestId?: string;
  kaitoAttemptToken?: string;
};

type DataSourceRequestTemplate = {
  requestTemplate?: {
    targetUrlExpression?: unknown;
    method?: unknown;
  };
  responseTemplate?: Array<{
    resolver?: {
      expression?: unknown;
    };
  }>;
};

type TargetDataProbe = {
  url: string;
  paths: string[];
};

export type PrimusTemplateTarget = {
  url?: string;
  urlExpression: string;
};

export type RunAttestationOptions = {
  windowId?: number;
  tabId?: number;
  silent?: boolean;
  allowCreateTab?: boolean;
  forceCreateTab?: boolean;
  attachDuringNavigation?: boolean;
  waitForTargetData?: boolean;
  onProgress?: (
    stage: 'opening_page' | 'reading_data' | 'generating_proof',
    message: string,
  ) => void;
  onTargetTab?: (tabId: number) => void | Promise<void>;

  isCanceled?: () => boolean;
  onDetached?: () => void;

  kaitoRequestId?: string;
  signedOutCheck?: (since: number) => Promise<string | undefined>;
};

type ExecuteResult<T> = chrome.scripting.InjectionResult<T>;
type AttestationBridgeResult =
  | { ok: true; attestation: Attestation; keys: string[] }
  | { ok: false; error: string };
type AttestationBridgeWireResult = string;
type PrimusAlgorithmStepDebug = {
  statusDescription?: string;
  elapsed?: string | number;
};
type PrimusAlgorithmDebug = {
  at?: number;
  requestid?: unknown;
  instance?: unknown;
  details?: {
    initialization?: PrimusAlgorithmStepDebug;
    offline?: PrimusAlgorithmStepDebug;
    online?: PrimusAlgorithmStepDebug;
  };
};

export async function runAttestation(
  guideUrl: string,
  signedRequest: string,
  template?: PrimusTemplateMetadata,
  options: RunAttestationOptions = {},
): Promise<Attestation> {
  const payload = parseSignedRequest(signedRequest, template);
  if (options.kaitoRequestId) payload.kaitoRequestId = options.kaitoRequestId;
  const tabWatch: TabWatch = {};
  try {
    return await runAttestationAttempts(guideUrl, payload, template, options, tabWatch);
  } finally {
    tabWatch.stop?.();
    await withLiveness(
      (stillLive) => consumeRunOutcome(payload.kaitoRequestId, stillLive),
      OUTCOME_READ_BUDGET_MS,
    );
  }
}

type TabWatch = { stop?: () => void };

async function runAttestationAttempts(
  guideUrl: string,
  payload: PrimusStartPayload,
  template: PrimusTemplateMetadata | undefined,
  options: RunAttestationOptions,
  tabWatch: TabWatch,
): Promise<Attestation> {
  let lastError: unknown;
  let boundedBudgetUsed = false;
  let runDetached = false;
  let detachNotified = false;
  const onDetached = () => {
    runDetached = true;
    if (detachNotified) return;
    detachNotified = true;
    options.onDetached?.();
  };

  for (let attempt = 0; attempt <= RUN_ATTESTATION_RETRIES; attempt += 1) {
    if (options.isCanceled?.()) {
      throw lastError instanceof Error
        ? lastError
        : new Error('verification_interrupted: canceled by user');
    }
    try {
      await waitForPreviousCleanup();
      throwIfCanceled(options.isCanceled);
      await withLiveness(
        (stillLive) => consumeRunOutcome(payload.kaitoRequestId, stillLive),
        OUTCOME_READ_BUDGET_MS,
      );
      throwIfCanceled(options.isCanceled);
      const leftBusy =
        (await withLiveness(
          (stillLive) => resetEngineLeftBusy(stillLive),
          SETTLE_CLEANUP_BUDGET_MS,
        )) ?? 'still_running';
      if (leftBusy === 'still_running') {
        throw new Error('proof_engine_stalled: the previous Primus job could not be stopped');
      }
      await clearPrimusAttestationState();
      await clearDetachedMarker();
      await chrome.storage.local.remove(PRIMUS_ALGORITHM_DEBUG_KEY).catch(() => undefined);
      if (runDetached && lastError) throw lastError;
      throwIfCanceled(options.isCanceled);
      tabWatch.stop?.();
      tabWatch.stop = undefined;
      options.onProgress?.('opening_page', 'Opening the platform page');
      let tabId = await ensureVerifierTab(guideUrl, options);
      await options.onTargetTab?.(tabId);
      traceTemplateCapture(tabId, template);
      if (shouldPrepareTargetDataBeforeAttestation(options)) {
        options.onProgress?.('reading_data', 'Waiting for account data');
        const preparedTabId = await preferVerifierTabWithTargetData(
          guideUrl,
          tabId,
          template,
          options,
        );
        if (preparedTabId !== tabId) traceTemplateCapture(preparedTabId, template);
        tabId = preparedTabId;
        await options.onTargetTab?.(tabId);
        options.onProgress?.('reading_data', 'Reading account data');
        await waitForTargetDataReady(tabId, template, options.isCanceled);
      }
      await ensurePrimusBridge(
        tabId,
        options.attachDuringNavigation ? { allowReinject: true } : {},
      );
      await keepAttestationWorkerAlive(tabId);
      logDev('starting primus attestation', {
        tabId,
        guideUrl,
        attempt,
        silent: Boolean(options.silent),
      });
      throwIfCanceled(options.isCanceled);
      options.onProgress?.('generating_proof', 'Generating zk proof');
      tabWatch.stop = watchTabRemoval(tabId, onDetached);
      const prepared = await within(
        (async () => {
          await markEngineBusy(payload.kaitoRequestId);
          await chrome.storage.local.set({
            [PRIMUS_DAPP_TAB_ID_KEY]: tabId,
            [PRIMUS_DISALLOW_TAB_CREATE_KEY]: true,
          });
          return true;
        })(),
        OUTCOME_READ_BUDGET_MS,
      );
      if (!prepared || options.isCanceled?.()) {
        await within(
          Promise.all([
            clearEngineBusy(),
            chrome.storage.local.remove(PRIMUS_DISALLOW_TAB_CREATE_KEY).catch(() => undefined),
          ]),
          OUTCOME_READ_BUDGET_MS,
        );
        throw new Error(
          prepared
            ? 'verification_interrupted: canceled mid-flight'
            : 'proof_engine_stalled: extension storage did not answer before starting Primus',
        );
      }
      const attemptToken = beginAttestationAttempt();
      const stopInterceptionWatch = watchPrimusInterceptionStart(tabId, template);
      const stopCaptureWatch = watchPrimusCaptureComplete(tabId);
      try {
        return await withAttestationTimeout(
          executeAttestationWithTabCreatePolicy(
            tabId,
            { ...payload, kaitoAttemptToken: attemptToken },
            {
              isCanceled: options.isCanceled,
              onDetached,
              expectedKaitoRequestId: payload.kaitoRequestId,
              sdkVersion: PRIMUS_SDK_VERSION,
            },
          ),
          {
            onProgress: options.onProgress,
            isCanceled: options.isCanceled,
            signedOutCheck: options.signedOutCheck,
            outcome: () => readSettledOutcome(payload.kaitoRequestId),
            runRequest: () => readRunRequest(payload.kaitoRequestId),
            runSnapshot: () => readRunSnapshot(payload.kaitoRequestId),
            onSettled: () => endAttestationAttempt(attemptToken),
          },
        );
      } finally {
        endAttestationAttempt(attemptToken);
        stopInterceptionWatch();
        stopCaptureWatch();
        stopCaptureTrace();
        await within(
          chrome.storage.local.remove(PRIMUS_DISALLOW_TAB_CREATE_KEY).catch(() => undefined),
          OUTCOME_READ_BUDGET_MS,
        );
      }
    } catch (error) {
      stopCaptureTrace();
      lastError = error;
      if (isDetachedAttestationError(error) || runDetached) {
        throw error;
      }
      boundedBudgetUsed =
        boundedBudgetUsed ||
        isSlowTimeoutAttestationError(error) ||
        isTransientInitAttestationError(error) ||
        isAttestorNetworkError(error);
      const maxRetriesForError = boundedBudgetUsed
        ? TIMEOUT_ATTESTATION_RETRIES
        : RUN_ATTESTATION_RETRIES;
      const retryable =
        isTransientFrameError(error) ||
        isRetryableAttestationError(error) ||
        isTransientInitAttestationError(error);
      if (options.isCanceled?.() || !retryable || attempt >= maxRetriesForError) {
        throw error;
      }

      logDev('attestation failed with retryable error; retrying full flow', {
        guideUrl,
        attempt: attempt + 1,
        error: error instanceof Error ? error.message : String(error),
      });
      await delay(POST_NAVIGATION_SETTLE_MS);
      if (runDetached) throw error;
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error(String(lastError || 'attestation_failed'));
}

function traceTemplateCapture(tabId: number, template?: PrimusTemplateMetadata): void {
  startCaptureTrace(
    tabId,
    getPrimusTemplateTargetUrls(template),
    targetUrlMatches,
    PRIMUS_PAGE_DECODE_DEBUG_KEY,
  );
}

async function keepAttestationWorkerAlive(tabId: number): Promise<void> {
  await chrome.scripting
    .executeScript({
      target: { tabId },
      args: [ATTESTATION_KEEPALIVE_MS],
      func: (timeoutMs: number) => {
        const key = '__kaitoAttestationKeepAlive';
        const global = globalThis as typeof globalThis & {
          [key]?: {
            port: chrome.runtime.Port;
            timer: number;
            ping: number;
          };
        };
        const existing = global[key];
        if (existing) {
          clearTimeout(existing.timer);
          clearInterval(existing.ping);
          existing.port.disconnect();
        }

        const port = chrome.runtime.connect({ name: 'kaitoAttestationKeepAlive' });
        const ping = window.setInterval(() => {
          try {
            port.postMessage({ type: 'keepalive' });
          } catch {
            window.clearInterval(ping);
          }
        }, 20_000);
        const timer = window.setTimeout(() => port.disconnect(), timeoutMs);
        global[key] = { port, timer, ping };
        port.onDisconnect.addListener(() => {
          clearTimeout(timer);
          clearInterval(ping);
          if (global[key]?.port === port) {
            delete global[key];
          }
        });
      },
    })
    .catch((error) => {
      logDev('attestation keepalive injection failed; continuing', {
        tabId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
}

function throwIfCanceled(isCanceled?: () => boolean): void {
  if (isCanceled?.()) {
    throw new Error('verification_interrupted: canceled mid-flight');
  }
}

export type AttestationWatchOptions<T> = Pick<
  RunAttestationOptions,
  'onProgress' | 'isCanceled' | 'signedOutCheck'
> & {
  outcome?: () => Promise<{ value: T } | { failure: string; requestid?: string } | undefined>;
  runRequest?: () => Promise<{ requestid?: string; attesting: boolean }>;
  runSnapshot?: () => Promise<
    | {
        requestid?: string;
        observed?: string;
        outcome?: { value: T } | { failure: string; requestid?: string };
      }
    | undefined
  >;
  onSettled?: () => void;
};

const OUTCOME_READ_BUDGET_MS = 3_000;
const UNREGISTERED_REQUEST_GRACE_MS = 5_000;
const SETTLE_CLEANUP_BUDGET_MS = 15_000;
const CLEANUP_ADMISSION_WAIT_MS = 20_000;
function within<T>(work: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  if (!work) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(undefined), ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

async function withLiveness<T>(
  work: (stillLive: () => boolean) => Promise<T>,
  ms: number,
): Promise<T | undefined> {
  let live = true;
  const result = await within(
    work(() => live),
    ms,
  );
  live = false;
  return result;
}

let settlingCleanup: { done: Promise<void>; abandon: () => void } | undefined;

async function waitForPreviousCleanup(): Promise<void> {
  const pending = settlingCleanup;
  if (!pending) return;
  const finished = await within(
    pending.done.then(() => true),
    CLEANUP_ADMISSION_WAIT_MS,
  );
  if (!finished) {
    pending.abandon();
    if (settlingCleanup === pending) settlingCleanup = undefined;
  }
}

export async function withAttestationTimeout<T>(
  promise: Promise<T>,
  options: AttestationWatchOptions<T> = {},
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let watchdogTimer: ReturnType<typeof setInterval> | undefined;
  let watchdogResolve: ((value: T) => void) | undefined;
  let watchdogReject: ((error: Error) => void) | undefined;
  let offlineRunningSince: number | undefined;
  let lastProgressMessage = '';
  let polling = false;
  let checkingSignedOut = false;
  let settled = false;
  let lastSampleAt: number | undefined;
  let resultPollingSince: number | undefined;
  let resultPolls = 0;
  let lastWatchTickAt = Date.now();
  let resumedAt: number | undefined;
  const startedAt = Date.now();
  const progress = createEngineProgressTracker(startedAt);
  let failureSeenAt: number | undefined;
  let failureSeenKey: string | undefined;
  let watchedRequestid: string | undefined;
  let pendingObserved: { id: string; since: number } | undefined;
  const readOutcome = async () =>
    (await within(options.outcome?.(), OUTCOME_READ_BUDGET_MS)) ?? undefined;
  const settleOr = async (
    fallback: Error,
    resolve: ((value: T) => void) | undefined,
    reject: ((error: Error) => void) | undefined,
  ) => {
    const snapshot = await readOutcome();
    if (settled) return;
    if (snapshot && 'value' in snapshot) resolve?.(snapshot.value);
    else reject?.(snapshot ? new Error(snapshot.failure) : fallback);
  };
  const resetWatchFor = (requestid: string) => {
    watchedRequestid = requestid;
    lastSampleAt = undefined;
    resultPollingSince = undefined;
    offlineRunningSince = undefined;
  };
  const rejectStalled = async (stalled: string) => {
    if (options.runSnapshot) {
      const snapshot = await within(options.runSnapshot(), OUTCOME_READ_BUDGET_MS);
      if (settled || !snapshot) return;
      if (snapshot.requestid !== undefined && snapshot.requestid !== watchedRequestid) {
        pendingObserved = undefined;
        resetWatchFor(snapshot.requestid);
        return;
      }
      if (
        snapshot.requestid === undefined &&
        snapshot.observed !== undefined &&
        snapshot.observed !== watchedRequestid
      ) {
        if (pendingObserved?.id !== snapshot.observed) {
          pendingObserved = { id: snapshot.observed, since: Date.now() };
        }
        if (Date.now() - pendingObserved.since < UNREGISTERED_REQUEST_GRACE_MS) return;
      } else {
        pendingObserved = undefined;
      }
      const found = snapshot?.outcome;
      if (found && 'value' in found) watchdogResolve?.(found.value);
      else watchdogReject?.(new Error(found ? found.failure : stalled));
      return;
    }
    if (options.runRequest) {
      const current = await within(options.runRequest(), OUTCOME_READ_BUDGET_MS);
      if (settled) return;
      if (current?.requestid !== undefined && current.requestid !== watchedRequestid) {
        resetWatchFor(current.requestid);
        return;
      }
    }
    await settleOr(new Error(stalled), watchdogResolve, watchdogReject);
  };
  const watchdog = new Promise<T>((resolve, reject) => {
    watchdogResolve = resolve;
    watchdogReject = reject;
    watchdogTimer = setInterval(() => {
      const tickAt = Date.now();
      if (tickAt - lastWatchTickAt >= PRIMUS_WATCH_RESUME_GAP_MS) {
        resumedAt = tickAt;
        if (resultPollingSince !== undefined) resultPollingSince = tickAt;
        if (failureSeenAt !== undefined) failureSeenAt += tickAt - lastWatchTickAt;
      }
      lastWatchTickAt = tickAt;
      safeTrack(undefined, () => progress.tick(tickAt));
      if (options.isCanceled?.()) {
        watchdogReject?.(new Error('verification_interrupted: canceled mid-flight'));
        return;
      }
      if (offlineRunningSince === undefined) {
        const elapsedMs = Date.now() - startedAt;
        if (elapsedMs >= PRIMUS_OFFLINE_PROGRESS_AFTER_MS) {
          const message = `Still generating your proof — Primus is taking longer than usual (${Math.round(
            elapsedMs / 1000,
          )}s)`;
          if (message !== lastProgressMessage) {
            lastProgressMessage = message;
            options.onProgress?.('generating_proof', message);
          }
        }
      }
      if (!checkingSignedOut && options.signedOutCheck) {
        checkingSignedOut = true;
        void checkSignedOut(options.signedOutCheck, startedAt)
          .then((code) => {
            if (code && !settled) {
              watchdogReject?.(
                new Error(
                  `target_data_not_ready: ${code} — account data never loaded after ${Math.round(
                    (Date.now() - startedAt) / 1000,
                  )}s`,
                ),
              );
            }
          })
          .finally(() => {
            checkingSignedOut = false;
          });
      }
      if (polling) {
        return;
      }
      polling = true;
      let readDebug: PrimusAlgorithmDebug | undefined;
      void readPrimusAlgorithmDebug(startedAt)
        .then(async (rowDebug) => {
          const run = await within(options.runRequest?.(), OUTCOME_READ_BUDGET_MS);
          if (run?.requestid !== undefined && run.requestid !== watchedRequestid) {
            resetWatchFor(run.requestid);
          }
          if (
            options.runRequest &&
            rowDebug?.requestid !== undefined &&
            rowDebug.requestid !== run?.requestid
          ) {
            rowDebug = undefined;
          }
          const reply = normalizeAlgorithmDebug(lastAlgorithmReplySample());
          const replyMatches =
            !options.runRequest ||
            (run?.requestid !== undefined && reply?.requestid === run.requestid);
          const debug =
            replyMatches &&
            reply?.at !== undefined &&
            reply.at > startedAt &&
            reply.at <= Date.now() &&
            reply.at > (rowDebug?.at ?? 0)
              ? { ...rowDebug, ...reply, details: reply.details ?? rowDebug?.details }
              : rowDebug;
          readDebug = debug;
          const now = Date.now();
          const previousSampleAt = lastSampleAt;
          if (debug) {
            const writtenAt = typeof debug.at === 'number' ? Math.min(debug.at, now) : now;
            lastSampleAt = Math.max(lastSampleAt ?? writtenAt, writtenAt);
          }
          if (run?.attesting && lastSampleAt === undefined) lastSampleAt = now;
          const sampleAdvanced =
            previousSampleAt !== undefined &&
            lastSampleAt !== undefined &&
            lastSampleAt > previousSampleAt;
          const silentMs = lastSampleAt === undefined ? 0 : now - lastSampleAt;
          if (lastSampleAt !== undefined && silentMs >= PRIMUS_RESULT_POLL_AFTER_MS) {
            requestPrimusResult();
            resultPolls += 1;
            resultPollingSince = sampleAdvanced ? now : (resultPollingSince ?? now);
          } else {
            resultPollingSince = undefined;
          }
          if (options.outcome && !settled) {
            const snapshot = await readOutcome();
            if (settled) return;
            if (snapshot && 'value' in snapshot) {
              watchdogResolve?.(snapshot.value);
              return;
            }
            const failureKey = snapshot ? (snapshot.requestid ?? snapshot.failure) : undefined;
            if (failureKey !== failureSeenKey) {
              failureSeenKey = failureKey;
              failureSeenAt = failureKey ? Date.now() : undefined;
            }
            if (
              snapshot &&
              failureSeenAt !== undefined &&
              Date.now() - failureSeenAt >= PRIMUS_SILENT_STALL_MS
            ) {
              const confirm = await readOutcome();
              if (settled) return;
              if (confirm && 'value' in confirm) {
                watchdogResolve?.(confirm.value);
                return;
              }
              if (confirm && (confirm.requestid ?? confirm.failure) === failureSeenKey) {
                watchdogReject?.(new Error(confirm.failure));
                return;
              }
              failureSeenKey = undefined;
              failureSeenAt = undefined;
            }
          }
          if (
            resultPollingSince !== undefined &&
            Date.now() - resultPollingSince >= PRIMUS_SILENT_STALL_MS
          ) {
            const at = Date.now();
            await rejectStalled(
              safeTrack(
                `proof_engine_stalled: Primus stopped answering for ${Math.round(silentMs / 1000)}s`,
                () => {
                  progress.sample(debug, at);
                  return `${progress.stalledMessage(at)} result_polls=${Math.min(resultPolls, 999)}`;
                },
              ),
            );
            return;
          }
          const offline = debug?.details?.offline;
          const online = debug?.details?.online;
          if (!offline) {
            offlineRunningSince = undefined;
            return;
          }
          const offlineStatus = String(offline.statusDescription || '').toUpperCase();
          const onlineStatus = String(online?.statusDescription || '').toUpperCase();
          if (offlineStatus !== 'RUNNING') {
            offlineRunningSince = undefined;
            return;
          }

          offlineRunningSince ??= now;
          const elapsedMs = now - offlineRunningSince;
          const elapsedSeconds = elapsedSecondsFromStep(offline, elapsedMs);
          if (elapsedMs >= PRIMUS_OFFLINE_PROGRESS_AFTER_MS) {
            const message =
              onlineStatus === 'DONE'
                ? `Captured account data, waiting for Primus offline proof (${elapsedSeconds}s)`
                : `Waiting for Primus proof engine (${elapsedSeconds}s)`;
            if (message !== lastProgressMessage) {
              lastProgressMessage = message;
              options.onProgress?.('generating_proof', message);
            }
          }

          if (
            elapsedMs >= PRIMUS_OFFLINE_STALL_TIMEOUT_MS &&
            (resumedAt === undefined || now - resumedAt >= PRIMUS_SILENT_STALL_MS)
          ) {
            const kind = safeTrack<EngineStallKind>('not_reporting', () => {
              progress.sample(debug, now);
              return progress.kind(now);
            });
            if (kind === 'advancing') return;
            await rejectStalled(
              safeTrack(
                `proof_engine_stalled: Primus offline proof generation did not finish after ${elapsedSeconds}s`,
                () => progress.stalledMessage(now),
              ),
            );
          }
        })
        .catch((error) => {
          logDev('read primus algorithm debug failed', error);
        })
        .finally(() => {
          polling = false;
          safeTrack(undefined, () => progress.sample(readDebug, Date.now()));
        });
    }, PRIMUS_ALGORITHM_PROGRESS_POLL_MS);
  });
  try {
    const value = await Promise.race([
      promise,
      watchdog,
      new Promise<T>((resolve, reject) => {
        timer = setTimeout(() => {
          void settleOr(
            new Error(
              `primus_attestation_total_timeout ${safeTrack('', () => progress.evidence(Date.now()))}`.trim(),
            ),
            resolve,
            reject,
          );
        }, RUN_ATTESTATION_TOTAL_TIMEOUT_MS);
      }),
    ]);
    settled = true;
    options.onSettled?.();
    await within(clearEngineBusy(), OUTCOME_READ_BUDGET_MS);
    return value;
  } catch (error) {
    settled = true;
    options.onSettled?.();
    let effective = error;
    const message = error instanceof Error ? error.message : String(error);
    if (/\b(attestation_timeout|primus_attestation_no_response)\b/.test(message)) {
      const snapshot = await readOutcome();
      if (snapshot && 'value' in snapshot) {
        await within(clearEngineBusy(), OUTCOME_READ_BUDGET_MS);
        return snapshot.value;
      }
      if (snapshot) effective = new Error(snapshot.failure);
    }
    let live = true;
    const stillLive = () => live;
    const cleanup = (async () => {
      const engine = shouldResetEngineAfter(effective)
        ? await resetPrimusEngine(stillLive)
        : undefined;
      if (engine !== 'still_running' && live) {
        await clearPrimusAttestationState();
        if (live) await clearDetachedMarker();
      }
    })().catch(() => undefined);
    const entry = {
      done: cleanup,
      abandon: () => {
        live = false;
      },
    };
    settlingCleanup = entry;
    void cleanup.finally(() => {
      if (settlingCleanup === entry) settlingCleanup = undefined;
    });
    await within(cleanup, SETTLE_CLEANUP_BUDGET_MS);
    throw effective;
  } finally {
    settled = true;
    if (timer) {
      clearTimeout(timer);
    }
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
    }
  }
}

async function checkSignedOut(
  check: RunAttestationOptions['signedOutCheck'],
  startedAt: number,
): Promise<string | undefined> {
  if (!check || Date.now() - startedAt < SIGNED_OUT_FAST_FAIL_AFTER_MS) return undefined;
  return check(startedAt).catch(() => undefined);
}

export function normalizeAlgorithmDebug(raw: unknown): PrimusAlgorithmDebug | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const value = raw as {
    at?: unknown;
    details?: unknown;
    response?: unknown;
    requestid?: unknown;
    instance?: unknown;
  };
  const base: PrimusAlgorithmDebug = {
    at: typeof value.at === 'number' ? value.at : undefined,
    ...(typeof value.requestid === 'string' ? { requestid: value.requestid } : {}),
    ...(typeof value.instance === 'string' ? { instance: value.instance } : {}),
  };
  if (value.details && typeof value.details === 'object') {
    return { ...base, details: value.details as PrimusAlgorithmDebug['details'] };
  }
  if (typeof value.response !== 'string') return base;
  try {
    const parsed = JSON.parse(value.response) as { details?: unknown };
    return parsed?.details && typeof parsed.details === 'object'
      ? { ...base, details: parsed.details as PrimusAlgorithmDebug['details'] }
      : base;
  } catch {
    return base;
  }
}

async function readPrimusAlgorithmDebug(since = 0): Promise<PrimusAlgorithmDebug | undefined> {
  const result = await chrome.storage.local.get(PRIMUS_ALGORITHM_DEBUG_KEY).catch(() => undefined);
  const debug = normalizeAlgorithmDebug(result?.[PRIMUS_ALGORITHM_DEBUG_KEY]);
  if (!debug || (debug.at ?? 0) < since) return undefined;
  return debug;
}

// Compact attestor-engine state for the proof_outcome diagnostics, e.g.
//   algo=init:DONE/1s offline:RUNNING/128s online:DONE/2s
// The three phases are the Primus algorithm's own steps; `offline` is the MPC
// proof generation, so `offline:RUNNING/<~128>s` is exactly where a `00014`
// ("did not respond within 2 minutes") sits. Read from chrome.storage.local in
// the service worker, so it SURVIVES the offscreen document being torn down and
// recreated on a failed attempt — that teardown is why the in-page attestor logs
// are gone by the time we report, and this snapshot is what replaces them.
export function formatAlgorithmDebug(debug: PrimusAlgorithmDebug | undefined): string | undefined {
  const details = debug?.details;
  if (!details) return undefined;
  const sanitize = (text: unknown): string =>
    String(text ?? '?')
      .replace(/[^A-Za-z0-9_]+/g, '_')
      .slice(0, 24) || '?';
  const seg = (name: string, step: PrimusAlgorithmStepDebug | undefined): string | undefined => {
    if (!step || (step.statusDescription === undefined && step.elapsed === undefined))
      return undefined;
    const elapsed =
      step.elapsed === undefined || !Number.isFinite(Number(step.elapsed))
        ? ''
        : `/${Math.round(Number(step.elapsed))}s`;
    return `${name}:${sanitize(step.statusDescription)}${elapsed}`;
  };
  const parts = [
    seg('init', details.initialization),
    seg('offline', details.offline),
    seg('online', details.online),
  ].filter(Boolean);
  return parts.length > 0 ? `algo=${parts.join(' ')}` : undefined;
}

// Read + format the attestor-engine snapshot for a failure report. Durable across
// the offscreen restart (it is chrome.storage.local, written by the algorithm).
export async function describeAlgorithmDebug(since = 0): Promise<string | undefined> {
  return formatAlgorithmDebug(await readPrimusAlgorithmDebug(since).catch(() => undefined));
}

const ENGINE_QUIET_AFTER_MS = 60_000;
const ENGINE_PHASE_LABELS = new Set([
  'init',
  'running',
  'done',
  'error',
  'failed',
  'pending',
  'stop',
  'running_pause',
]);

export type EngineStallKind = 'no_samples' | 'not_reporting' | 'no_progress' | 'advancing';

export interface EngineProgressTracker {
  tick(now: number): void;
  sample(debug: PrimusAlgorithmDebug | undefined, now: number): void;
  kind(now: number): EngineStallKind;
  stalledMessage(now: number): string;
  evidence(now: number): string;
}

function primitiveText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '?';
}

function stepSignature(step: PrimusAlgorithmStepDebug | undefined): string {
  if (!step || typeof step !== 'object') return '-';
  return `${primitiveText(step.statusDescription).slice(0, 32)}/${primitiveText(step.elapsed).slice(0, 16)}`;
}

function phaseLabel(step: PrimusAlgorithmStepDebug | undefined): string | undefined {
  if (!step || typeof step !== 'object') return undefined;
  const label = primitiveText(step.statusDescription).slice(0, 32).toLowerCase();
  return ENGINE_PHASE_LABELS.has(label) ? label : 'other';
}

function stepSeconds(step: PrimusAlgorithmStepDebug | undefined): number | undefined {
  if (!step || typeof step !== 'object') return undefined;
  const raw = step.elapsed;
  const elapsed =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.length <= 32 && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  return Number.isFinite(elapsed) && elapsed >= 0 ? Math.min(Math.round(elapsed), 9999) : undefined;
}

function ageSeconds(now: number, since: number | undefined): string {
  return since === undefined
    ? 'none'
    : `${Math.min(Math.max(0, Math.round((now - since) / 1000)), 9999)}s`;
}

export function createEngineProgressTracker(startedAt: number): EngineProgressTracker {
  let lastTickAt = startedAt;
  let maxTickGapMs = 0;
  let lastSampleStamp: number | undefined;
  let lastWriteAt: number | undefined;
  let samples = 0;
  let lastSignature: string | undefined;
  let lastChangeAt: number | undefined;
  let lastDebug: PrimusAlgorithmDebug | undefined;
  let lastInstance: string | undefined;
  let instanceSwitches = 0;
  const requestids = new Set<string>();

  const kind = (now: number): EngineStallKind => {
    if (lastWriteAt === undefined) return 'no_samples';
    if (now - lastWriteAt >= ENGINE_QUIET_AFTER_MS) return 'not_reporting';
    if (lastChangeAt !== undefined && now - lastChangeAt >= ENGINE_QUIET_AFTER_MS) {
      return 'no_progress';
    }
    return 'advancing';
  };

  const evidence = (now: number): string => {
    const parts = [
      `watch=${ageSeconds(now, startedAt)}`,
      `sample_age=${ageSeconds(now, lastWriteAt)}`,
      `change_age=${ageSeconds(now, lastChangeAt)}`,
      `tick_gap=${Math.min(Math.round(Math.max(maxTickGapMs, now - lastTickAt) / 1000), 9999)}s`,
      `samples=${Math.min(samples, 999)}`,
    ];
    if (lastInstance) {
      parts.push(`engine_switches=${Math.min(instanceSwitches, 99)}`);
    }
    if (requestids.size > 0) parts.push(`reqs=${Math.min(requestids.size, 99)}`);
    return parts.join(' ');
  };

  const lastPhase = (): string => {
    const details = lastDebug?.details;
    if (!details) return 'no Primus sample';
    const offlineSeconds = stepSeconds(details.offline);
    const offline = `offline ${phaseLabel(details.offline) ?? 'missing'}${
      offlineSeconds === undefined ? '' : ` at ${offlineSeconds}s`
    }`;
    const online = phaseLabel(details.online);
    return `last Primus sample: ${offline}${online ? `, online ${online}` : ''}`;
  };

  return {
    tick(now) {
      maxTickGapMs = Math.max(maxTickGapMs, now - lastTickAt);
      lastTickAt = now;
    },
    sample(debug, now) {
      if (!debug) return;
      const stamp =
        typeof debug.at === 'number' && Number.isFinite(debug.at) ? debug.at : undefined;
      if (stamp !== undefined && stamp === lastSampleStamp) return;
      const writtenAt = stamp === undefined ? now : Math.min(stamp, now);
      if (lastWriteAt !== undefined && writtenAt < lastWriteAt) return;
      lastSampleStamp = stamp;
      lastWriteAt = writtenAt;
      lastDebug = debug;
      samples += 1;
      const instance =
        typeof debug.instance === 'string' && debug.instance
          ? debug.instance.slice(0, 64)
          : undefined;
      if (instance) {
        if (lastInstance && instance !== lastInstance) instanceSwitches += 1;
        lastInstance = instance;
      }
      if (typeof debug.requestid === 'string' && debug.requestid && requestids.size < 100) {
        requestids.add(debug.requestid.slice(0, 64));
      }
      const details = debug.details;
      const signature = [
        stepSignature(details?.initialization),
        stepSignature(details?.offline),
        stepSignature(details?.online),
      ].join(' ');
      if (signature !== lastSignature) {
        lastSignature = signature;
        lastChangeAt = writtenAt;
      }
    },
    kind,
    stalledMessage(now) {
      const phase = lastPhase();
      const head =
        kind(now) === 'no_progress'
          ? 'Proof generation reports no progress'
          : kind(now) === 'advancing'
            ? 'Proof generation still running past the offline limit'
            : 'Proof generation stopped reporting progress';
      return `proof_engine_stalled: ${head} (${phase}) ${evidence(now)}`;
    },
    evidence,
  };
}

function safeTrack<T>(fallback: T, fn: () => T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function elapsedSecondsFromStep(step: PrimusAlgorithmStepDebug, fallbackMs: number): number {
  const elapsed = typeof step.elapsed === 'number' ? step.elapsed : Number(step.elapsed);
  if (Number.isFinite(elapsed) && elapsed >= 0) {
    return Math.round(elapsed);
  }
  return Math.round(fallbackMs / 1000);
}

export async function clearPrimusAttestationState(): Promise<void> {
  await chrome.storage.local
    .remove([...PRIMUS_ACTIVE_STATE_KEYS, PRIMUS_DISALLOW_TAB_CREATE_KEY])
    .catch(() => undefined);
}

function normalizeRecoveryError(waitError: unknown): unknown {
  if (isTabDetachedError(waitError)) return waitError;
  const message = waitError instanceof Error ? waitError.message : String(waitError);
  if (/has not been initialized/i.test(message)) {
    return new Error(`primus_algorithm_not_initialized (resumed after frame loss) ${message}`);
  }
  return isDetachedAttestationError(waitError) ? new Error(message) : waitError;
}

export async function resumeRunInFlight(
  detachedOptions: DetachedWaitOptions,
): Promise<Attestation | undefined> {
  try {
    return await waitForAttestingRun(PRIMUS_RESPONSE_TIMEOUT_MS, detachedOptions);
  } catch (waitError) {
    throw normalizeRecoveryError(waitError);
  }
}

async function resolveCurrentRunRequest(
  detachedOptions: DetachedWaitOptions,
): Promise<Attestation | undefined> {
  try {
    return await awaitCurrentRunRequest(PRIMUS_RESPONSE_TIMEOUT_MS, detachedOptions);
  } catch (waitError) {
    throw normalizeRecoveryError(waitError);
  }
}

async function executeAttestationWithTabCreatePolicy(
  tabId: number,
  payload: PrimusStartPayload,
  detachedOptions: DetachedWaitOptions = {},
): Promise<Attestation> {
  try {
    return await executeAttestation(tabId, payload, true, detachedOptions);
  } catch (error) {
    if (!isPrimusBusyError(error)) throw error;
    const inFlight = await resumeRunInFlight(detachedOptions);
    if (!inFlight) throw error;
    return inFlight;
  }
}

function watchTabRemoval(tabId: number, onRemoved: () => void): () => void {
  const listener = (removedTabId: number) => {
    if (removedTabId === tabId) onRemoved();
  };
  chrome.tabs.onRemoved.addListener(listener);
  return () => chrome.tabs.onRemoved.removeListener(listener);
}

export async function readJsonFromVerifierPage<T>(
  guideUrl: string,
  requestPath: string,
  options: RunAttestationOptions = {},
): Promise<{ ok: boolean; status: number; value: T | null }> {
  if (requestPath !== '__kaito_preflight_x_analytics__') {
    throw new Error(`unsupported_verifier_preflight:${requestPath}`);
  }
  const tabId = await ensureVerifierTab(guideUrl, options);
  await options.onTargetTab?.(tabId);
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [requestPath],
    func: async (path: string) => {
      if (path === '__kaito_preflight_x_analytics__') {
        if (!location.hostname.endsWith('x.com')) {
          return {
            ok: true,
            status: 200,
            value: { reason: 'wrong_host', host: location.hostname },
          };
        }
        const ct0 = document.cookie
          .split('; ')
          .find((entry) => entry.startsWith('ct0='))
          ?.slice(4);
        if (!ct0) {
          return { ok: true, status: 200, value: { reason: 'not_signed_in' } };
        }
        const twid = document.cookie
          .split('; ')
          .find((entry) => entry.startsWith('twid='))
          ?.slice(5);
        const viewerMatch = twid ? /^u(?:=|%3D)(\d+)$/i.exec(twid) : null;
        const viewerId = viewerMatch ? viewerMatch[1] : null;

        const BEARER =
          'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
        const DAY = 86_400_000;
        const midnight = new Date();
        midnight.setUTCHours(0, 0, 0, 0);
        const to = midnight.getTime() + DAY;
        const from = to - 7 * DAY;
        const iso = (ms: number) => new Date(ms).toISOString();
        const variables = {
          current_from: from,
          current_from_iso: iso(from),
          current_to: to,
          current_to_iso: iso(to),
          prev_from: from - 7 * DAY,
          prev_from_iso: iso(from - 7 * DAY),
          prev_to: from,
          prev_to_iso: iso(from),
          backfill_from: to - 2 * DAY,
          backfill_to: to,
          show_verified_followers: true,
        };
        const response = await fetch(
          'https://x.com/i/api/graphql/_P1caq0YB4SVuEtFLPDMfQ/accountOverviewDailyQuery?variables=' +
            encodeURIComponent(JSON.stringify(variables)),
          {
            credentials: 'include',
            cache: 'no-store',
            headers: {
              authorization: BEARER,
              'x-csrf-token': ct0,
              'x-twitter-auth-type': 'OAuth2Session',
              'x-twitter-active-user': 'yes',
            },
          },
        );
        const text = await response.text();
        let parsed: any = null;
        try {
          parsed = JSON.parse(text);
        } catch {}
        const errors: string[] = Array.isArray(parsed?.errors)
          ? parsed.errors.map((entry: { message?: unknown }) => String(entry?.message ?? ''))
          : [];

        let creatorRewards: { status: number; jfTag?: string; body?: string } | null = null;
        try {
          const page = await fetch('https://x.com/i/jfapi/creators/original_content_rewards', {
            credentials: 'include',
            cache: 'no-store',
            headers: {
              authorization: BEARER,
              'x-csrf-token': ct0,
              'x-twitter-auth-type': 'OAuth2Session',
              'x-twitter-active-user': 'yes',
              'x-twitter-client-language': 'en',
            },
          });
          creatorRewards = { status: page.status };
          const bytes = new Uint8Array(await page.arrayBuffer());
          if (page.ok && bytes.length > 0 && bytes.length <= 64 * 1024) {
            let binary = '';
            for (let i = 0; i < bytes.length; i += 0x8000) {
              binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
            }
            creatorRewards.body = btoa(binary);
            const jfTag = page.headers.get('x-jf-tag');
            if (jfTag) creatorRewards.jfTag = jfTag;
          }
        } catch {}

        return {
          ok: true,
          status: 200,
          value: {
            viewerId,
            overview: { ok: response.ok, status: response.status, errors },
            hasSeries: Array.isArray(
              parsed?.data?.viewer_v2?.user_results?.result?.current_time_series,
            ),
            creatorRewards,
          },
        };
      }

      return { ok: false, status: 0, value: { reason: 'unsupported_preflight_path', path } };
    },
  });

  const payload = unwrapInjectionResult(result, 'verifier_page_fetch_failed');
  return payload as { ok: boolean; status: number; value: T | null };
}

export function getPrimusTemplateTargetUrls(template?: PrimusTemplateMetadata): string[] {
  return getPrimusTemplateTargets(template).map((target) => target.urlExpression);
}

export function getPrimusTemplateTargets(
  template?: PrimusTemplateMetadata,
): PrimusTemplateTarget[] {
  return getTargetEntries(template).map((entry) => ({
    url: exactUrlFromTargetExpression(entry.expression),
    urlExpression: entry.expression,
  }));
}

function parseSignedRequest(value: string, template?: PrimusTemplateMetadata): PrimusStartPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new Error('signed_request_invalid_json');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('signed_request_invalid_payload');
  }

  const payload = parsed as SignedRequestPayload;
  if (!payload.attRequest || typeof payload.attRequest !== 'object') {
    throw new Error('signed_request_missing_att_request');
  }

  const kaitoRawAttRequest = extractAttRequestJson(value);
  return template
    ? { ...payload, kaitoRawAttRequest, kaitoTemplate: template }
    : { ...payload, kaitoRawAttRequest };
}

function extractAttRequestJson(value: string): string {
  const match = /"attRequest"\s*:/.exec(value);
  if (!match) {
    throw new Error('signed_request_missing_att_request');
  }

  let index = match.index + match[0].length;
  while (/\s/.test(value[index] || '')) {
    index += 1;
  }

  if (value[index] !== '{') {
    throw new Error('signed_request_att_request_not_object');
  }

  const start = index;
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (; index < value.length; index += 1) {
    const char = value[index];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === '{') {
      depth += 1;
      continue;
    }
    if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        return value.slice(start, index + 1);
      }
    }
  }

  throw new Error('signed_request_att_request_unclosed');
}

async function ensureVerifierTab(
  guideUrl: string,
  options: RunAttestationOptions = {},
): Promise<number> {
  const tabId = await ensureVerifierTabUnprotected(guideUrl, options);
  await keepAttestationWorkerAlive(tabId);
  return tabId;
}

async function ensureVerifierTabUnprotected(
  guideUrl: string,
  options: RunAttestationOptions = {},
): Promise<number> {
  const tabKey = `${verifierTabKey(guideUrl)}:${options.windowId ?? 'any'}`;
  if (options.tabId !== undefined) {
    return ensureSpecifiedVerifierTab(guideUrl, tabKey, options.tabId, options);
  }

  if (!options.forceCreateTab) {
    const creating = verifierTabCreations.get(tabKey);
    if (creating) {
      return creating;
    }
  }

  const creation = ensureVerifierTabOnce(guideUrl, tabKey, options).finally(() => {
    verifierTabCreations.delete(tabKey);
  });
  verifierTabCreations.set(tabKey, creation);
  return creation;
}

async function ensureSpecifiedVerifierTab(
  guideUrl: string,
  tabKey: string,
  tabId: number,
  options: RunAttestationOptions = {},
): Promise<number> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab) {
    throw new Error('auto_verifier_tab_missing');
  }
  if (!verifierUrlMatches(tab.url || tab.pendingUrl, guideUrl)) {
    throw new Error('auto_verifier_tab_mismatch');
  }

  verifierTabsByKey.set(tabKey, tabId);
  await options.onTargetTab?.(tabId);
  if (options.attachDuringNavigation) {
    await ensureFreshBridgeScriptsDuringNavigation(tabId);
    return tabId;
  }

  await waitForTabToOpen(tabId, () =>
    options.onProgress?.('opening_page', OPENING_PAGE_SLOW_MESSAGE),
  );
  await ensureFreshBridgeScripts(tabId);
  return tabId;
}

async function activateTab(tab: chrome.tabs.Tab): Promise<boolean> {
  if (tab.id === undefined) return false;
  await chrome.tabs.update(tab.id, { active: true }).catch(() => undefined);
  if (tab.windowId !== undefined) {
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
  }
  const current = await chrome.tabs.get(tab.id).catch(() => undefined);
  return current?.active === true;
}

async function ensureVerifierTabOnce(
  guideUrl: string,
  tabKey: string,
  options: RunAttestationOptions,
): Promise<number> {
  const existing = options.forceCreateTab
    ? undefined
    : await findVerifierTab(guideUrl, tabKey, options.windowId);
  const reusable =
    existing?.id !== undefined && (options.silent || (await activateTab(existing)))
      ? existing
      : undefined;
  if (reusable?.id !== undefined) {
    verifierTabsByKey.set(tabKey, reusable.id);
    await options.onTargetTab?.(reusable.id);
    const existingId = reusable.id;
    await waitForTabToOpen(existingId, () =>
      options.onProgress?.('opening_page', OPENING_PAGE_SLOW_MESSAGE),
    );
    await ensureFreshBridgeScripts(existingId);
    return existingId;
  }

  if (options.allowCreateTab === false) {
    throw new Error('auto_verifier_tab_missing');
  }

  const replaced = options.forceCreateTab ? verifierTabsByKey.get(tabKey) : undefined;
  const windowId = await liveWindowId(options.windowId);
  const created = await retryTransientTab(() => {
    throwIfCanceled(options.isCanceled);
    return chrome.tabs.create({ url: guideUrl, active: !options.silent, windowId });
  });
  if (typeof created.id !== 'number') {
    throw new Error('verifier_tab_create_failed');
  }
  verifierTabsByKey.set(tabKey, created.id);
  extensionCreatedTabs.add(created.id);
  await options.onTargetTab?.(created.id);
  if (replaced !== undefined && replaced !== created.id && extensionCreatedTabs.has(replaced)) {
    extensionCreatedTabs.delete(replaced);
    void chrome.tabs.remove(replaced).catch(() => undefined);
  }
  if (options.attachDuringNavigation) {
    await ensureFreshBridgeScriptsDuringNavigation(created.id);
    return created.id;
  }
  await waitForTabToOpen(created.id, () =>
    options.onProgress?.('opening_page', OPENING_PAGE_SLOW_MESSAGE),
  );
  await ensureFreshBridgeScripts(created.id);
  return created.id;
}

async function preferVerifierTabWithTargetData(
  guideUrl: string,
  currentTabId: number,
  template?: PrimusTemplateMetadata,
  options: RunAttestationOptions = {},
): Promise<number> {
  const targets = getPrimusTemplateTargetUrls(template);
  if (targets.length === 0) {
    return currentTabId;
  }

  const tabs = await chrome.tabs
    .query(options.windowId === undefined ? {} : { windowId: options.windowId })
    .catch(() => []);
  const matches = tabs.filter(
    (tab) => tab.id !== undefined && verifierUrlMatches(tab.url || tab.pendingUrl, guideUrl),
  );
  const ordered = [
    ...matches.filter((tab) => tab.id === currentTabId),
    ...matches.filter((tab) => tab.active && tab.id !== currentTabId),
    ...matches.filter((tab) => !tab.active && tab.id !== currentTabId),
  ];

  for (const tab of ordered) {
    if (tab.id === undefined) {
      continue;
    }
    const urls = await collectTargetFetchUrls(tab.id, template);
    if (urls.length >= targets.length) {
      verifierTabsByKey.set(`${verifierTabKey(guideUrl)}:${options.windowId ?? 'any'}`, tab.id);
      if (!options.silent) {
        await chrome.tabs.update(tab.id, { active: true }).catch(() => undefined);
        if (tab.windowId !== undefined) {
          await chrome.windows.update(tab.windowId, { focused: true }).catch(() => undefined);
        }
      }
      await ensureFreshBridgeScripts(tab.id).catch(() => undefined);
      logDev('selected verifier tab with target data', { tabId: tab.id, urls });
      return tab.id;
    }
  }

  return currentTabId;
}

export function isExtensionCreatedVerifierTab(tabId: number): boolean {
  return extensionCreatedTabs.has(tabId);
}

chrome.tabs?.onRemoved.addListener((tabId) => {
  tabsWithFreshBridge.delete(tabId);
  extensionCreatedTabs.delete(tabId);
  for (const [key, cachedTabId] of verifierTabsByKey) {
    if (cachedTabId === tabId) {
      verifierTabsByKey.delete(key);
    }
  }
});

chrome.tabs?.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading' || changeInfo.url) {
    tabsWithFreshBridge.delete(tabId);
  }
});

async function findVerifierTab(
  guideUrl: string,
  tabKey: string,
  windowId?: number,
): Promise<chrome.tabs.Tab | undefined> {
  const tabs = await chrome.tabs.query(windowId === undefined ? {} : { windowId });
  const matches = tabs.filter((tab) => verifierUrlMatches(tab.url || tab.pendingUrl, guideUrl));
  const activeMatch = matches.find((tab) => tab.active);
  if (activeMatch) {
    return activeMatch;
  }

  const cachedTabId = verifierTabsByKey.get(tabKey);
  if (cachedTabId !== undefined) {
    const candidate = await chrome.tabs.get(cachedTabId).catch(() => undefined);
    const cached =
      windowId === undefined || candidate?.windowId === windowId ? candidate : undefined;
    if (cached && verifierUrlMatches(cached.url || cached.pendingUrl, guideUrl)) {
      return cached;
    }

    if (
      cached &&
      extensionCreatedTabs.has(cachedTabId) &&
      verifierOriginMatches(cached.url || cached.pendingUrl, guideUrl)
    ) {
      logDev('reusing extension-created verifier tab whose SPA route moved', {
        tabId: cachedTabId,
        url: cached.url || cached.pendingUrl,
        guideUrl,
      });
      if (optionalPatternsForUrl(guideUrl).length === 0) return cached;
      const back = await chrome.tabs.update(cachedTabId, { url: guideUrl }).catch(() => undefined);
      if (back) return back;
    }
    verifierTabsByKey.delete(tabKey);
  }

  return matches[0];
}

async function liveWindowId(windowId: number | undefined): Promise<number | undefined> {
  if (windowId === undefined) return undefined;
  const window = await chrome.windows.get(windowId).catch(() => undefined);
  return window?.id;
}

const DOCUMENT_READY_POLL_MS = 2_000;
const X_INTERACTIVE_GRACE_MS = 10_000;

async function documentReady(tabId: number): Promise<boolean> {
  const tab = await chrome.tabs.get(tabId).catch(() => undefined);
  if (!tab || tab.pendingUrl || !isHttpUrl(tab.url)) return false;
  const [result] = await chrome.scripting
    .executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => ({
        state: document.readyState,
        href: location.href,
        age: Date.now() - performance.timeOrigin,
      }),
    })
    .catch(() => []);
  const page = result?.result as { state?: string; href?: string; age?: number } | undefined;
  if (!page || page.href !== tab.url) return false;
  return (
    page.state === 'complete' ||
    (isXUrl(tab.url) && page.state === 'interactive' && (page.age ?? 0) >= X_INTERACTIVE_GRACE_MS)
  );
}

function isHttpUrl(url: string | undefined): boolean {
  return /^https?:\/\//.test(url ?? '');
}

function isXUrl(url: string | undefined): boolean {
  try {
    const host = new URL(url || '').hostname;
    return host === 'x.com' || host.endsWith('.x.com');
  } catch {
    return false;
  }
}

async function waitForTabToOpen(
  tabId: number,
  onSlow?: () => void,
  budget = { openMs: TAB_OPEN_TIMEOUT_MS, slowAfterMs: TAB_OPEN_SLOW_AFTER_MS },
): Promise<void> {
  const deadline = Date.now() + budget.openMs;
  const slowTimer = onSlow ? setTimeout(onSlow, budget.slowAfterMs) : undefined;
  try {
    await waitForTabReady(tabId, deadline);
    await waitForTabToSettle(tabId, deadline);
  } finally {
    clearTimeout(slowTimer);
  }
}

async function waitForTabReady(
  tabId: number,
  deadline = Date.now() + TAB_OPEN_TIMEOUT_MS,
): Promise<void> {
  const tab = await chrome.tabs.get(tabId);
  if (tab.status === 'complete' && !tab.pendingUrl) {
    return;
  }

  const waitStartedAt = Date.now();
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let poll: ReturnType<typeof setInterval> | undefined;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (poll !== undefined) clearInterval(poll);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      outcome();
    };
    const timer = setTimeout(
      () => {
        void describeTabForLog(tabId, undefined, waitStartedAt)
          .catch(() => 'page=unknown')
          .then((page) => finish(() => reject(new Error(`verifier_tab_load_timeout ${page}`))));
      },
      Math.max(0, deadline - Date.now()),
    );

    const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.OnUpdatedInfo) => {
      if (updatedTabId !== tabId || changeInfo.status !== 'complete') {
        return;
      }
      void chrome.tabs
        .get(tabId)
        .then((current) => {
          if (current.status === 'complete' && !current.pendingUrl) finish(resolve);
        })
        .catch(() => undefined);
    };

    chrome.tabs.onUpdated.addListener(onUpdated);
    void chrome.tabs
      .get(tabId)
      .then((current) => {
        if (current.status === 'complete' && !current.pendingUrl) finish(resolve);
      })
      .catch(() => undefined);
    poll = setInterval(() => {
      void documentReady(tabId).then((ready) => {
        if (ready) finish(resolve);
      });
    }, DOCUMENT_READY_POLL_MS);
  });
}

async function waitForTabToSettle(tabId: number, openDeadline?: number): Promise<void> {
  let previousUrl = '';
  const deadline = Math.min(
    Date.now() + TAB_SETTLE_MAX_MS,
    openDeadline ?? Number.POSITIVE_INFINITY,
  );

  while (Date.now() < deadline) {
    await waitForTabReady(tabId, openDeadline);
    const before = await chrome.tabs.get(tabId);
    previousUrl = before.url || previousUrl;
    await delay(POST_NAVIGATION_SETTLE_MS);
    const after = await chrome.tabs.get(tabId);
    const ready =
      !after.pendingUrl && (after.status === 'complete' || (await documentReady(tabId)));
    if (ready && after.url === previousUrl) {
      return;
    }
    await delay(TAB_STABLE_POLL_MS);
  }

  logDev('tab did not fully settle before attestation; continuing', { tabId, url: previousUrl });
}

function getTemplateDataSource(template?: PrimusTemplateMetadata): string {
  const withDataSourceId = template as
    | (PrimusTemplateMetadata & { dataSourceId?: unknown })
    | undefined;
  return String(template?.dataSource || withDataSourceId?.dataSourceId || '').toLowerCase();
}

function shouldPrepareTargetDataBeforeAttestation(options: RunAttestationOptions): boolean {
  if (options.waitForTargetData === false) {
    return false;
  }
  return Boolean(options.silent);
}

async function ensurePrimusBridge(
  tabId: number,
  options: { allowReinject?: boolean; waitMs?: number } = {},
): Promise<void> {
  const waitMs = options.waitMs ?? BRIDGE_READY_WAIT_MS;
  if (options.allowReinject) {
    tabsWithFreshBridge.delete(tabId);
    await injectFreshBridgeScripts(tabId);
    if (await pollPrimusBridgeReady(tabId, waitMs)) {
      return;
    }
  }

  await ensureFreshBridgeScripts(tabId);
  if (await pollPrimusBridgeReady(tabId, waitMs)) {
    return;
  }

  if (options.allowReinject) {
    logDev('primus bridge not ready; forcing re-injection into settled tab', { tabId });
    tabsWithFreshBridge.delete(tabId);
    await injectFreshBridgeScripts(tabId);
    if (await pollPrimusBridgeReady(tabId, waitMs)) {
      return;
    }
  }

  throw new Error('primus_bridge_unavailable');
}

async function pollPrimusBridgeReady(tabId: number, waitMs: number): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  const generation = await bridgeGeneration();
  while (Date.now() < deadline) {
    if (await probePrimusBridge(tabId, generation)) {
      return true;
    }
    await delay(BRIDGE_READY_POLL_MS);
  }
  return false;
}

async function waitForTargetDataReady(
  tabId: number,
  template?: PrimusTemplateMetadata,
  isCanceled?: () => boolean,
): Promise<void> {
  const probes = getTargetDataProbes(template);
  const targetUrls = getPrimusTemplateTargetUrls(template);

  forgetObservedTargetUrls(tabId);

  const stopObserving = observeTargetUrls(
    tabId,
    probes.length > 0 ? probes : targetUrls.map((url) => ({ url, paths: [] })),
  );
  try {
    await requestGraphqlPrefetch(tabId, template);
    await pollTargetDataReady(tabId, template, probes, targetUrls, isCanceled);
  } finally {
    stopObserving();
  }
}

async function pollTargetDataReady(
  tabId: number,
  template: PrimusTemplateMetadata | undefined,
  probes: TargetDataProbe[],
  targetUrls: string[],
  isCanceled?: () => boolean,
): Promise<void> {
  if (targetUrls.length > 0) {
    const urls = await collectTargetFetchUrls(tabId, template);
    if (urls.length >= targetUrls.length) {
      logDev('target verifier requests already present', { tabId, urls });
      return;
    }
  }

  if (probes.length === 0) {
    await waitForTargetResourceEntries(tabId, targetUrls, isCanceled);
    return;
  }

  const deadline = Date.now() + TARGET_DATA_READY_TIMEOUT_MS;
  let lastError = '';
  while (Date.now() < deadline) {
    throwIfCanceled(isCanceled);
    try {
      const result = await probeTargetData(tabId, probes);
      if (result.ready) {
        logDev('target verifier data is ready', { tabId, urls: probes.map((probe) => probe.url) });
        return;
      }
      lastError = result.reason || lastError;
    } catch (error) {
      if (isTransientFrameError(error)) {
        await waitForTabToSettle(tabId).catch(() => undefined);
      }
      lastError = error instanceof Error ? error.message : String(error);
    }

    logDev('waiting for target verifier data before attestation', {
      tabId,
      reason: lastError,
      urls: probes.map((probe) => probe.url),
    });
    const remainingMs = Math.max(0, deadline - Date.now());
    const sawTargetRequest = await waitForTargetRequestEvent(
      tabId,
      probes,
      Math.min(TARGET_DATA_READY_POLL_MS, remainingMs),
    );
    if (sawTargetRequest) {
      logDev('target verifier request observed', { tabId, urls: probes.map((probe) => probe.url) });
      return;
    }
  }

  throw new Error(
    `target_data_not_ready: ${lastError || 'timed out waiting for verifier page login data'}`,
  );
}

async function waitForTargetResourceEntries(
  tabId: number,
  targetExpressions: string[],
  isCanceled?: () => boolean,
): Promise<void> {
  if (targetExpressions.length === 0) {
    return;
  }

  const deadline = Date.now() + TARGET_DATA_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    throwIfCanceled(isCanceled);

    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    if (!tab) {
      throw new Error('target_data_not_ready: verifier tab was closed');
    }

    try {
      const urls = await collectTargetFetchUrls(tabId, {
        dataSourceTemplate: JSON.stringify(
          targetExpressions.map((expression) => ({
            requestTemplate: { targetUrlExpression: expression, method: 'GET' },
            responseTemplate: [],
          })),
        ),
      } as PrimusTemplateMetadata);

      if (urls.length >= 1) {
        if (urls.length < targetExpressions.length) {
          logDev('proceeding with partial verifier target requests', {
            tabId,
            found: urls.length,
            declared: targetExpressions.length,
          });
        }
        return;
      }
      logDev('waiting for verifier page target requests', {
        tabId,
        found: urls.length,
        expected: targetExpressions.length,
      });
    } catch (error) {
      if (isTransientFrameError(error)) {
        await waitForTabToSettle(tabId).catch(() => undefined);
      }
      logDev('waiting for verifier page target requests failed', {
        tabId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    await delay(TARGET_DATA_READY_POLL_MS);
  }

  throw new Error('target_data_not_ready: timed out waiting for verifier page target requests');
}

const observedTargetUrls = new Map<string, string>();

function observedTargetUrlKey(tabId: number, expression: string): string {
  return `${tabId}|${expression}`;
}

function recordObservedTargetUrl(tabId: number, expression: string, url: string): void {
  observedTargetUrls.set(observedTargetUrlKey(tabId, expression), url);
}

function forgetObservedTargetUrls(tabId: number): void {
  for (const key of observedTargetUrls.keys()) {
    if (key.startsWith(`${tabId}|`)) {
      observedTargetUrls.delete(key);
    }
  }
}

const GRAPHQL_PREFETCH_DATA_SOURCE = 'x';

const X_PREFETCH_FIXED_PATHS: Record<string, string> = {
  '/i/jfapi/creators/original_content_rewards': 'originalContentRewards',
};

function xPrefetchOperation(expression: string): string | undefined {
  const match = /\/graphql\/[^/]*\/([A-Za-z0-9_]+)/.exec(expression);
  if (match) return match[1];
  return Object.entries(X_PREFETCH_FIXED_PATHS).find(([path]) => expression.includes(path))?.[1];
}

function graphqlPrefetchOperations(template?: PrimusTemplateMetadata): string[] {
  const names = new Set<string>();
  for (const entry of getTargetEntries(template)) {
    const operation = xPrefetchOperation(entry.expression);
    if (operation) names.add(operation);
  }
  return [...names];
}

function xPrefetchOwnedExpressions(template?: PrimusTemplateMetadata): string[] {
  if (getTemplateDataSource(template) !== GRAPHQL_PREFETCH_DATA_SOURCE) return [];
  return getTargetEntries(template)
    .map((entry) => entry.expression)
    .filter((expression) => {
      const operation = xPrefetchOperation(expression);
      return (
        operation !== undefined &&
        (X_PREFETCH_OPERATION_NAMES as readonly string[]).includes(operation)
      );
    });
}

const PRIMUS_PAGE_DECODE_DEBUG_KEY = 'kaitoPageDecodeInitDebug';

async function requestGraphqlPrefetch(
  tabId: number,
  template?: PrimusTemplateMetadata,
): Promise<void> {
  if (getTemplateDataSource(template) !== GRAPHQL_PREFETCH_DATA_SOURCE) {
    return;
  }
  const operations = graphqlPrefetchOperations(template);
  if (operations.length === 0) {
    return;
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [GRAPHQL_PREFETCH_REQUEST_MESSAGE, operations],
      func: (source: string, ops: string[]) => {
        for (const operation of ops) {
          window.postMessage({ source, operation }, window.location.origin);
        }
      },
    });
    logDev('asked the x.com page for a GraphQL prefetch', { tabId, operations });
  } catch (error) {
    logDev('asking the x.com page for a GraphQL prefetch failed', {
      tabId,
      operations,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function watchPrimusInterceptionStart(
  tabId: number,
  template?: PrimusTemplateMetadata,
): () => void {
  const dataSource = getTemplateDataSource(template);
  const refire = dataSource === GRAPHQL_PREFETCH_DATA_SOURCE ? requestGraphqlPrefetch : undefined;
  if (!chrome.storage?.onChanged) {
    return () => undefined;
  }

  const onChanged = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
    if (areaName !== 'local') {
      return;
    }
    const debug = changes[PRIMUS_PAGE_DECODE_DEBUG_KEY]?.newValue as
      | { stage?: unknown; tabId?: unknown }
      | undefined;

    if (debug?.stage !== 'data_source_tab_ready') {
      return;
    }
    const pageTabId = typeof debug.tabId === 'number' ? debug.tabId : tabId;
    void keepAttestationWorkerAlive(pageTabId);
    if (refire) {
      logDev('primus interception started; re-firing target requests', {
        tabId,
        pageTabId,
        dataSource,
      });
      void refire(pageTabId, template);
    }
  };

  chrome.storage.onChanged.addListener(onChanged);
  return () => chrome.storage.onChanged.removeListener(onChanged);
}

function observeTargetUrls(tabId: number, probes: TargetDataProbe[]): () => void {
  const urlPatterns = getWebRequestUrlPatterns(probes);
  if (!chrome.webRequest?.onCompleted || urlPatterns.length === 0) {
    return () => undefined;
  }

  const onCompleted = (details: chrome.webRequest.OnCompletedDetails) => {
    if (details.tabId !== tabId || details.statusCode < 200 || details.statusCode >= 300) {
      return;
    }
    for (const probe of probes) {
      if (targetUrlMatches(details.url, probe.url)) {
        recordObservedTargetUrl(tabId, probe.url, details.url);
      }
    }
  };

  chrome.webRequest.onCompleted.addListener(onCompleted, { tabId, urls: urlPatterns });
  return () => chrome.webRequest.onCompleted.removeListener(onCompleted);
}

async function collectTargetFetchUrls(
  tabId: number,
  template?: PrimusTemplateMetadata,
): Promise<string[]> {
  const targets = getPrimusTemplateTargetUrls(template);
  if (targets.length === 0) {
    return [];
  }

  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [targets],
      func: (targetExpressions: string[]) => {
        const exactUrlFromExpression = (value: string): string | undefined => {
          let expression = value.trim();
          expression = expression.replace(/\(\?:\\\?\.\*\)\?\$$/, '');
          expression = expression.replace(/\$$/, '');
          if (!/^https?:\/\//.test(expression)) {
            return undefined;
          }
          if (/\\[dwsbDWSB]/.test(expression)) {
            return undefined;
          }
          if (/(?<!\\)[()[\]{}|+*?^$]/.test(expression)) {
            return undefined;
          }
          return expression.replace(/\\(.)/g, '$1');
        };

        const matches = (actualUrl: string, expectedUrl: string): boolean => {
          const exactUrl = exactUrlFromExpression(expectedUrl);
          if (exactUrl) {
            return actualUrl === exactUrl || actualUrl.startsWith(`${exactUrl}?`);
          }
          try {
            return new RegExp(`^${expectedUrl}`).test(actualUrl);
          } catch {
            return actualUrl === expectedUrl || actualUrl.startsWith(`${expectedUrl}?`);
          }
        };

        const resourceUrls = performance
          .getEntriesByType('resource')
          .map((entry) => entry.name)
          .filter((url) => /^https?:\/\//.test(url));
        const resolved = new Set<string>();
        for (const target of targetExpressions) {
          const exactUrl = exactUrlFromExpression(target);
          if (exactUrl) {
            resolved.add(exactUrl);
            continue;
          }
          const resourceUrl = [...resourceUrls].reverse().find((url) => matches(url, target));
          if (resourceUrl) {
            resolved.add(resourceUrl);
          }
        }
        return [...resolved];
      },
    });
    const urls = unwrapInjectionResult<string[]>(result, 'target_fetch_url_collect_failed').filter(
      (url) => typeof url === 'string' && /^https?:\/\//.test(url),
    );

    const resolved = [...urls];
    for (const target of targets) {
      if (resolved.some((url) => targetUrlMatches(url, target))) {
        continue;
      }
      const observed = observedTargetUrls.get(observedTargetUrlKey(tabId, target));
      if (observed) {
        logDev('resolved target fetch url from webRequest instead of the timing buffer', {
          tabId,
          target,
          url: observed,
        });
        resolved.push(observed);
      }
    }

    logDev('collected target fetch urls for Primus reuse', { tabId, urls: resolved });
    return resolved;
  } catch (error) {
    logDev('collect target fetch urls failed; falling back to Primus tab flow', {
      tabId,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

function getTargetEntries(template?: PrimusTemplateMetadata): Array<{
  expression: string;
  responseTemplate: NonNullable<DataSourceRequestTemplate['responseTemplate']>;
}> {
  if (!template?.dataSourceTemplate) {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(template.dataSourceTemplate);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }

  const entries: Array<{
    expression: string;
    responseTemplate: NonNullable<DataSourceRequestTemplate['responseTemplate']>;
  }> = [];
  for (const entry of parsed as DataSourceRequestTemplate[]) {
    const method = String(entry?.requestTemplate?.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      continue;
    }

    const expression = entry?.requestTemplate?.targetUrlExpression;
    if (typeof expression !== 'string' || expression.length === 0) {
      continue;
    }

    entries.push({
      expression,
      responseTemplate: entry.responseTemplate || [],
    });
  }

  return entries;
}

function getTargetDataProbes(template?: PrimusTemplateMetadata): TargetDataProbe[] {
  return getTargetEntries(template).map((entry) => ({
    url: entry.expression,
    paths: getSimpleJsonPaths(entry.responseTemplate),
  }));
}

function exactUrlFromTargetExpression(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0) {
    return undefined;
  }

  let expression = value.trim();
  expression = expression.replace(/\(\?:\\\?\.\*\)\?\$$/, '');
  expression = expression.replace(/\$$/, '');
  expression = expression.replace(/\\\./g, '.');
  expression = expression.replace(/\\\//g, '/');

  if (!/^https?:\/\//.test(expression)) {
    return undefined;
  }
  if (/[()[\]{}|+*?^$]/.test(expression)) {
    return undefined;
  }

  return expression;
}

function getSimpleJsonPaths(
  responseTemplates: NonNullable<DataSourceRequestTemplate['responseTemplate']>,
): string[] {
  const paths: string[] = [];
  for (const response of responseTemplates) {
    const expression = response?.resolver?.expression;
    if (typeof expression === 'string' && /^\$((\.[A-Za-z0-9_$-]+)+)$/.test(expression)) {
      paths.push(expression);
    }
  }
  return paths;
}

async function probeTargetData(
  tabId: number,
  probes: TargetDataProbe[],
): Promise<{ ready: boolean; reason?: string }> {
  const [result] = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [probes],
    func: async (targetProbes: TargetDataProbe[]) => {
      const readPath = (value: unknown, path: string): unknown => {
        if (!path.startsWith('$.')) {
          return undefined;
        }
        return path
          .slice(2)
          .split('.')
          .reduce<unknown>((current, key) => {
            if (!current || typeof current !== 'object') {
              return undefined;
            }
            return (current as Record<string, unknown>)[key];
          }, value);
      };

      for (const probe of targetProbes) {
        const exactUrlFromExpression = (value: string): string | undefined => {
          let expression = value.trim();
          expression = expression.replace(/\(\?:\\\?\.\*\)\?\$$/, '');
          expression = expression.replace(/\$$/, '');
          if (!/^https?:\/\//.test(expression)) {
            return undefined;
          }
          if (/\\[dwsbDWSB]/.test(expression)) {
            return undefined;
          }
          if (/(?<!\\)[()[\]{}|+*?^$]/.test(expression)) {
            return undefined;
          }
          return expression.replace(/\\(.)/g, '$1');
        };
        const targetUrlMatches = (actualUrl: string, expectedUrl: string): boolean => {
          const exactUrl = exactUrlFromExpression(expectedUrl);
          if (exactUrl) {
            return actualUrl === exactUrl || actualUrl.startsWith(`${exactUrl}?`);
          }
          try {
            return new RegExp(`^${expectedUrl}`).test(actualUrl);
          } catch {
            return actualUrl === expectedUrl || actualUrl.startsWith(`${expectedUrl}?`);
          }
        };
        const resourceUrls = performance
          .getEntriesByType('resource')
          .map((entry) => entry.name)
          .filter((url) => /^https?:\/\//.test(url));
        const pageRequestUrl = [...resourceUrls]
          .reverse()
          .find((url) => targetUrlMatches(url, probe.url));
        const fetchUrl = pageRequestUrl || exactUrlFromExpression(probe.url);
        const sawPageRequest = Boolean(pageRequestUrl);

        if (!fetchUrl) {
          return { ready: false, reason: `${probe.url} not requested by page yet` };
        }

        let response: Response;
        try {
          response = await fetch(fetchUrl, {
            credentials: 'include',
            cache: 'no-store',
          });
        } catch (error) {
          if (sawPageRequest) {
            continue;
          }
          return {
            ready: false,
            reason: `${probe.url} not requested by page yet (${error instanceof Error ? error.message : String(error)})`,
          };
        }

        if (!response.ok) {
          if (sawPageRequest) {
            continue;
          }
          return { ready: false, reason: `${probe.url} returned ${response.status}` };
        }

        if (probe.paths.length === 0) {
          continue;
        }

        let body: unknown;
        try {
          body = await response.json();
        } catch {
          return { ready: false, reason: `${probe.url} did not return JSON` };
        }

        const missing = probe.paths.filter((path) => readPath(body, path) === undefined);
        if (missing.length > 0) {
          return { ready: false, reason: `${probe.url} missing ${missing.slice(0, 3).join(', ')}` };
        }
      }

      return { ready: true };
    },
  });

  return unwrapInjectionResult(result, 'target_data_probe_failed');
}

function waitForTargetRequestEvent(
  tabId: number,
  probes: TargetDataProbe[],
  timeoutMs: number,
): Promise<boolean> {
  if (!chrome.webRequest?.onCompleted || timeoutMs <= 0) {
    return delay(timeoutMs).then(() => false);
  }

  const urlPatterns = getWebRequestUrlPatterns(probes);
  if (urlPatterns.length === 0) {
    return delay(timeoutMs).then(() => false);
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const cleanup = (value: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      chrome.webRequest.onCompleted.removeListener(onCompleted);
      resolve(value);
    };

    const onCompleted = (details: chrome.webRequest.OnCompletedDetails) => {
      if (details.tabId !== tabId || details.statusCode < 200 || details.statusCode >= 300) {
        return;
      }

      if (probes.some((probe) => targetUrlMatches(details.url, probe.url))) {
        cleanup(true);
      }
    };

    const timer = setTimeout(() => cleanup(false), timeoutMs);
    chrome.webRequest.onCompleted.addListener(onCompleted, {
      tabId,
      urls: urlPatterns,
    });
  });
}

function getWebRequestUrlPatterns(probes: TargetDataProbe[]): string[] {
  const patterns = new Set<string>();
  for (const probe of probes) {
    const pattern = webRequestPatternFromTargetExpression(probe.url);
    if (pattern) {
      patterns.add(pattern);
    }
  }
  return [...patterns];
}

function webRequestPatternFromTargetExpression(expression: string): string | undefined {
  const exactUrl = exactUrlFromTargetExpression(expression);
  if (exactUrl) {
    try {
      const url = new URL(exactUrl);
      return `${url.origin}/*`;
    } catch {
      return undefined;
    }
  }

  const match = /^https?:\/\/([^/]+)/.exec(expression);
  if (!match) {
    return undefined;
  }
  const host = match[1].replace(/\\\./g, '.');
  if (!host || /[()[\]{}|+*?^$]/.test(host)) {
    return undefined;
  }
  return `https://${host}/*`;
}

export function targetUrlMatches(actualUrl: string, expectedUrl: string): boolean {
  const exactUrl = exactUrlFromTargetExpression(expectedUrl);
  if (exactUrl) {
    return actualUrl === exactUrl || actualUrl.startsWith(`${exactUrl}?`);
  }

  try {
    return new RegExp(`^${expectedUrl}`).test(actualUrl);
  } catch {
    return actualUrl === expectedUrl || actualUrl.startsWith(`${expectedUrl}?`);
  }
}

async function ensureFreshBridgeScripts(tabId: number): Promise<void> {
  if (tabsWithFreshBridge.has(tabId)) {
    return;
  }

  const generation = await bridgeGeneration();
  if (await probePrimusBridge(tabId, generation).catch(() => false)) {
    tabsWithFreshBridge.add(tabId);
    return;
  }

  await injectFreshBridgeScripts(tabId);
}

async function injectFreshBridgeScripts(tabId: number): Promise<void> {
  const generation = await bridgeGeneration();
  const [installed] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [BRIDGE_GENERATION_ISOLATED_GLOBAL, generation],
    func: (key: string, value: string) => {
      const scope = globalThis as unknown as Record<string, unknown>;
      if (scope[key] === value) return true;
      scope[key] = value;
      return false;
    },
  });
  if (!installed?.result) {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [RUNTIME_GUARD_SCRIPT, PRIMUS_BRIDGE_SCRIPT],
    });
  }
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    files: [PRIMUS_MARKER_SCRIPT],
  });
  await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    args: [BRIDGE_GENERATION_PAGE_GLOBAL, generation],
    func: (key: string, value: string) => {
      (globalThis as unknown as Record<string, unknown>)[key] = value;
    },
  });
  tabsWithFreshBridge.add(tabId);
}

function invalidateBridge(tabId: number): void {
  tabsWithFreshBridge.delete(tabId);
}

async function ensureFreshBridgeScriptsDuringNavigation(tabId: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  let lastError: unknown;

  while (Date.now() < deadline) {
    try {
      await ensureFreshBridgeScripts(tabId);
      return;
    } catch (error) {
      lastError = error;
      if (!isTransientFrameError(error)) {
        throw error;
      }
      await delay(BRIDGE_READY_POLL_MS);
    }
  }

  throw lastError instanceof Error ? lastError : new Error('primus_bridge_injection_timeout');
}

async function probePrimusBridge(tabId: number, generation: string): Promise<boolean> {
  try {
    const [result] = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [BRIDGE_CHECK_TIMEOUT_MS, BRIDGE_GENERATION_PAGE_GLOBAL, generation],
      func: async (timeoutMs: number, generationKey: string, expectedGeneration: string) => {
        if (
          (globalThis as unknown as Record<string, unknown>)[generationKey] !== expectedGeneration
        ) {
          return false;
        }
        return new Promise<boolean>((resolve) => {
          let settled = false;

          const cleanup = (value: boolean) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            window.removeEventListener('message', onMessage);
            resolve(value);
          };

          const onMessage = (event: MessageEvent) => {
            const data = event.data;
            if (data?.target === 'padoZKAttestationJSSDK' && data.name === 'checkIsInstalledRes') {
              cleanup(Boolean(data.params));
            }
          };

          const timer = window.setTimeout(() => cleanup(false), timeoutMs);
          window.addEventListener('message', onMessage);
          window.postMessage(
            {
              target: 'kaitoPadoExtension',
              origin: 'kaitoExtension',
              name: 'checkIsInstalled',
              params: {},
            },
            '*',
          );
        });
      },
    });

    return Boolean(result?.result);
  } catch (error) {
    if (!isTransientFrameError(error)) {
      throw error;
    }
    logDev('primus bridge probe skipped during navigation', {
      tabId,
      error: error instanceof Error ? error.message : String(error),
    });
    await waitForTabToSettle(tabId).catch(() => undefined);
    return false;
  }
}

async function executeAttestation(
  tabId: number,
  payload: PrimusStartPayload,
  allowBridgeRecovery = true,
  detachedOptions: DetachedWaitOptions = {},
): Promise<Attestation> {
  let result: ExecuteResult<AttestationBridgeWireResult> | undefined;
  const writeExecuteDebug = async (event: string, extra: Record<string, unknown> = {}) => {
    try {
      await chrome.storage.local.set({
        kaitoPrimusExecuteDebug: {
          at: Date.now(),
          tabId,
          event,
          ...extra,
        },
      });
    } catch {}
  };
  let sitePrefetchOwnsRequests = false;
  const prefetchOwnedExpressions = xPrefetchOwnedExpressions(payload.kaitoTemplate);
  try {
    const tab = await chrome.tabs.get(tabId);
    const host = tab?.url ? new URL(tab.url).hostname : '';
    sitePrefetchOwnsRequests = host ? hasMainWorldPrefetch(host) : false;
  } catch {}
  for (let attempt = 0; attempt <= EXECUTE_ATTESTATION_RETRIES; attempt += 1) {
    throwIfCanceled(detachedOptions.isCanceled);
    try {
      await writeExecuteDebug('before_execute_script', { attempt });
      [result] = await chrome.scripting.executeScript({
        target: { tabId },
        world: 'MAIN',
        args: [
          payload,
          ATTEST_TIMEOUT_MS,
          PRIMUS_RESPONSE_TIMEOUT_MS,
          PRIMUS_SDK_VERSION,
          PRIMUS_CLIENT_TYPE,
          PRIMUS_INIT_RESPONSE_TIMEOUT_MS,
          PROOF_RUNTIME_TEARDOWN_EVENT,
          sitePrefetchOwnsRequests,
          prefetchOwnedExpressions,
        ],
        func: async (
          attestationPayload: SignedRequestPayload & { kaitoAttemptToken?: string },
          timeoutMs: number,
          responseTimeoutMs: number,
          sdkVersion: string,
          clientType: string,
          initResponseTimeoutMs: number,
          teardownEvent: string,
          sitePrefetchOwnsRequests: boolean,
          prefetchOwnedExpressions: string[],
        ) => {
          console.log('[kaito-attest] booting in MAIN world', {
            href: location.href,
            sdkVersion,
            clientType,
            windowPrimusVisible: typeof (window as { primus?: unknown }).primus !== 'undefined',
          });
          const encodeResult = (value: AttestationBridgeResult): string =>
            JSON.stringify(value, (_key, jsonValue) =>
              typeof jsonValue === 'bigint' ? jsonValue.toString() : jsonValue,
            );
          const appendTrace = (eventName: string, extra: Record<string, unknown> = {}) => {
            try {
              console.log('[kaito-attest-trace]', eventName, extra);
            } catch {}
          };

          return new Promise<AttestationBridgeWireResult>((resolve) => {
            let settled = false;
            let startRequested = false;
            let pollingTimer: number | undefined;
            let timeoutTimer: number | undefined;
            let responseTimeoutTimer: number | undefined;
            let triggerTimer: number | undefined;
            const pollingTimeoutMs =
              typeof attestationPayload?.attRequest?.timeout === 'number'
                ? Math.min(attestationPayload.attRequest.timeout, responseTimeoutMs)
                : timeoutMs;

            const cleanup = () => {
              if (settled) return;
              settled = true;
              if (pollingTimer !== undefined) {
                clearInterval(pollingTimer);
              }
              if (timeoutTimer !== undefined) {
                clearTimeout(timeoutTimer);
              }
              if (responseTimeoutTimer !== undefined) {
                clearTimeout(responseTimeoutTimer);
              }
              if (triggerTimer !== undefined) clearTimeout(triggerTimer);
              window.removeEventListener('message', onMessage);
              document.removeEventListener(teardownEvent, onTeardown);
            };

            const ALGORITHM_NOT_READY_RETRY_MS = 3_000;
            const ALGORITHM_NOT_READY_MAX_RETRIES = 10;
            let algorithmNotReadyRetries = 0;
            let algorithmRetryTimer: number | undefined;
            let algorithmNotReadyReply = '';

            const summarizeAlgorithmReply = (errorData: unknown): string => {
              const raw = (errorData as { data?: unknown } | undefined)?.data;
              if (typeof raw !== 'string') return '';
              try {
                const reply = JSON.parse(raw) as {
                  retcode?: unknown;
                  details?: { errlog?: { code?: unknown } };
                };
                const digits = (value: unknown) => {
                  const text = String(value ?? '');
                  return /^\d{1,6}$/.test(text) ? text : '';
                };
                const retcode = digits(reply?.retcode);
                const errlog = digits(reply?.details?.errlog?.code);
                if (!retcode) return '';
                return `engine=rc${retcode}${errlog && errlog !== '0' ? `.el${errlog}` : ''}`;
              } catch {
                return '';
              }
            };

            const fail = (error: string) => {
              if (algorithmRetryTimer !== undefined) clearTimeout(algorithmRetryTimer);
              cleanup();
              const reply =
                error === 'primus_algorithm_not_initialized' && algorithmNotReadyReply
                  ? ` ${algorithmNotReadyReply}`
                  : '';
              const retries =
                algorithmNotReadyRetries > 0
                  ? `algorithm_not_ready_retries=${algorithmNotReadyRetries}${reply}`
                  : '';
              resolve(
                encodeResult({
                  ok: false,
                  error: retries ? `${error} (${retries})` : error,
                }),
              );
            };
            const onTeardown = () => fail('verification_interrupted: proof runtime closed');

            const postStartAttestation = () => {
              appendTrace('adapter_post_startAttestation', {
                hasAttRequest: Boolean(attestationPayload?.attRequest),
                hasKaitoTemplate: Boolean(attestationPayload?.kaitoTemplate),
                retry: algorithmNotReadyRetries,
              });
              window.postMessage(
                {
                  target: 'kaitoPadoExtension',
                  origin: 'padoZKAttestationJSSDK',
                  name: 'startAttestation',
                  params: {
                    ...attestationPayload,
                    sdkVersion,
                    clientType,
                  },
                },
                '*',
              );
            };

            const isAlgorithmNotReady = (errorData: unknown): boolean => {
              try {
                return JSON.stringify(errorData ?? '')
                  .toLowerCase()
                  .includes('has not been initialized');
              } catch {
                return false;
              }
            };

            const retryWhenAlgorithmNotReady = (errorData: unknown): boolean => {
              if (!isAlgorithmNotReady(errorData)) return false;
              algorithmNotReadyReply = summarizeAlgorithmReply(errorData) || algorithmNotReadyReply;
              if (algorithmRetryTimer !== undefined) return true;
              if (algorithmNotReadyRetries >= ALGORITHM_NOT_READY_MAX_RETRIES) {
                fail('primus_algorithm_not_initialized');
                return true;
              }
              algorithmNotReadyRetries += 1;
              appendTrace('adapter_algorithm_not_ready_retry', {
                attempt: algorithmNotReadyRetries,
              });
              algorithmRetryTimer = window.setTimeout(() => {
                algorithmRetryTimer = undefined;
                if (settled) return;
                postStartAttestation();
              }, ALGORITHM_NOT_READY_RETRY_MS);
              return true;
            };

            const formatError = (fallback: string, errorData: unknown): string => {
              try {
                const attRequest = (attestationPayload as { attRequest?: Record<string, unknown> })
                  .attRequest;
                void chrome.storage.local.set({
                  kaitoPrimusFullErrorDebug: {
                    fallback,
                    errorData,
                    attRequest: attRequest
                      ? {
                          appId: attRequest.appId,
                          attTemplateID: attRequest.attTemplateID,
                          userAddress: attRequest.userAddress,
                          requestid: attRequest.requestid,
                          keys: Object.keys(attRequest),
                        }
                      : undefined,
                    hasAppSignature: Boolean(
                      (attestationPayload as { appSignature?: string }).appSignature,
                    ),
                    hasRawAttRequest: Boolean(
                      (attestationPayload as { kaitoRawAttRequest?: string }).kaitoRawAttRequest,
                    ),
                    rawAttRequestLength: (attestationPayload as { kaitoRawAttRequest?: string })
                      .kaitoRawAttRequest?.length,
                    at: Date.now(),
                  },
                });
              } catch {}
              if (!errorData || typeof errorData !== 'object') {
                return fallback;
              }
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
            };

            const isTransientAlgorithmError = (errorData: unknown): boolean => {
              if (!errorData || typeof errorData !== 'object') {
                return false;
              }
              const blob = JSON.stringify(errorData).toLowerCase();
              return (
                blob.includes('can not re-run online') || blob.includes('has not been initialized')
              );
            };

            const exactUrlFromExpression = (value: unknown): string | undefined => {
              if (typeof value !== 'string' || value.length === 0) {
                return undefined;
              }
              let expression = value.trim();
              expression = expression.replace(/\(\?:\\\?\.\*\)\?\$$/, '');
              expression = expression.replace(/\$$/, '');
              if (!/^https?:\/\//.test(expression)) {
                return undefined;
              }
              if (/\\[dwsbDWSB]/.test(expression)) {
                return undefined;
              }
              if (/(?<!\\)[()[\]{}|+*?^$]/.test(expression)) {
                return undefined;
              }
              return expression.replace(/\\(.)/g, '$1');
            };

            const targetUrlMatches = (actualUrl: string, expectedExpression: string): boolean => {
              const exactUrl = exactUrlFromExpression(expectedExpression);
              if (exactUrl) {
                return actualUrl === exactUrl || actualUrl.startsWith(`${exactUrl}?`);
              }
              try {
                return new RegExp(`^${expectedExpression}`).test(actualUrl);
              } catch {
                return (
                  actualUrl === expectedExpression || actualUrl.startsWith(`${expectedExpression}?`)
                );
              }
            };

            const triggerTemplateRequests = () => {
              triggerTimer = window.setTimeout(() => {
                if (settled) return;
                void (async () => {
                  let parsed: unknown;
                  try {
                    const template = (attestationPayload as PrimusStartPayload).kaitoTemplate;
                    parsed = template?.dataSourceTemplate
                      ? JSON.parse(template.dataSourceTemplate)
                      : [];
                  } catch {
                    parsed = [];
                  }
                  if (!Array.isArray(parsed)) {
                    return;
                  }

                  const resourceUrls = performance
                    .getEntriesByType('resource')
                    .map((entry) => entry.name)
                    .filter((url) => /^https?:\/\//.test(url));

                  const cleanRealm = (() => {
                    try {
                      const frame = document.createElement('iframe');
                      frame.style.display = 'none';
                      document.documentElement.appendChild(frame);
                      const cleanFetch = frame.contentWindow?.fetch?.bind(frame.contentWindow);
                      return { fetch: cleanFetch, cleanup: () => frame.remove() };
                    } catch {
                      return { fetch: undefined, cleanup: () => undefined };
                    }
                  })();

                  const synthesizeUrl = async (
                    expression: string,
                    candidateValues: string[],
                  ): Promise<string | undefined> => {
                    const token = expression.match(/\[[^\]]+\]\{\d+(?:,\d+)?\}/);
                    if (!token || token.index === undefined) {
                      return undefined;
                    }
                    const unescapeLiteral = (fragment: string) =>
                      fragment
                        .replace(/\(\?:\\\?\.\*\)\?\$?$/, '')
                        .replace(/\$$/, '')
                        .replace(/\\(.)/g, '$1');
                    const prefix = unescapeLiteral(expression.slice(0, token.index));
                    const suffix = unescapeLiteral(expression.slice(token.index + token[0].length));

                    if (/\[[^\]]+\]\{\d+/.test(expression.slice(token.index + token[0].length))) {
                      return undefined;
                    }
                    let valueRe: RegExp;
                    try {
                      valueRe = new RegExp(`^${token[0]}$`);
                    } catch {
                      return undefined;
                    }
                    const values = candidateValues.filter((candidate) => valueRe.test(candidate));
                    if (values.length === 0) {
                      return undefined;
                    }

                    if (!cleanRealm.fetch) {
                      return `${prefix}${values[0]}${suffix}`;
                    }
                    for (const value of values) {
                      const url = `${prefix}${value}${suffix}`;
                      try {
                        const response = await cleanRealm.fetch(url, {
                          credentials: 'include',
                          cache: 'no-store',
                        });
                        if (response.ok) {
                          return url;
                        }
                      } catch {}
                    }
                    return undefined;
                  };

                  const getTemplates = parsed.flatMap((entry) => {
                    const method = String(entry?.requestTemplate?.method || 'GET').toUpperCase();
                    if (method !== 'GET') {
                      return [];
                    }
                    const expression = entry?.requestTemplate?.targetUrlExpression;
                    if (typeof expression !== 'string' || expression.length === 0) {
                      return [];
                    }
                    if (prefetchOwnedExpressions.includes(expression)) {
                      return [];
                    }
                    return [expression];
                  });

                  const resolved = new Map<string, string>();
                  const pageFetched = new Set<string>();
                  const unresolved: string[] = [];
                  for (const expression of getTemplates) {
                    const matchedUrl = [...resourceUrls]
                      .reverse()
                      .find((url) => targetUrlMatches(url, expression));
                    if (matchedUrl) {
                      resolved.set(expression, matchedUrl);
                      pageFetched.add(matchedUrl);
                      continue;
                    }
                    const exactUrl = exactUrlFromExpression(expression);
                    if (exactUrl) {
                      resolved.set(expression, exactUrl);
                    } else {
                      unresolved.push(expression);
                    }
                  }

                  if (unresolved.length > 0) {
                    const bodyValues: string[] = [];
                    const fetchImpl = cleanRealm.fetch ?? window.fetch.bind(window);
                    const harvestVariant = (target: string) =>
                      `${target}${target.includes('?') ? '&' : '?'}kaito_hv=1`;
                    for (const url of new Set(resolved.values())) {
                      try {
                        const res = await fetchImpl(harvestVariant(url), {
                          credentials: 'include',
                          cache: 'no-store',
                        });
                        if (!res.ok) continue;
                        const stack: unknown[] = [await res.json()];
                        while (stack.length > 0 && bodyValues.length < 500) {
                          const cur = stack.pop();
                          if (typeof cur === 'string') {
                            if (cur.length >= 8 && cur.length <= 200) bodyValues.push(cur);
                          } else if (Array.isArray(cur)) {
                            stack.push(...cur);
                          } else if (cur && typeof cur === 'object') {
                            stack.push(...Object.values(cur as Record<string, unknown>));
                          }
                        }
                      } catch {}
                    }
                    const candidateValues = [
                      ...document.cookie.split(/;\s*/).flatMap((part) => part.split('=')),
                      ...[...resolved.values()].flatMap((url) => url.split(/[/?#&=]/)),
                      ...resourceUrls.flatMap((url) => url.split(/[/?#&=]/)),
                      ...bodyValues,
                    ]
                      .map((segment) => segment.trim())
                      .filter(Boolean)
                      .filter((segment, index, all) => all.indexOf(segment) === index);
                    for (const expression of unresolved) {
                      const synthesized = await synthesizeUrl(expression, candidateValues);
                      if (synthesized) {
                        resolved.set(expression, synthesized);
                        console.log('[kaito-attest] synthesized target request URL', synthesized);
                      } else {
                        console.log('[kaito-attest] target request URL unresolved', expression);
                      }
                    }
                  }
                  const urls = [...resolved.values()].filter(
                    (url, index, all) => all.indexOf(url) === index,
                  );

                  const probeCredentials = async (
                    url: string,
                  ): Promise<RequestCredentials | null> => {
                    if (!cleanRealm.fetch) {
                      return 'include';
                    }
                    let everyAttemptThrew = true;
                    for (const credentials of ['include', 'omit'] as const) {
                      try {
                        const response = await cleanRealm.fetch(url, {
                          credentials,
                          cache: 'no-store',
                        });
                        everyAttemptThrew = false;
                        if (response.ok) {
                          return credentials;
                        }
                      } catch {}
                    }
                    return everyAttemptThrew ? 'include' : null;
                  };

                  if (sitePrefetchOwnsRequests) {
                    return;
                  }

                  for (const url of urls) {
                    if (settled) break;
                    if (pageFetched.has(url)) {
                      console.log('[kaito-attest] skip trigger (page already fetched it)', url);
                      continue;
                    }
                    const credentials = await probeCredentials(url);
                    if (settled) break;
                    if (!credentials) {
                      console.log(
                        '[kaito-attest] skip trigger (bare request not 2xx; rely on page traffic)',
                        url,
                      );
                      continue;
                    }
                    try {
                      await fetch(url, { credentials, cache: 'no-store' });
                      console.log(
                        '[kaito-attest] triggered target request for Primus capture',
                        url,
                        credentials,
                      );
                    } catch (error) {
                      console.log('[kaito-attest] target request trigger failed', url, error);
                    }
                  }

                  cleanRealm.cleanup();
                })();
              }, 1_500);
            };

            const onMessage = (event: MessageEvent) => {
              if (settled) return;
              const data = event.data;
              if (data?.target !== 'padoZKAttestationJSSDK') {
                return;
              }

              if (data.name === 'initAttestationRes') {
                appendTrace('adapter_receive_initAttestationRes', {
                  result: data.params?.result === true,
                  errorCode: data.params?.errorData?.code || null,
                });
                if (!data.params?.result) {
                  fail(formatError('primus_init_failed', data.params?.errorData));
                  return;
                }
                if (startRequested) {
                  return;
                }
                startRequested = true;
                if (responseTimeoutTimer !== undefined) {
                  clearTimeout(responseTimeoutTimer);
                }
                responseTimeoutTimer = window.setTimeout(() => {
                  fail('primus_attestation_no_response');
                }, responseTimeoutMs);

                postStartAttestation();
                triggerTemplateRequests();
                return;
              }

              if (
                (data.name === 'getAttestationRes' || data.name === 'startAttestationRes') &&
                !startRequested
              ) {
                return;
              }

              if (data.name === 'getAttestationRes') {
                if (!data.params?.result) {
                  if (retryWhenAlgorithmNotReady(data.params?.errorData)) {
                    return;
                  }
                  if (isTransientAlgorithmError(data.params?.errorData)) {
                    console.log(
                      '[kaito-attest] ignoring transient getAttestationRes error (concurrent run)',
                    );
                    return;
                  }
                  fail(formatError('primus_attestation_failed', data.params?.errorData));
                  return;
                }

                if (pollingTimer !== undefined || timeoutTimer !== undefined) {
                  return;
                }

                timeoutTimer = window.setTimeout(() => {
                  cleanup();
                  window.postMessage(
                    {
                      target: 'kaitoPadoExtension',
                      origin: 'padoZKAttestationJSSDK',
                      name: 'getAttestationResultTimeout',
                      params: { kaitoAttemptToken: attestationPayload?.kaitoAttemptToken },
                    },
                    '*',
                  );
                  resolve(encodeResult({ ok: false, error: 'attestation_timeout' }));
                }, pollingTimeoutMs);

                pollingTimer = window.setInterval(() => {
                  window.postMessage(
                    {
                      target: 'kaitoPadoExtension',
                      origin: 'padoZKAttestationJSSDK',
                      name: 'getAttestationResult',
                      params: {},
                    },
                    '*',
                  );
                }, 1_000);
                return;
              }

              if (data.name === 'startAttestationRes') {
                console.log('[kaito-attest] startAttestationRes received', data.params);
                if (!data.params?.result) {
                  if (retryWhenAlgorithmNotReady(data.params?.errorData)) {
                    return;
                  }
                  if (isTransientAlgorithmError(data.params?.errorData)) {
                    console.log(
                      '[kaito-attest] ignoring transient startAttestationRes error (concurrent run)',
                    );
                    return;
                  }
                  fail(formatError('primus_start_failed', data.params?.errorData));
                  return;
                }

                cleanup();
                const attestation = data.params?.data;
                if (!attestation || typeof attestation !== 'object') {
                  resolve(encodeResult({ ok: false, error: 'attestation_missing_result' }));
                  return;
                }
                const keys = Object.keys(attestation);
                console.log('[kaito-attest] returning attestation keys:', keys);
                resolve(encodeResult({ ok: true, attestation: attestation as Attestation, keys }));
              }
            };

            window.addEventListener('message', onMessage);
            document.addEventListener(teardownEvent, onTeardown);
            responseTimeoutTimer = window.setTimeout(() => {
              fail(startRequested ? 'primus_attestation_no_response' : 'primus_init_no_response');
            }, initResponseTimeoutMs);
            console.log('[kaito-attest] posting initAttestation');
            appendTrace('adapter_post_initAttestation');
            window.postMessage(
              {
                target: 'kaitoPadoExtension',
                origin: 'padoZKAttestationJSSDK',
                name: 'initAttestation',
                params: {
                  sdkVersion,
                  clientType,
                  kaitoAttemptToken: attestationPayload?.kaitoAttemptToken,
                },
              },
              '*',
            );
          });
        },
      });
      await writeExecuteDebug('after_execute_script', {
        attempt,
        hasResultObject: Boolean(result),
        hasResultValue: result?.result !== undefined && result?.result !== null,
        resultType: typeof result?.result,
      });
      if (result?.result === undefined || result?.result === null) {
        const tab = await chrome.tabs.get(tabId).catch(() => undefined);
        if (!tab) {
          return waitForDetachedAttestation(PRIMUS_RESPONSE_TIMEOUT_MS, detachedOptions);
        }
        const resumedNoResult = await resumeRunInFlight(detachedOptions);
        if (resumedNoResult) return resumedNoResult;
        if (attempt >= EXECUTE_ATTESTATION_RETRIES) {
          break;
        }
        logDev('attestation script returned no result; retrying after the page settles', {
          tabId,
          attempt: attempt + 1,
          status: tab.status,
        });
        await waitForTabReady(tabId);
        await waitForTabToSettle(tabId);
        await ensurePrimusBridge(tabId);
        const resumedAfterSettle = await resumeRunInFlight(detachedOptions);
        if (resumedAfterSettle) return resumedAfterSettle;
        result = undefined;
        continue;
      }
      break;
    } catch (error) {
      await writeExecuteDebug('execute_script_error', {
        attempt,
        transient: isTransientFrameError(error),
        message: error instanceof Error ? error.message : String(error),
      });
      const tab = await chrome.tabs.get(tabId).catch(() => undefined);
      if (isTransientFrameError(error) && !tab) {
        return waitForDetachedAttestation(PRIMUS_RESPONSE_TIMEOUT_MS, detachedOptions);
      }
      if (tab && isTransientFrameError(error)) {
        const resumedFrame = await resumeRunInFlight(detachedOptions);
        if (resumedFrame) return resumedFrame;
      }
      if (!tab || !isTransientFrameError(error) || attempt === EXECUTE_ATTESTATION_RETRIES) {
        throw error;
      }
      logDev('attestation frame changed; retrying after navigation settles', {
        tabId,
        attempt: attempt + 1,
        url: tab?.url,
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        await waitForTabReady(tabId);
        await waitForTabToSettle(tabId);
      } catch (settleError) {
        if (!(await chrome.tabs.get(tabId).catch(() => undefined))) {
          return waitForDetachedAttestation(PRIMUS_RESPONSE_TIMEOUT_MS, detachedOptions);
        }
        if (isTransientFrameError(settleError)) {
          throw error;
        }
        throw settleError;
      }
      await ensurePrimusBridge(tabId).catch((bridgeError) => {
        if (!isTransientFrameError(bridgeError)) {
          throw bridgeError;
        }
      });
      const resumedAfterNavigation = await resumeRunInFlight(detachedOptions);
      if (resumedAfterNavigation) return resumedAfterNavigation;
    }
  }

  const bridgeResult = parseBridgeResult(
    unwrapInjectionResult<AttestationBridgeWireResult>(result, 'attestation_execute_failed'),
  );
  await writeExecuteDebug('parsed_bridge_result', {
    ok: bridgeResult.ok,
    error: bridgeResult.ok ? null : bridgeResult.error,
    keys: bridgeResult.ok ? bridgeResult.keys : undefined,
  });
  if (!bridgeResult.ok) {
    if (bridgeResult.error === 'primus_init_no_response' && allowBridgeRecovery) {
      logDev('bridge did not answer init; re-injecting and retrying once', { tabId });
      invalidateBridge(tabId);
      await injectFreshBridgeScripts(tabId);
      return executeAttestation(tabId, payload, false, detachedOptions);
    }
    if (
      payload.kaitoRequestId &&
      /^(-?\d+:|primus_(start|attestation)_failed\b)/.test(bridgeResult.error)
    ) {
      const current = await resolveCurrentRunRequest(detachedOptions);
      if (current) return current;
    }
    throw new Error(bridgeResult.error);
  }
  logDev('bridge attestation keys', bridgeResult.keys);
  if (payload.kaitoRequestId) {
    const current = await within(
      isCurrentRunProof(bridgeResult.attestation, payload.kaitoRequestId),
      OUTCOME_READ_BUDGET_MS,
    );
    if (!current) {
      const followed = await resolveCurrentRunRequest(detachedOptions);
      if (followed) return followed;
      throw new Error('primus_stale_reply: the page returned a proof this run did not record');
    }
  }
  return bridgeResult.attestation;
}

function isTransientFrameError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes('Frame with ID 0 was removed') ||
    message.includes('A frame with ID 0 was removed') ||
    message.includes('Cannot access contents of url') ||
    message.includes('Extension context invalidated') ||
    message.includes('The tab was closed') ||
    message.includes('No tab with id')
  );
}

const RETRYABLE_ATTESTATION_ERRORS: readonly RegExp[] = [
  /30004[\s\S]*ParseJsonError/,
  /\b10003\b[\s\S]*PrimusServerNetworkError/,
  /\b10004\b[\s\S]*TlsNetworkError/,
  /\b50003\b[\s\S]*PlainThreadException/,
  /\b00014\b/,
  /\b30001\b[\s\S]*status code error:\s*(429|5\d\d)\b/,
  /primus_stale_reply/,
];

function isRetryableAttestationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return RETRYABLE_ATTESTATION_ERRORS.some((pattern) => pattern.test(message));
}

// A `00014` ("did not respond within 2 minutes") is retryable but slow: see
// TIMEOUT_ATTESTATION_RETRIES. Retried at most once, not RUN_ATTESTATION_RETRIES.
function isSlowTimeoutAttestationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b00014\b/.test(message);
}

function isAttestorNetworkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    /\b10003\b[\s\S]*PrimusServerNetworkError/.test(message) ||
    /\b10004\b[\s\S]*TlsNetworkError/.test(message)
  );
}

function isTransientInitAttestationError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('primus_algorithm_not_initialized');
}

function unwrapInjectionResult<T>(result: ExecuteResult<T> | undefined, fallback: string): T {
  if (!result) {
    throw new Error(fallback);
  }
  if (result.result === undefined || result.result === null) {
    throw new Error(fallback);
  }
  return result.result;
}

function parseBridgeResult(value: string): AttestationBridgeResult {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error('attestation_execute_empty_result');
  }

  try {
    const parsed = JSON.parse(value) as AttestationBridgeResult;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
      throw new Error('invalid_shape');
    }
    return parsed;
  } catch (error) {
    throw new Error(
      `attestation_execute_invalid_result: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
