import type { ActivityFeedItem, ActivityFeedPost, ActivityFeedTrade } from '@/shared/activity-feed';
import { formatApproxUsd, isHyperliquidSpot } from '@/popup/format/activity';
import { capConsecutiveByAuthor, MAX_CONSECUTIVE_PER_AUTHOR } from './author-cap';

export type TagTone = 'up' | 'down' | 'neutral';

export interface SidebarRow {
  kind: 'trade';
  key: string;
  platform: string;
  name: string;
  handle: string;
  avatarUrl: string;
  eventTime: string;
  notional: number;
  tag: string;
  tone: TagTone;
  subject: string;
}

const UP_OUTCOMES = new Set(['yes', 'up', 'over', 'long']);
const DOWN_OUTCOMES = new Set(['no', 'down', 'under', 'short']);

export function outcomeTone(outcome: string | undefined): TagTone {
  const key = outcome?.trim().toLowerCase() ?? '';
  if (UP_OUTCOMES.has(key)) return 'up';
  if (DOWN_OUTCOMES.has(key)) return 'down';
  return 'neutral';
}

export function directionTone(direction: string | undefined): TagTone {
  const key = direction?.trim().toLowerCase() ?? '';
  if (key === 'bullish') return 'up';
  if (key === 'bearish') return 'down';
  return 'neutral';
}

function toNumber(value: string): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

const POSITION_VERB: Record<string, string> = {
  opened: 'Opened',
  added: 'Added to',
  reduced: 'Reduced',
  closed: 'Closed',
  liquidated: 'Liquidated',
};

function hlTag(trade: ActivityFeedTrade | undefined, fallback: string): string {
  if (!trade) return fallback;
  if (trade.action === 'bought') return 'Bought';
  if (trade.action === 'sold') return 'Sold';
  if (trade.action === 'flipped' && trade.position && trade.toPosition) {
    return `Flipped ${trade.position} → ${trade.toPosition}`;
  }
  const verb = POSITION_VERB[trade.action];
  return verb && trade.position ? `${verb} ${trade.position}` : fallback;
}

export function formatSignedUsd(value: string | null | undefined): string {
  const n = Number(value);
  if (value == null || !Number.isFinite(n) || n === 0) return '';
  const sign = n > 0 ? '+' : '\u2212';
  const abs = Math.abs(n);
  const body =
    abs >= 100_000
      ? abs.toLocaleString('en-US', { notation: 'compact', maximumFractionDigits: 1 })
      : abs >= 10
        ? Math.round(abs).toLocaleString('en-US')
        : abs.toFixed(2);
  return `${sign}$${body}`;
}

function toRow(item: ActivityFeedItem): SidebarRow {
  const verb = item.side === 'sell' ? 'Sold' : 'Bought';
  const base = {
    kind: 'trade' as const,
    key: item.eventId,
    platform: item.platform,
    name: item.actor.name?.trim() ?? '',
    handle: item.actor.handle,
    avatarUrl: item.actor.avatarUrl,
    eventTime: item.eventTime,
    notional: toNumber(item.notional),
  };
  if (item.platform === 'polymarket') {
    const outcome = item.market.outcome?.trim();
    const label = item.market.label.trim();
    return {
      ...base,
      tag: outcome ? `${verb} ${outcome}` : verb,
      tone: outcomeTone(outcome),
      subject: !label || label === item.market.id ? 'a Polymarket market' : `“${label}”`,
    };
  }
  const parts = [item.market.label || item.market.id, formatApproxUsd(toNumber(item.notional))];
  if (isHyperliquidSpot(item.market.id)) parts.push('Spot');
  parts.push(formatSignedUsd(item.trade?.realizedPnlUsd));
  return {
    ...base,
    tag: hlTag(item.trade, verb),
    tone: item.trade?.action === 'liquidated' ? 'down' : 'neutral',
    subject: parts.filter(Boolean).join(' · '),
  };
}

export function toSidebarRows(items: readonly ActivityFeedItem[]): SidebarRow[] {
  return items.map(toRow);
}

export function formatShortAgo(iso: string, now = Date.now()): string {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return '';
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(time).toLocaleString('en-US', { month: 'short', day: 'numeric' });
}

