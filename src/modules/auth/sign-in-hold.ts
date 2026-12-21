import { createHmac } from 'node:crypto';
import type { AuthProvider } from '../../generated/prisma/client';

/**
 * Keyed hash of a sign-in (provider + subject), kept when an account is
 * deleted while suspended so the same Google or Apple account can't sign up
 * again for SUSPENDED_SIGN_IN_HOLD_DAYS. Never the email.
 */
export function signInHash(
  provider: AuthProvider,
  subject: string,
  key: Buffer,
): string {
  return createHmac('sha256', key)
    .update(`${provider}:${subject}`)
    .digest('hex');
}
