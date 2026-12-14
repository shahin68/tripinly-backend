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
    expect(service(false).get('en').perks).toEqual([
      'pro.perks.routes',
      'pro.perks.times',
      'pro.perks.along',
      'pro.perks.trips',
      'pro.perks.photos',
    ]);
    expect(service(true, []).get('en').perks).not.toContain(
      'pro.perks.transit',
    );
  });

  it('names the regions, falling back to their own name', () => {
    // The stub has no region names, so the region's own one is used.
    expect(service(true).get('en').perks[1]).toBe('pro.perks.transit Vienna');
  });
});