export function fitTagCount(
  tagWidths: number[],
  moreWidth: number,
  gap: number,
  available: number,
): number {
  const n = tagWidths.length;
  let used = 0;
  const prefix = tagWidths.map((width, i) => {
    used += width + (i > 0 ? gap : 0);
    return used;
  });
  for (let k = n; k > 1; k -= 1) {
    const total = prefix[k - 1] + (k < n ? gap + moreWidth : 0);
    if (total <= available) return k;
  }
  return Math.min(n, 1);
}

export interface SidebarPostTag {
  text: string;
  tone: TagTone;
}

export interface SidebarPostRow {
  kind: 'post';
  key: string;
  source: string;
  name: string;
  handle: string;
  avatarUrl: string;
  eventTime: string;
  datedTime: boolean;
  href: string;
  external: boolean;
  tags: SidebarPostTag[];
  badge: string | null;
  title: string | null;
  summary: string;
}

export type SidebarFeedRow = SidebarRow | SidebarPostRow;

function postHref(post: ActivityFeedPost): { href: string; external: boolean } {
  if (post.source === 'x') {
    const match = /\/status\/(\d+)/.exec(post.url);
    if (match && post.actor.handle)
      return { href: `/${post.actor.handle}/status/${match[1]}`, external: false };
  }
  return { href: post.url, external: true };
}

export function toPostRow(post: ActivityFeedPost): SidebarPostRow {
  const tags = post.tags
    .map((tag) => ({ text: tag.text, tone: directionTone(tag.direction) }))
    .filter((tag) => tag.text);
  return {
    kind: 'post',
    key: `post:${post.eventId}`,
    source: post.source,
    name: post.actor.name?.trim() ?? '',
    handle: post.actor.handle,
    avatarUrl: post.actor.avatarUrl,
    eventTime: post.postedAt,
    datedTime: post.source === 'substack',
    ...postHref(post),
    tags,
    badge:
      tags.length === 1 && post.badge && post.badge.kind !== 'conviction' ? post.badge.text : null,
    title: post.title?.trim() || null,
    summary: post.summary.trim(),
  };
}

export function formatPostDate(iso: string): string {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return '';
  return new Date(time).toLocaleString('en-US', { month: 'short', day: 'numeric' });
}

export interface FeedStream<T> {
  items: readonly T[];
  nextBefore: string | null;
}

export type StreamKey = 'trades' | 'posts';

function timeOf(iso: string): number {
  const t = new Date(iso).getTime();
  return Number.isNaN(t) ? 0 : t;
}

function edgeOf<T>(stream: FeedStream<T> | null, time: (item: T) => string): number {
  if (!stream?.nextBefore || stream.items.length === 0) return Number.NEGATIVE_INFINITY;
  return timeOf(time(stream.items[stream.items.length - 1]));
}

const EMPTY_BOOST: ReadonlyMap<string, number> = new Map();

// Cap on calls pulled in from outside the loaded window, so personalisation stays a nudge, not a takeover.
const MAX_INJECTED_ROWS = 6;

// Interest is ranked into coarse tiers, not used raw, so call freshness still orders within a tier — otherwise the
// near-continuous score would bury a fresh call on a strong ticker under a stale one on a marginally stronger ticker.
const BOOST_TIER_STEP = 0.25;
function boostTier(score: number): number {
  return Math.ceil(score / BOOST_TIER_STEP);
}

// Feed tags carry `$BTC`, the recommendation signal carries `BTC`; both sides
// normalise through this before comparing, or the match silently never fires.
export function normalizeTicker(raw: string): string {
  return raw.trim().replace(/^\$/, '').toUpperCase();
}

// The reco vocabulary and the post vocabulary diverge: reco tags `HYPERLIQUID` while the tag's display is `$HYPE`, and
// equities tag `STOCK_ENTITY_NVDA` while reco keeps short `NVDA` (the display). So a tag is matched on BOTH its display
// ticker and its raw id key — matching on either alone silently misses half the cases.
function tagTickerKeys(tag: ActivityFeedPost['tags'][number]): string[] {
  const keys: string[] = [];
  const display = typeof tag.asset === 'string' ? normalizeTicker(tag.asset) : '';
  if (display) keys.push(display);
  if (typeof tag.assetId === 'string') {
    const colon = tag.assetId.indexOf(':');
    const raw = normalizeTicker(colon >= 0 ? tag.assetId.slice(colon + 1) : tag.assetId);
    if (raw && raw !== display) keys.push(raw);
  }
  return keys;
}

