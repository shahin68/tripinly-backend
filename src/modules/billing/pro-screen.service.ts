import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { I18nService } from 'nestjs-i18n';
import type { Env } from '../../common/config/env';
import { TRANSIT_REGIONS } from '../routing/transit/transit-regions';
import type {
  ProPerkLinkDto,
  ProPlanTextsDto,
  ProScreenDto,
} from './pro-screen.dto';

/**
 * The paywall's words (GET /me/pro/screen, Shahin 2026-12-14): decided here, like the star screen, so they change
 * without an app update. Only what Pro really adds is listed, never numbers ("higher limits") and never vote weight.
 */
@Injectable()
export class ProScreenService {
  constructor(
    private readonly config: ConfigService<Env, true>,
    private readonly i18n: I18nService,
  ) {}

  get(lang: string): ProScreenDto {
    const t = (key: string, args?: Record<string, unknown>) =>
      this.i18n.t(`pro.${key}`, { lang, args });
    const regions = this.config.get('TRANSIT_ENABLED', { infer: true })
      ? this.config.get('TRANSIT_REGIONS', { infer: true })
      : [];
    const perks: { key: string; shown: boolean }[] = [
      { key: 'routes', shown: true },
      { key: 'transit', shown: regions.length > 0 },
      { key: 'times', shown: true },
      { key: 'along', shown: true },
      { key: 'around', shown: true },
      { key: 'unlimitedTrips', shown: true },
      { key: 'invites', shown: true },
      { key: 'trips', shown: true },
      { key: 'photos', shown: true },
      { key: 'spots', shown: true },
    ];
    // The region names in this language, falling back to the region's own name.
    const regionName = (id: string): string => {
      const key = `pro.regions.${id}`;
      const name: string = this.i18n.t(key, { lang });
      return name === key ? TRANSIT_REGIONS[id].name : name;
    };
    // Public transport works only in some places: a sheet says where, and what runs there (Shahin, 2026-12-15).
    const transitLink: ProPerkLinkDto = {
      label: t('transit.link'),
      title: t('transit.title'),
      areas: regions.map((id) => ({
        name: regionName(id),
        text: t(`transit.areas.${id}`),
      })),
      footer: t('transit.footer'),
    };
    const plan = (id: 'yearly' | 'monthly' | 'lifetime'): ProPlanTextsDto => ({
      name: t(`plans.${id}.name`),
      note: t(`plans.${id}.note`),
      billing: t(`plans.${id}.billing`),
    });
    return {
      title: t('title'),
      perks: perks
        .filter((perk) => perk.shown)
        .map((perk) => ({
          // Never names the places: Pro gives transit wherever we have it; the sheet says where (Shahin, 2026-12-15).
          text: t(`perks.${perk.key}`),
          ...(perk.key === 'transit' ? { link: transitLink } : {}),
        })),
      plans: {
        yearly: plan('yearly'),
        monthly: plan('monthly'),
        lifetime: plan('lifetime'),
      },
      button: t('button'),
      restore: t('restore'),
      terms: t('terms'),
      privacy: t('privacy'),
      activeTitle: t('active.title'),
      activeBody: t('active.body'),
      manage: t('active.manage'),
    };
  }
}
