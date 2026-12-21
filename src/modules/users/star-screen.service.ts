import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { I18nService } from 'nestjs-i18n';
import type { Env } from '../../common/config/env';
import { PrismaService } from '../../common/prisma/prisma.service';
import { EntitlementService } from '../billing/entitlement.service';
import { voteWeight } from '../places/spot-rules';
import type { StarPerkIcon, StarScreenDto } from './star-screen.dto';

/**
 * The trusted star screen (GET /me/star, Shahin 2026-12-13): its words and what the star gives, decided here so the
 * list changes without an app update. Only what the star really does is listed.
 */
@Injectable()
export class StarScreenService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<Env, true>,
    private readonly entitlements: EntitlementService,
    private readonly i18n: I18nService,
  ) {}

  async get(userId: string, lang: string): Promise<StarScreenDto> {
    const user = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId },
      select: { trustedAt: true, trustEarnedAt: true },
    });
    const state =
      user.trustedAt != null
        ? 'shown'
        : user.trustEarnedAt != null
          ? 'paused'
          : 'none';
    // What my vote counts with the star: also while paused or not yet earned, as what the star gives.
    const weight = voteWeight(
      { trusted: true, pro: await this.entitlements.isPro(userId) },
      {
        trusted: this.config.get('APP_VOTE_WEIGHT_TRUSTED', { infer: true }),
        pro: this.config.get('APP_VOTE_WEIGHT_PRO', { infer: true }),
      },
    );
    const t = (key: string, args?: Record<string, unknown>) =>
      this.i18n.t(`star.${key}`, { lang, args });
    const perks: { icon: StarPerkIcon; key: string; shown: boolean }[] = [
      { icon: 'star', key: 'star', shown: true },
      { icon: 'vote', key: 'vote', shown: weight > 1 },
      { icon: 'photo', key: 'brand_photos', shown: true },
    ];
    return {
      state,
      title: t(`${state}.title`),
      body: t(`${state}.body`),
      perks: perks
        .filter((perk) => perk.shown)
        .map((perk) => ({
          icon: perk.icon,
          text: t(`perks.${perk.key}`, { weight }),
        })),
      footer: t(`${state}.footer`),
      button: t(`${state}.button`),
    };
  }
}
