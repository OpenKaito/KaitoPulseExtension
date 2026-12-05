const FOLLOW_TESTID_RE = /^(\d+)-(follow|unfollow)$/;
const HANDLE_RE = /@(\w{1,15})\b/;

export type FollowState = {
  targetTwitterId: string | null;
  targetHandle: string | null;
  state: 'follow' | 'unfollow';
};

export function readFollowState(control: HTMLElement): FollowState | null {
  const targetHandle = control.getAttribute('aria-label')?.match(HANDLE_RE)?.[1] ?? null;
  const legacy = (control.getAttribute('data-testid') ?? '').match(FOLLOW_TESTID_RE);
  if (legacy) {
    return { targetTwitterId: legacy[1], targetHandle, state: legacy[2] as FollowState['state'] };
  }
  if (!targetHandle) return null;
  const state = control.getAttribute('aria-haspopup') === 'dialog' ? 'unfollow' : 'follow';
  return { targetTwitterId: null, targetHandle, state };
}

export function isFollowControlFor(
  state: FollowState,
  twitterId: string,
  handle: string | null,
): boolean {
  if (state.targetTwitterId) return state.targetTwitterId === twitterId;
  return handle != null && state.targetHandle?.toLowerCase() === handle.toLowerCase();
}

export const FOLLOW_STATE_ATTRIBUTES = ['data-testid', 'aria-haspopup', 'aria-label'];
