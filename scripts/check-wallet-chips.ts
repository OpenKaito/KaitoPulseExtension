import { hoverCardToPopoverData } from '@/signal/social-card-map';
import type {
  HoverCardPlatformTotal,
  HoverCardResult,
  HyperliquidBlock,
} from '@/shared/social-card';

const results: string[] = [];
function check(label: string, actual: unknown, expected: unknown): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  results.push(
    `${a === e ? 'PASS' : 'FAIL'}  ${label}${a === e ? '' : `\n        got ${a}\n        want ${e}`}`,
  );
}

const ADDRESS = '0x8def7c1b4e0a6f3d9c85a2b71f4e0d3c6a9b2dae';

function hl(wallet: string, upnl: number): HyperliquidBlock {
  return {
    wallet,
    accountValue: 100,
    pnlAllTime: 10,
    uPnl: upnl,
    positionsCount: 1,
    positions: [],
    pnlSeries: { '1D': [], '1W': [], '1M': [], ALL: [] },
  };
}

function total(over: Partial<HoverCardPlatformTotal>): HoverCardPlatformTotal {
  return {
    platform: 'hyperliquid',
    valueLabel: 'Account Value',
    totalAccounts: 4,
    publicAccounts: 2,
    valueUsd: 100,
    pnlUsd: 10,
    ...over,
  };
}

const card = (over: Partial<HoverCardResult>): HoverCardResult => ({
  twitterId: '1',
  smartFollowers: null,
  hyperliquid: null,
  meta: { partial: false, sources: { sf: 'ok', hyperliquid: 'ok' } },
  ...over,
});

const hlTotal = (over: Partial<HoverCardPlatformTotal>): HoverCardPlatformTotal => total(over);

check(
  "platform Total UPnL comes from the platform total, not the served wallet's",
  hoverCardToPopoverData(
    card({ hyperliquid: hl(ADDRESS, 12), tradingPlatformTotals: [hlTotal({ upnlUsd: 8_650.02 })] }),
  ).hyperliquid?.upnl,
  '$8,650.02',
);

check(
  'a platform with no upnl at all renders as no-total, not $0.00',
  hoverCardToPopoverData(
    card({ hyperliquid: hl(ADDRESS, 12), tradingPlatformTotals: [hlTotal({ upnlUsd: null })] }),
  ).hyperliquid?.upnl,
  '-',
);

check(
  'an older backend without the field falls back to summing the blocks',
  hoverCardToPopoverData(
    card({ hyperliquid: hl(ADDRESS, 12), tradingPlatformTotals: [hlTotal({})] }),
  ).hyperliquid?.upnl,
  '$12.00',
);

console.log(results.join('\n'));
console.log(`\n${results.filter((r) => r.startsWith('PASS')).length}/${results.length} passed`);
if (results.some((r) => r.startsWith('FAIL'))) process.exitCode = 1;
