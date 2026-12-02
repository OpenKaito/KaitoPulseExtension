import type { ProofStage } from '@/shared/messages';

export type TabCloseDecision = 'ignore' | 'defer' | 'interrupt';

export function decideTabClose(input: {
  stage: ProofStage | undefined;
  pastPointOfNoReturn: boolean;
}): TabCloseDecision {
  if (input.pastPointOfNoReturn || input.stage === 'submitting') return 'ignore';
  if (input.stage === 'generating_proof') return 'defer';
  return 'interrupt';
}
