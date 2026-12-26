import type { ConfigService } from '@nestjs/config';
import type { I18nService } from 'nestjs-i18n';
import type { Env } from '../../common/config/env';
import { ProScreenService } from './pro-screen.service';

describe('ProScreenService', () => {
  const i18n = {
    t: (key: string, options?: { args?: { places?: string } }) =>
      options?.args?.places ? `${key} ${options.args.places}` : key,
  } as unknown as I18nService;
  const service = (transit: boolean, regions: string[] = ['vienna']) =>
    new ProScreenService(
      {
        get: (name: string) => (name === 'TRANSIT_ENABLED' ? transit : regions),
      } as unknown as ConfigService<Env, true>,
      i18n,
    );

  it('lists transit only while it runs somewhere', () => {
    const texts = (transit: boolean, regions?: string[]) =>
      service(transit, regions)
        .get('en')
        .perks.map((perk) => perk.text);
    expect(texts(false)).toEqual([
      'pro.perks.routes',
      'pro.perks.times',
      'pro.perks.along',
      'pro.perks.around',
      'pro.perks.unlimitedTrips',
      'pro.perks.invites',
      'pro.perks.trips',
      'pro.perks.photos',
      'pro.perks.spots',
    ]);
    expect(texts(true, [])).not.toContain('pro.perks.transit');
  });

  it('never names the places in the perk itself', () => {
    expect(service(true).get('en').perks[1].text).toBe('pro.perks.transit');
  });

  it('says where public transport works, only on its perk', () => {
    const perks = service(true).get('en').perks;
    expect(perks[1].link).toEqual({
      label: 'pro.transit.link',
      title: 'pro.transit.title',
      areas: [{ name: 'Vienna', text: 'pro.transit.areas.vienna' }],
      footer: 'pro.transit.footer',
    });
    expect(perks.filter((perk) => perk.link)).toHaveLength(1);
  });
});
