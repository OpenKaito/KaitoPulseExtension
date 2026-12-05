import type { FollowActionReport } from './recommend-follow';

export type TabMessage =
  | { type: 'kaito:openVerifyPanel'; taskId?: string; expectedAccountId?: string }
  | { type: 'kaito:followFromRecommendation'; twitterId: string; handle?: string }
  | { type: 'kaito:followFromRecommendationConfirmed'; twitterId: string }
  | { type: 'kaito:followActionReport'; report: FollowActionReport };

export type TabMessageType = TabMessage['type'];