// A post's boost weight: the highest interest score among its tags that name a watched ticker, else 0. The score is
// the viewer's own, already recency-decayed server-side, so a higher one means a ticker they look at more lately.
export function postBoostScore(
  post: ActivityFeedPost,
  boostScores: ReadonlyMap<string, number>,
): number {
  if (boostScores.size === 0) return 0;
  let best = 0;
  for (const tag of post.tags) {
    for (const key of tagTickerKeys(tag)) {
      const score = boostScores.get(key);
      if (score !== undefined && score > best) best = score;
    }
  }
  return best;
}

export function mergeFeedStreams(
  trades: FeedStream<ActivityFeedItem> | null,
  posts: FeedStream<ActivityFeedPost> | null,
  boostScores: ReadonlyMap<string, number> = EMPTY_BOOST,
  injected: readonly ActivityFeedPost[] = [],
): { rows: SidebarFeedRow[]; loadMore: StreamKey | null } {
  const tradeEdge = edgeOf(trades, (item) => item.eventTime);
  const postEdge = edgeOf(posts, (item) => item.postedAt);
  const cutoff = Math.max(tradeEdge, postEdge);
  // Window rows from the paginated streams. A boosted post (score > 0) is kept even past the page edge, so a watched
  // call pins to the top instead of being clipped by the shallower stream's cutoff; trades are never boosted.
  const scored: { row: SidebarFeedRow; score: number }[] = [
    ...toSidebarRows(trades?.items ?? []).map((row) => ({ row, score: 0 })),
    ...(posts?.items ?? []).map((post) => ({
      row: toPostRow(post),
      score: postBoostScore(post, boostScores),
    })),
  ].filter(({ row, score }) => timeOf(row.eventTime) >= cutoff || score > 0);
  // Injected watched-ticker calls pulled from outside the window: cutoff-exempt, deduped against the window and each
  // other, dropped unless they actually match (so a backend that ignored the filter adds nothing). The per-count cap
  // is applied AFTER the author cap below, so author trimming cannot leave injected slots unused.
  const seen = new Set(scored.map(({ row }) => row.key));
  const injectedKeys = new Set<string>();
  const injectedRows: { row: SidebarFeedRow; score: number }[] = [];
  for (const post of injected) {
    const score = postBoostScore(post, boostScores);
    if (score <= 0) continue;
    const row = toPostRow(post);
    if (seen.has(row.key)) continue;
    seen.add(row.key);
    injectedKeys.add(row.key);
    injectedRows.push({ row, score });
  }

  const all = [...scored, ...injectedRows].sort(
    (a, b) => timeOf(b.row.eventTime) - timeOf(a.row.eventTime),
  );
  const scoreByKey = new Map(all.map(({ row, score }) => [row.key, score]));
  // Cap consecutive same-author runs on the CHRONOLOGICAL order — its actual purpose — THEN float watched calls to the
  // top, by coarse interest tier (fresher call first within a tier). Capping after the boost would let the boost
  // cluster one author into a fake run and drop a watched call that would otherwise show. With no boost every tier is
  // 0, so the second sort is a no-op and the feed is the plain chronological one. Time is the tiebreak, deterministic.
  const ordered = capConsecutiveByAuthor(
    all.map(({ row }) => row),
    MAX_CONSECUTIVE_PER_AUTHOR,
    (row) => (row.kind === 'trade' ? row.notional : 0),
  ).sort(
    (a, b) =>
      boostTier(scoreByKey.get(b.key) ?? 0) - boostTier(scoreByKey.get(a.key) ?? 0) ||
      timeOf(b.eventTime) - timeOf(a.eventTime),
  );
  // Keep at most MAX_INJECTED_ROWS of the injected calls, in final order, so what survives is author-diverse.
  let injectedShown = 0;
  const rows = ordered.filter((row) => {
    if (!injectedKeys.has(row.key)) return true;
    injectedShown += 1;
    return injectedShown <= MAX_INJECTED_ROWS;
  });
  const loadMore =
    cutoff === Number.NEGATIVE_INFINITY ? null : tradeEdge >= postEdge ? 'trades' : 'posts';
  return { rows, loadMore };
}
