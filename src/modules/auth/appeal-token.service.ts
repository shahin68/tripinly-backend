import { HttpStatus, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { jwtVerify, SignJWT } from 'jose';
import type { Env } from '../../common/config/env';
import { AppException } from '../../common/errors/app.exception';
import { ErrorCode } from '../../common/errors/error-codes';

const ISSUER = 'tripinly';
/** Its own audience, so an access token is never an appeal token and the other way round. */
const AUDIENCE = 'tripinly-appeal';
const TTL_SECONDS = 60 * 60;

/**
 * The short-lived token a suspended person gets with ACCOUNT_SUSPENDED at
 * sign-in (02-domain-rules.md, "Reports, strikes and appeals"): it allows
 * only appealing the suspension and deleting the account, for one hour.
 */
@Injectable()
export class AppealTokenService {
  private readonly secret: Uint8Array;

  constructor(config: ConfigService<Env, true>) {
    this.secret = new TextEncoder().encode(
      config.get('JWT_ACCESS_SECRET', { infer: true }),
    );
  }

  issue(userId: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({})
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setSubject(userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + TTL_SECONDS)
      .sign(this.secret);
  }

  /** The suspended user's id, else 401 APPEAL_TOKEN_INVALID. */
  async verify(token: string): Promise<string> {
    try {
      const { payload } = await jwtVerify(token, this.secret, {
        issuer: ISSUER,
        audience: AUDIENCE,
        algorithms: ['HS256'],
      });
      if (typeof payload.sub === 'string') return payload.sub;
    } catch {
      // Expired or forged: the same answer.
    }
    throw new AppException(
      ErrorCode.APPEAL_TOKEN_INVALID,
      HttpStatus.UNAUTHORIZED,
    );
  }
}
