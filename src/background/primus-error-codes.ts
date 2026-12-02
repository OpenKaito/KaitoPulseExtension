import type { ProofErrorCode } from '@/shared/messages';

const PRIMUS_BUSY = /\b00003\b/;
const PRIMUS_CONDITION_FAILED = /\b00103\b/;

export function isPrimusBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return PRIMUS_BUSY.test(message);
}

export function classifyKnownPrimusFailure(text: string): ProofErrorCode | undefined {
  if (PRIMUS_BUSY.test(text)) return 'proof_initialization_failed';
  if (PRIMUS_CONDITION_FAILED.test(text)) return 'platform_unreadable';
  if (text.toLowerCase().includes('is showing error page')) return 'network_error';
  return undefined;
}
