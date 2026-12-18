/**
 * Stable error codes. Clients switch on these, never on the message text.
 * Keep in sync with "Stable error codes" in docs/knowledge/04-api-spec.md and
 * add a translation for each code to every i18n/<lang>/errors.json.
 */
export const ErrorCode = {
  UNAUTHENTICATED: 'UNAUTHENTICATED',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  REFRESH_TOKEN_REUSED: 'REFRESH_TOKEN_REUSED',
  ONBOARDING_INCOMPLETE: 'ONBOARDING_INCOMPLETE',
  CONSENT_REQUIRED: 'CONSENT_REQUIRED',
  AGE_REQUIREMENT_NOT_MET: 'AGE_REQUIREMENT_NOT_MET',
  USERNAME_TAKEN: 'USERNAME_TAKEN',
  USERNAME_INVALID: 'USERNAME_INVALID',
  USERNAME_CHANGE_TOO_SOON: 'USERNAME_CHANGE_TOO_SOON',
  VALIDATION_FAILED: 'VALIDATION_FAILED',
  NOT_FOUND: 'NOT_FOUND',
  FORBIDDEN: 'FORBIDDEN',
  TRIP_NOT_COPYABLE: 'TRIP_NOT_COPYABLE',
  /** The trip owner declined my request to join; it can't be sent again (409). */
  JOIN_REQUEST_DECLINED: 'JOIN_REQUEST_DECLINED',
  USER_BLOCKED: 'USER_BLOCKED',
  INVITE_EXPIRED: 'INVITE_EXPIRED',
  PHOTO_LIMIT_REACHED: 'PHOTO_LIMIT_REACHED',
  /** Place photos per person in 24 hours (APP_PLACE_PHOTO_DAILY_LIMIT); `details.max` (422). */
  DAILY_PHOTO_LIMIT_REACHED: 'DAILY_PHOTO_LIMIT_REACHED',
  /** Deleting a stop would delete other people's photos, comments or likes; repeat with confirm=true (409). */
  STOP_HAS_OTHERS_CONTENT: 'STOP_HAS_OTHERS_CONTENT',
  /** Days per trip, markers per day, trips per user, active invites; `details.resource` and `details.max`. */
  LIMIT_REACHED: 'LIMIT_REACHED',
  UPLOAD_TOO_LARGE: 'UPLOAD_TOO_LARGE',
  UNSUPPORTED_MEDIA_TYPE: 'UNSUPPORTED_MEDIA_TYPE',
  PREMIUM_REQUIRED: 'PREMIUM_REQUIRED',
  RATE_LIMITED: 'RATE_LIMITED',
  ACCOUNT_SUSPENDED: 'ACCOUNT_SUSPENDED',
  /** A new sign-up with a Google or Apple account whose account was deleted while suspended; `details.until` (403). */
  SUSPENDED_ACCOUNT_DELETED: 'SUSPENDED_ACCOUNT_DELETED',
  REAUTH_REQUIRED: 'REAUTH_REQUIRED',
  /** The Google/Apple proof sent to confirm account deletion is invalid or belongs to another account (403). */
  REAUTH_FAILED: 'REAUTH_FAILED',
  ROUTING_UNAVAILABLE: 'ROUTING_UNAVAILABLE',
  /** Public transport routes aren't available between these points (switched off, or outside TRANSIT_REGIONS) (422). */
  TRANSIT_NO_COVERAGE: 'TRANSIT_NO_COVERAGE',
  /** No public transport connection and too far to walk at that time (422). */
  TRANSIT_NO_CONNECTION: 'TRANSIT_NO_CONNECTION',
  BBOX_TOO_LARGE: 'BBOX_TOO_LARGE',
  /** The Idempotency-Key was already used for a different request (422). */
  IDEMPOTENCY_KEY_REUSED: 'IDEMPOTENCY_KEY_REUSED',
  /** The first request with this Idempotency-Key is still running (409). */
  IDEMPOTENCY_KEY_IN_PROGRESS: 'IDEMPOTENCY_KEY_IN_PROGRESS',
  /** A client-chosen `id` on create already exists (409). */
  ID_CONFLICT: 'ID_CONFLICT',
  /** Custom spots: spots with a similar name are near; `details.matches` (SimilarSpotDto[]). Nothing was saved (409). */
  SIMILAR_SPOTS_FOUND: 'SIMILAR_SPOTS_FOUND',
  /** The week after my first spot on the map still runs (APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS); the stop is saved, private; `details.markerId` when one was made (403). */
  SPOT_MAP_LIMIT: 'SPOT_MAP_LIMIT',
  /** The hidden cap (APP_SPOT_MAP_CAP per APP_SPOT_MAP_COOLDOWN_HOURS); the stop is saved, private; `details.markerId` when one was made (429). */
  SPOT_MAP_COOLDOWN: 'SPOT_MAP_COOLDOWN',
  /** This field of the spot can't change in its state (a hot spot keeps its name and kind), or it's not my spot (409). */
  SPOT_NOT_EDITABLE: 'SPOT_NOT_EDITABLE',
  /** The spot left Spotlight for good (faded or voted not real): it can't be put on Spotlight again (409). */
  SPOT_CANT_RETURN: 'SPOT_CANT_RETURN',
  /** "Is this spot real?" is closed for me: my own spot, I answered already, or it is approved (409). */
  SPOT_VOTE_CLOSED: 'SPOT_VOTE_CLOSED',
  /** My account is younger than APP_MIN_ACCOUNT_DAYS: no vote yet (403). */
  VOTE_ACCOUNT_TOO_NEW: 'VOTE_ACCOUNT_TOO_NEW',
  /** Others added to this spot (a comment, a vote or a photo; flames alone never count): the maker can only leave it (409). */
  SPOT_HAS_CONTRIBUTIONS: 'SPOT_HAS_CONTRIBUTIONS',
  /** Nobody else added to this spot: the maker deletes it instead of leaving (409). */
  SPOT_NO_CONTRIBUTIONS: 'SPOT_NO_CONTRIBUTIONS',
  /** This item (or suspension) already has an appeal; the app shows Appealed (409). */
  ALREADY_APPEALED: 'ALREADY_APPEALED',
  NOTIFICATION_KEPT: 'NOTIFICATION_KEPT',
  /** The appeal token is missing, expired or not for a suspended account (401). */
  APPEAL_TOKEN_INVALID: 'APPEAL_TOKEN_INVALID',
  /** This app version is too old for the endpoint (the old Explore and Search tabs); the app asks to update (410). */
  APP_UPDATE_REQUIRED: 'APP_UPDATE_REQUIRED',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
  INTERNAL_ERROR: 'INTERNAL_ERROR',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export const ERROR_CODES = Object.values(ErrorCode);
