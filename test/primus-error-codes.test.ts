import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyKnownPrimusFailure, isPrimusBusyError } from '../src/background/primus-error-codes.ts';

const busy =
  '00003: An attestation process is currently being generated. Please try again later.: {"code":"00003"}';

test('Primus busy, condition-failed and Chrome error pages get their own codes', () => {
  assert.equal(isPrimusBusyError(new Error(busy)), true);
  assert.equal(isPrimusBusyError(new Error('100003 something')), false);
  assert.equal(classifyKnownPrimusFailure(busy.toLowerCase()), 'proof_initialization_failed');
  assert.equal(
    classifyKnownPrimusFailure('00103: this account may have already been bound to a wallet address'),
    'platform_unreadable',
  );
  assert.equal(classifyKnownPrimusFailure('frame with id 0 is showing error page'), 'network_error');
  assert.equal(classifyKnownPrimusFailure('frame with id 0 was removed.'), undefined);
});
