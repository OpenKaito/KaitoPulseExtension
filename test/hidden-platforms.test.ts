import assert from 'node:assert/strict';
import test from 'node:test';

import { hiddenPlatforms } from '../src/shared/hidden-platforms.ts';

test('hides a platform tagged with a hidden category', () => {
  const hidden = hiddenPlatforms([
    { platform: 'hyperliquid', category: 'perps' },
    { platform: 'polymarket', category: 'prediction' },
  ]);
  assert.equal(hidden.has('polymarket'), true);
  assert.equal(hidden.has('hyperliquid'), false);
});

test('leaves non-hidden platforms with no category alone', () => {
  const hidden = hiddenPlatforms([{ platform: 'hyperliquid' }, { platform: 'lighter', category: null }]);
  assert.equal(hidden.size, 0);
});
