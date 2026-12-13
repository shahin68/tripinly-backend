import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import type { Env } from '../../common/config/env';
import { PrismaService } from '../../common/prisma/prisma.service';
import { MAX_PHOTOS_PER_MARKER } from '../photos/photos.dto';
import { EntitlementService } from './entitlement.service';

/**
 * Limits that depend on who someone is (Two worlds, 2026-12-13): Pro has no
 * visible caps, only hidden safety caps with their own higher Railway numbers
 * (APP_PRO_*), and Pro or trusted people skip a new account's first-spot wait.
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

  /** Place photos in 24 hours. */
  async placePhotoDailyLimit(userId: string): Promise<number> {
    return (await this.entitlements.isPro(userId))
      ? this.config.get('APP_PRO_PHOTO_DAILY_LIMIT', { infer: true })
      : this.config.get('APP_PLACE_PHOTO_DAILY_LIMIT', { infer: true });
  }

  /** Photos in one stop's trip album when this person adds one. */
  async photosPerStop(userId: string): Promise<number> {
    return (await this.entitlements.isPro(userId))
      ? this.config.get('APP_PRO_PHOTOS_PER_STOP', { infer: true })
      : MAX_PHOTOS_PER_MARKER;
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

  private async isTrusted(userId: string): Promise<boolean> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { trustedAt: true },
    });
    return user?.trustedAt != null;
  }
}
