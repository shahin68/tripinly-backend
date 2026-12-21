export const SOCIAL_QUEUE = 'social';

export const SocialJobs = {
  /** Nightly: rebuild like and comment counters and place popularity. */
  RECOUNT: 'recount',
  /** Nightly: set or clear everyone's trust star (TrustService). */
  TRUST: 'trust',
} as const;
