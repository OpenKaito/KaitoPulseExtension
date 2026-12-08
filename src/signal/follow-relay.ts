import type { TabMessage } from '@/shared/tab-messages';
import type { FollowFromRecommendationResponse } from '@/shared/messages';
import { createLogger } from './logger';
import { twitterIdMap } from './twitter-id-map';
import { SIGNAL_DOM_SELECTORS as SELECTORS } from './dom/selectors';
import { FOLLOW_STATE_ATTRIBUTES, isFollowControlFor, readFollowState } from './dom/follow-control';

const logger = createLogger('follow-relay');

const FIND_CONTROL_TIMEOUT_MS = 5_000;

const CONFIRM_SETTLE_MS = 3_000;

const TWITTER_ID_RE = /^\d+$/;

class FollowRelay {
  private listening = false;
  private readonly onRuntimeMessage = (
    message: unknown,
    _sender: chrome.runtime.MessageSender,
    sendResponse: (response: FollowFromRecommendationResponse) => void,
  ): boolean => {
    if (!message || typeof message !== 'object') return false;
    const { type, twitterId, handle } = message as {
      type?: string;
      twitterId?: string;
      handle?: string;
    };
    if (type !== 'kaito:followFromRecommendation' || typeof twitterId !== 'string') return false;
    if (!TWITTER_ID_RE.test(twitterId)) {
      sendResponse({ ok: false, error: 'invalid_twitter_id' });
      return true;
    }

    watchFollowConfirmation(twitterId, typeof handle === 'string' ? handle : null).then(
      (result) => {
        const errorSuffix = result.error ? ` error=${result.error}` : '';
        logger.log(`follow click for ${twitterId} resolved: ok=${result.ok}${errorSuffix}`);
        sendResponse(result);
      },
      (error) => {
        logger.error(`follow click for ${twitterId} threw`, error);
        sendResponse({ ok: false, error: 'follow_relay_exception' });
      },
    );
    return true;
  };

  start(): void {
    if (this.listening) return;
    chrome.runtime.onMessage.addListener(this.onRuntimeMessage);
    this.listening = true;
  }

  stop(): void {
    if (!this.listening) return;
    chrome.runtime.onMessage.removeListener(this.onRuntimeMessage);
    this.listening = false;
    for (const watcher of pendingWatchers.values()) watcher.cleanup();
    pendingWatchers.clear();
  }
}

function isTarget(control: HTMLElement, twitterId: string, handle: string | null) {
  const state = readFollowState(control);
  if (!state || !isFollowControlFor(state, twitterId, handle)) return null;
  if (!state.targetTwitterId && state.targetHandle) {
    const known = twitterIdMap.resolve(state.targetHandle);
    if (known && known !== twitterId) return null;
  }
  return state;
}

function queryFollowControl(twitterId: string, handle: string | null): HTMLElement | null {
  const legacy = document.querySelector<HTMLElement>(
    `[data-testid="${twitterId}-follow"], [data-testid="${twitterId}-unfollow"]`,
  );
  if (legacy) return legacy;
  if (!handle) return null;
  for (const control of document.querySelectorAll<HTMLElement>(SELECTORS.FOLLOW_CONTROL)) {
    if (isTarget(control, twitterId, handle)) return control;
  }
  return null;
}

function isLegacyControl(control: HTMLElement): boolean {
  return /^\d+-(?:un)?follow$/.test(control.getAttribute('data-testid') ?? '');
}

function followingCheck(
  control: HTMLElement,
  legacy: boolean,
  twitterId: string,
  handle: string | null,
) {
  if (legacy) {
    return () => control.getAttribute('data-testid') === `${twitterId}-unfollow`;
  }
  return () => isTarget(control, twitterId, handle)?.state === 'unfollow';
}

const POLL_INTERVAL_MS = 100;

function waitFor(
  predicate: () => HTMLElement | null,
  timeoutMs: number,
): Promise<HTMLElement | null> {
  return new Promise((resolve) => {
    const start = performance.now();
    const tick = (): void => {
      const el = predicate();
      if (el) {
        resolve(el);
        return;
      }
      if (performance.now() - start >= timeoutMs) {
        resolve(null);
        return;
      }
      setTimeout(tick, POLL_INTERVAL_MS);
    };
    tick();
  });
}

const pendingWatchers = new Map<string, { control: HTMLElement; cleanup: () => void }>();

function watchForFollowConfirmation(
  twitterId: string,
  handle: string | null,
  control: HTMLElement,
  legacy: boolean,
): void {
  const existing = pendingWatchers.get(twitterId);
  if (existing) {
    if (existing.control === control) return;
    existing.cleanup();
  }

  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const clearSettleTimer = (): void => {
    if (settleTimer === undefined) return;
    clearTimeout(settleTimer);
    settleTimer = undefined;
  };

  const isFollowing = followingCheck(control, legacy, twitterId, handle);
  const observer = new MutationObserver(() => {
    clearSettleTimer();
    if (!isFollowing()) return;
    settleTimer = setTimeout(() => {
      if (!isFollowing()) return;
      cleanup();
      notifyFollowConfirmed(twitterId);
    }, CONFIRM_SETTLE_MS);
  });

  const cleanup = (): void => {
    clearSettleTimer();
    observer.disconnect();
    pendingWatchers.delete(twitterId);
  };

  observer.observe(control, {
    attributes: true,
    attributeFilter: legacy ? ['data-testid'] : FOLLOW_STATE_ATTRIBUTES,
  });
  pendingWatchers.set(twitterId, { control, cleanup });
}

function notifyFollowConfirmed(twitterId: string): void {
  chrome.runtime
    .sendMessage({
      type: 'kaito:followFromRecommendationConfirmed',
      twitterId,
    } satisfies TabMessage)
    .catch((error) => {
      logger.error(`follow confirmation relay for ${twitterId} failed`, error);
    });
}

async function watchFollowConfirmation(
  twitterId: string,
  handle: string | null,
): Promise<FollowFromRecommendationResponse> {
  let legacy = false;
  const control = await waitFor(() => {
    const found = queryFollowControl(twitterId, handle);
    legacy = found != null && isLegacyControl(found);
    return found;
  }, FIND_CONTROL_TIMEOUT_MS);
  if (!control) {
    return { ok: true };
  }

  if (followingCheck(control, legacy, twitterId, handle)()) {
    notifyFollowConfirmed(twitterId);
    return { ok: true };
  }

  watchForFollowConfirmation(twitterId, handle, control, legacy);
  return { ok: true };
}

export const followRelay = new FollowRelay();
