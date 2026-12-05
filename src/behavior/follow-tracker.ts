import { SIGNAL_DOM_SELECTORS as SELECTORS } from '@/signal/dom/selectors';
import { ARTICLE_SELECTOR, isPromotedArticle } from './dom-helpers';
import { getArticleTweetId } from '@/signal/dom/adapter';
import { twitterIdMap } from '@/signal/twitter-id-map';
import type { BehaviorActor, BehaviorEvent } from '@/shared/behavior';
import { createBehaviorEventId } from '@/shared/behavior';
import type { AttentionBehaviorEvent } from '@/shared/attention';
import { createAttentionEventId, sanitizePageUrl } from '@/shared/attention';

const CONFIRM_WATCH_MS = 1500;
const DIALOG_WATCH_MS = 30_000;
const FOLLOW_TESTID_RE = /^(\d+)-(follow|unfollow)$/;
const HANDLE_RE = /@(\w{1,15})\b/;
const OPEN_DIALOG_SELECTOR = '[role="dialog"], [role="alertdialog"]';

type FollowState = {
  targetTwitterId: string | null;
  targetHandle: string | null;
  state: 'follow' | 'unfollow';
};

function readFollowState(control: HTMLElement): FollowState | null {
  const targetHandle = control.getAttribute('aria-label')?.match(HANDLE_RE)?.[1] ?? null;
  const legacy = (control.getAttribute('data-testid') ?? '').match(FOLLOW_TESTID_RE);
  if (legacy) {
    return { targetTwitterId: legacy[1], targetHandle, state: legacy[2] as FollowState['state'] };
  }
  if (!targetHandle) return null;
  const state = control.getAttribute('aria-haspopup') === 'dialog' ? 'unfollow' : 'follow';
  return { targetTwitterId: null, targetHandle, state };
}

function sameTarget(a: FollowState, b: FollowState): boolean {
  if (a.targetTwitterId || b.targetTwitterId) return a.targetTwitterId === b.targetTwitterId;
  return a.targetHandle?.toLowerCase() === b.targetHandle?.toLowerCase();
}

function targetKey(state: FollowState): string {
  return state.targetTwitterId
    ? `id:${state.targetTwitterId}`
    : `h:${state.targetHandle?.toLowerCase()}`;
}

type FollowWatch = {
  controls: Set<HTMLElement>;
  before: FollowState;
  startedAt: number;
  deadline: number;
};

export class FollowTracker {
  private readonly listener: (event: MouseEvent) => void;
  private readonly watches = new Map<string, FollowWatch>();
  private started = false;
  private generation = 0;

  constructor(
    private readonly doc: Document,
    private readonly getActor: () => BehaviorActor,
    private readonly emit: (event: BehaviorEvent) => void,
    private readonly emitAttention: (event: AttentionBehaviorEvent) => void = () => {},
  ) {
    this.listener = (event) => this.onClick(event);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.doc.addEventListener('click', this.listener, true);
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.generation++;
    this.watches.clear();
    this.doc.removeEventListener('click', this.listener, true);
  }

  private onClick(event: MouseEvent): void {
    const target = event.target as Element | null;
    const control = target?.closest(SELECTORS.FOLLOW_CONTROL) as HTMLElement | null;
    if (!control) return;

    const before = readFollowState(control);
    if (!before) return;
    const key = targetKey(before);
    const now = performance.now();
    const controls = new Set([control]);
    const previous = this.watches.get(key);
    if (previous && !this.settle(key, previous, now)) {
      for (const candidate of previous.controls) {
        if (readFollowState(candidate)?.state === before.state) controls.add(candidate);
      }
    }

    const watch: FollowWatch = {
      controls,
      before,
      startedAt: now,
      deadline: now + CONFIRM_WATCH_MS,
    };
    this.watches.set(key, watch);
    const generation = this.generation;

    const checkForFlip = (): void => {
      if (generation !== this.generation || this.watches.get(key) !== watch) return;
      if (this.settle(key, watch, performance.now())) return;
      requestAnimationFrame(checkForFlip);
    };
    requestAnimationFrame(checkForFlip);
  }

  private settle(key: string, watch: FollowWatch, now: number): boolean {
    const { controls, before } = watch;
    const end = (): true => {
      if (this.watches.get(key) === watch) this.watches.delete(key);
      return true;
    };
    if (now > watch.deadline) return end();
    if (this.doc.querySelector(OPEN_DIALOG_SELECTOR)) {
      watch.deadline = Math.min(
        Math.max(watch.deadline, now + CONFIRM_WATCH_MS),
        watch.startedAt + DIALOG_WATCH_MS,
      );
    }
    for (const control of controls) {
      const after =
        control.isConnected && control.matches(SELECTORS.FOLLOW_CONTROL)
          ? readFollowState(control)
          : null;
      if (!after || !sameTarget(before, after)) {
        controls.delete(control);
        continue;
      }
      if (after.state === before.state) continue;
      end();
      const kind = after.state === 'unfollow' ? 'follow' : 'unfollow';
      void this.emitFollow(kind, control, before, this.generation);
      return true;
    }
    return controls.size === 0 ? end() : false;
  }

  private async emitFollow(
    kind: 'follow' | 'unfollow',
    control: HTMLElement,
    before: FollowState,
    generation: number,
  ): Promise<void> {
    const actor = this.getActor();
    const attention = this.buildAttentionFollow(kind, control, before.targetHandle);
    const targetTwitterId =
      before.targetTwitterId ??
      (before.targetHandle ? await twitterIdMap.resolveAsync(before.targetHandle) : null);
    if (generation !== this.generation) return;
    if (targetTwitterId) {
      this.emit({
        id: createBehaviorEventId(),
        ts: attention.tsStart,
        kind,
        actor,
        surface: 'feed',
        payload: { targetTwitterId, targetHandle: before.targetHandle },
      });
    }
    this.emitAttention({ ...attention, targetTwitterId });
  }

  private buildAttentionFollow(
    kind: 'follow' | 'unfollow',
    control: HTMLElement,
    targetHandle: string | null,
  ): AttentionBehaviorEvent {
    const article = control.closest(ARTICLE_SELECTOR) as HTMLElement | null;
    const rect = (article ?? control).getBoundingClientRect();

    const firedAt = Date.now();
    return {
      eventId: createAttentionEventId(),
      type: kind,
      tweetId: article ? (getArticleTweetId(article) ?? '') : '',
      authorHandle: targetHandle,

      authorTwitterId: null,
      targetTwitterId: null,
      isPromoted: article ? isPromotedArticle(article) : false,
      truncated: false,
      tsStart: firedAt,
      tsEnd: firedAt,
      dwellMs: 0,
      clickKind: null,
      geo: {
        viewportW: window.innerWidth,
        viewportH: window.innerHeight,
        scrollY: window.scrollY,
        tweetTop: Math.round(rect.top),
        tweetHeight: Math.round(rect.height),
      },
      pageUrl: sanitizePageUrl(location.href),

      tabId: null,
    };
  }
}
