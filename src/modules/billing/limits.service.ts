import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import { PrismaService } from '../../common/prisma/prisma.service';
import { EntitlementService } from './entitlement.service';

/**
 * Limits that depend on who someone is (Two worlds, 2026-12-13): Pro gets its
 * own Railway numbers (APP_PRO_*) or no limit (null), and Pro or trusted
 * people skip a new account's first-spot wait. Every limit is a Railway
 * variable (Shahin 2026-12-19). Someone over a free limit after Pro ends keeps
 * everything and just can't add more.
 * Pro never buys approval or a place on trip maps; those rules live elsewhere.
 */
@Injectable()
export class LimitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly entitlements: EntitlementService,
  ) {}

  /** Pro or trusted: a new account's one-spot week (APP_SPOT_MAP_FIRST_SPOT_WAIT_DAYS) doesn't hold them back. */
  async skipsSpotWait(userId: string): Promise<boolean> {
    if (await this.isTrusted(userId)) return true;
    return this.entitlements.isPro(userId);
  }

  /** Spots put on Spotlight within APP_SPOT_MAP_COOLDOWN_HOURS (0 = no cap). */
  async spotMapCap(userId: string): Promise<number> {
    return (await this.entitlements.isPro(userId))
      ? this.config.get('APP_PRO_SPOT_MAP_CAP', { infer: true })
      : this.config.get('APP_SPOT_MAP_CAP', { infer: true });
  }

  /** Photos one person adds at one stop, place or spot. */
  async photosPerLocation(userId: string): Promise<number> {
    return (await this.entitlements.isPro(userId))
      ? this.config.get('APP_PRO_PHOTOS_PER_LOCATION', { infer: true })
      : this.config.get('APP_PHOTOS_PER_LOCATION', { infer: true });
  }

  /** Photos one person has in all (trip and place photos). */
  async photosPerAccount(userId: string): Promise<number> {
    return (await this.entitlements.isPro(userId))
      ? this.config.get('APP_PRO_PHOTOS_PER_ACCOUNT', { infer: true })
      : this.config.get('APP_PHOTOS_PER_ACCOUNT', { infer: true });
  }

  /** Trips one person owns; null = no limit (Pro). */
  async tripsPerUser(userId: string): Promise<number | null> {
    return (await this.entitlements.isPro(userId))
      ? null
      : this.config.get('APP_TRIPS_PER_USER', { infer: true });
  }

  /** Open invite links in one trip: the owner's Pro decides; null = no limit. */
  async tripMaxInvites(ownerId: string): Promise<number | null> {
    return (await this.entitlements.isPro(ownerId))
      ? null
      : this.config.get('APP_TRIP_MAX_INVITES', { infer: true });
  }

  /** People in a trip, owner included: the owner's Pro decides. */
  async tripMaxMembers(ownerId: string): Promise<number> {
    return (await this.entitlements.isPro(ownerId))
      ? this.config.get('APP_PRO_TRIP_MAX_MEMBERS', { infer: true })
      : this.config.get('APP_TRIP_MAX_MEMBERS', { infer: true });
  }

  /** Days in a trip: the owner's Pro decides. */
  async tripMaxDays(ownerId: string): Promise<number> {
    return (await this.entitlements.isPro(ownerId))
      ? this.config.get('APP_PRO_TRIP_MAX_DAYS', { infer: true })
      : this.config.get('APP_TRIP_MAX_DAYS', { infer: true });
  }

  isPro(userId: string): Promise<boolean> {
    return this.entitlements.isPro(userId);
  }

  private async isTrusted(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { trustedAt: true },
    });
    return user?.trustedAt != null;
  }
}
