import assert from 'node:assert/strict';
import test from 'node:test';
import { decideTabClose } from '../src/background/proof-tab-close.ts';

test('a close while generating is left to the attestation, which keeps going detached', () => {
  assert.equal(decideTabClose({ stage: 'generating_proof', pastPointOfNoReturn: false }), 'defer');
});

test('a close after the proof is generated does not discard it', () => {
  assert.equal(decideTabClose({ stage: 'submitting', pastPointOfNoReturn: false }), 'ignore');
  assert.equal(decideTabClose({ stage: 'generating_proof', pastPointOfNoReturn: true }), 'ignore');
});

test('a close before generating still ends the proof', () => {
  for (const stage of ['opening_page', 'reading_data', undefined] as const) {
    assert.equal(decideTabClose({ stage, pastPointOfNoReturn: false }), 'interrupt');
  }
});
