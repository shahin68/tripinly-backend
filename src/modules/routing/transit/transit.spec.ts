import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { envSchema } from '../../../common/config/env';
import { pick, shiftItinerary, typicalTimes } from './transit-planner';
import { MvoClient, newestVersions, versionsTag } from './mvo';
import { regionFor, transitCredit, TRANSIT_REGIONS } from './transit-regions';
import { type MotisPlan, toPlan } from './transit.provider';

const fixture = (name: string) =>
  JSON.parse(
    readFileSync(join(__dirname, '../../../../test/fixtures', name), 'utf8'),
  ) as MotisPlan;
const rides = toPlan(fixture('motis-plan-vienna.json'));
const walkOnly = toPlan(fixture('motis-walk-vienna.json'));
const LEAVE = new Date('2026-11-17T09:42:00Z');

describe('toPlan', () => {
  it('maps MOTIS legs to walks and rides with the line colours', () => {
    const [u2] = rides.itineraries;
    expect(u2.departure).toBe('2026-11-17T09:44:00.000Z');
    expect(u2.arrival).toBe('2026-11-17T09:57:00.000Z');
    expect(u2.steps.map((step) => step.kind)).toEqual(['walk', 'ride', 'walk']);
    const ride = u2.steps[1];
    expect(ride).toMatchObject({
      vehicle: 'subway',
      line: { name: 'U2', color: '#A862A4', textColor: '#FFFFFF' },
      headsign: 'Wien Karlsplatz',
      from: { name: 'Museumsquartier' },
      to: { name: 'Karlsplatz' },
      durationSeconds: 120,
    });
    // The route's own ends have no name (MOTIS calls them START and END).
    expect(u2.steps[0].from.name).toBeNull();
    expect(u2.steps[2].to.name).toBeNull();
    expect(u2.steps[0].distanceMeters).toBe(292);
    // Precision 6 decoded: the path starts where the walk starts.
    expect(u2.steps[0].path[0].lat).toBeCloseTo(48.2027, 3);
    expect(ride.distanceMeters).toBeGreaterThan(500);
    expect(rides.itineraries[1].steps[1].vehicle).toBe('tram');
    expect(rides.walk).toBeNull();
    expect(walkOnly.walk?.steps).toHaveLength(1);
  });

  it('maps a car to or from a stop to a drive, with no vehicle, line or stops', () => {
    const body = fixture('motis-plan-vienna.json');
    const legs = body.itineraries![0].legs;
    legs[legs.length - 1].mode = 'CAR';
    const steps = toPlan(body).itineraries[0].steps;
    expect(steps.map((step) => step.kind)).toEqual(['walk', 'ride', 'drive']);
    expect(steps[2]).toMatchObject({
      vehicle: null,
      line: null,
      headsign: null,
      stops: 0,
    });
  });
});

describe('pick', () => {
  it('takes the earliest arrival when leaving at a time', () => {
    expect(pick(rides, LEAVE, false)?.steps[1].line?.name).toBe('U2');
    // Leaving after the U2 has gone: the next one.
    expect(
      pick(rides, new Date('2026-11-17T09:45:00Z'), false)?.steps[1].line?.name,
    ).toBe('D');
  });

  it('takes the latest departure when arriving by a time', () => {
    expect(
      pick(rides, new Date('2026-11-17T10:00:00Z'), true)?.steps[1].line?.name,
    ).toBe('2');
    expect(
      pick(rides, new Date('2026-11-17T09:58:00Z'), true)?.steps[1].line?.name,
    ).toBe('U2');
  });

  it('walks when walking arrives no later, from the requested time', () => {
    const both = { ...rides, walk: walkOnly.walk };
    // 818 s on foot arrives 09:55, before the U2 (09:57).
    const walk = pick(both, LEAVE, false);
    expect(walk?.steps.map((step) => step.kind)).toEqual(['walk']);
    expect(walk?.departure).toBe(LEAVE.toISOString());
    // Arriving by 10:00: on foot means leaving 09:46:20, tram 2 leaves later (09:47).
    const by = pick(both, new Date('2026-11-17T10:00:00Z'), true);
    expect(by?.steps[1]?.line?.name).toBe('2');
    expect(pick({ itineraries: [], walk: null }, LEAVE, false)).toBeNull();
  });
});

describe('typicalTimes', () => {
  const now = new Date('2026-11-15T12:00:00Z');
  const iso = (dates: Date[]) => dates.map((date) => date.toISOString());

  it('tries only the past week for a time in the coming week', () => {
    // Tuesday 2026-11-17: its own timetable may have ended, last Tuesday stands in.
    expect(iso(typicalTimes(LEAVE, now, 'Europe/Vienna'))).toEqual([
      new Date(LEAVE.getTime() - 7 * 86_400_000).toISOString(),
    ]);
  });

  it('moves far dates to the same weekday and clock time in the coming week, then the past week', () => {
    // Tuesday 2027-03-30 10:42 summer time (08:42Z) -> Tuesdays 2026-11-17 and 2026-11-10 10:42 winter time (09:42Z).
    expect(
      iso(typicalTimes(new Date('2027-03-30T08:42:00Z'), now, 'Europe/Vienna')),
    ).toEqual(['2026-11-17T09:42:00.000Z', '2026-11-10T09:42:00.000Z']);
    // A past date moves forward the same way.
    expect(
      iso(typicalTimes(new Date('2026-10-20T08:42:00Z'), now, 'Europe/Vienna')),
    ).toEqual(['2026-11-17T09:42:00.000Z', '2026-11-10T09:42:00.000Z']);
  });

  it('takes the week before when the past week is the requested time', () => {
    // Thursday 2026-11-12, three days ago: the coming Thursday, then the one before.
    expect(
      iso(typicalTimes(new Date('2026-11-12T09:00:00Z'), now, 'Europe/Vienna')),
    ).toEqual(['2026-11-19T09:00:00.000Z', '2026-11-05T09:00:00.000Z']);
  });

  it('tries next week, then last week for "now"', () => {
    // Spotlight asks for now, rounded down to the minute: Sunday 2026-12-13
    // 22:24 Vienna after the timetable ended on Dec 12 (2026-12-13 bug: only
    // next week was tried, which the ended timetable didn't have either).
    const asked = new Date('2026-12-13T21:24:00Z');
    expect(
      iso(
        typicalTimes(asked, new Date('2026-12-13T21:24:37Z'), 'Europe/Vienna'),
      ),
    ).toEqual(['2026-12-20T21:24:00.000Z', '2026-12-06T21:24:00.000Z']);
    // Exactly now: the past week only.
    expect(iso(typicalTimes(asked, asked, 'Europe/Vienna'))).toEqual([
      '2026-12-06T21:24:00.000Z',
    ]);
  });
});

describe('shiftItinerary', () => {
  it('shifts every time of a trip', () => {
    const [u2] = rides.itineraries;
    const moved = shiftItinerary(u2, 60_000);
    expect(moved.departure).toBe('2026-11-17T09:45:00.000Z');
    expect(moved.steps[2].to.time).toBe('2026-11-17T09:58:00.000Z');
  });
});

describe('transit regions', () => {
  it('finds the city containing both ends', () => {
    const opera = { lat: 48.2031, lng: 16.3691 };
    const schoenbrunn = { lat: 48.1845, lng: 16.3122 };
    const graz = { lat: 47.0707, lng: 15.4395 };
    expect(regionFor(['vienna'], opera, schoenbrunn)?.id).toBe('vienna');
    expect(regionFor(['vienna'], opera, graz)).toBeUndefined();
    expect(regionFor([], opera, schoenbrunn)).toBeUndefined();
  });

  it('accepts only cities with a recipe in TRANSIT_REGIONS', () => {
    const base = {
      DATABASE_URL: 'postgres://x',
      REDIS_URL: 'redis://x',
      JWT_ACCESS_SECRET: 'x'.repeat(32),
      ENCRYPTION_KEY: Buffer.alloc(32).toString('base64'),
    };
    expect(envSchema.parse(base).TRANSIT_REGIONS).toEqual(['vienna']);
    expect(envSchema.parse(base).TRANSIT_ENABLED).toBe(false);
    expect(
      envSchema.safeParse({ ...base, TRANSIT_REGIONS: 'vienna,atlantis' })
        .success,
    ).toBe(false);
    expect(
      envSchema.safeParse({ ...base, TRANSIT_REGIONS: 'toString' }).success,
    ).toBe(false);
  });

  it('covers all of Austria with the austria region, Vienna to Graz included', () => {
    const opera = { lat: 48.2031, lng: 16.3691 };
    const graz = { lat: 47.0707, lng: 15.4395 };
    const innsbruck = { lat: 47.2692, lng: 11.4041 };
    expect(regionFor(['austria'], opera, graz)?.id).toBe('austria');
    expect(regionFor(['austria'], graz, innsbruck)?.id).toBe('austria');
  });

  it('names each credit once, however many feeds share it', () => {
    const credit = transitCredit([TRANSIT_REGIONS.austria]);
    expect(credit).toBe(
      'Datenquelle: Mobilitätsverbünde Österreich OG – data.mobilitaetsverbuende.at',
    );
  });
});

describe('MVO data sets', () => {
  const version = (year: string, id: string) => ({
    year,
    dataSetVersion: { id, created: '2026-12-14T03:00:00Z' },
  });

  it('takes the two newest timetable years, newest first', () => {
    const versions = newestVersions({
      id: '7',
      name: 'Fahrplandaten Verkehrsverbund Ost-Region (GTFS)',
      activeVersions: [
        version('2025', '10'),
        version('2027', '30'),
        version('2026', '20'),
      ],
    });
    expect(versions.map((v) => v.year)).toEqual(['2027', '2026']);
    expect(versionsTag(versions)).toBe('2027:30,2026:20');
  });

  it('has no versions for a data set without timetable years', () => {
    expect(newestVersions({ id: '7', name: 'x' })).toEqual([]);
  });

  describe('MvoClient', () => {
    afterEach(() => jest.restoreAllMocks());
    const urlOf = (input: string | URL | Request): string =>
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const json = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status });

    it('signs in, finds a data set by its German name and asks for a year with the token', async () => {
      const fetch = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (input) =>
          urlOf(input).includes('openid-connect')
            ? json({ access_token: 'tok' })
            : urlOf(input).includes('/file')
              ? new Response('zip')
              : json([
                  {
                    id: '7',
                    name: 'Fahrplandaten Linz AG (GTFS)',
                    activeVersions: [
                      { year: '2027', dataSetVersion: { id: '1' } },
                    ],
                  },
                ]),
        );
      const client = new MvoClient('user', 'secret');
      const dataSet = await client.dataSet('Fahrplandaten Linz AG (GTFS)');
      await client.file(dataSet, '2027');
      const fileCall = fetch.mock.calls.find(([url]) =>
        urlOf(url).endsWith('/data-sets/7/2027/file'),
      );
      expect(fileCall?.[1]?.headers).toEqual(
        expect.objectContaining({ Authorization: 'Bearer tok' }),
      );
    });

    it('finds a data set by nameDe and reads its years from its own page when the list has none', async () => {
      const fetch = jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (input) => {
          const url = urlOf(input);
          if (url.includes('openid-connect'))
            return json({ access_token: 'tok' });
          if (url.endsWith('/data-sets/12'))
            return json({
              id: 12,
              nameDe: 'Fahrplandaten Verkehrsverbund Tirol (GTFS)',
              activeVersions: [{ year: 2027, dataSetVersion: { id: 5 } }],
            });
          return json([
            {
              id: 12,
              nameDe: 'Fahrplandaten Verkehrsverbund Tirol (GTFS)',
              nameEn: 'Timetable Data PTA Tyrol (GTFS)',
            },
          ]);
        });
      const dataSet = await new MvoClient('user', 'secret').dataSet(
        'Fahrplandaten Verkehrsverbund Tirol (GTFS)',
      );
      expect(versionsTag(newestVersions(dataSet))).toBe('2027:5');
      // One sign-in for both requests.
      expect(fetch).toHaveBeenCalledTimes(3);
    });

    it('never signs in again after a failed sign-in, so MVO does not lock the account', async () => {
      const fetch = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(json({ error: 'invalid_grant' }, 401));
      const client = new MvoClient('user', 'secret');
      await expect(client.dataSet('x')).rejects.toThrow('sign-in failed');
      await expect(client.file({ id: 1 }, 2027)).rejects.toThrow(
        'sign-in failed',
      );
      expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('tries again when MVO does not answer, the sign-in too', async () => {
      jest.spyOn(process.stdout, 'write').mockReturnValue(true);
      const timeout = new DOMException('aborted due to timeout');
      const fetch = jest
        .spyOn(global, 'fetch')
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(json({ access_token: 'tok' }))
        .mockRejectedValueOnce(timeout)
        .mockResolvedValueOnce(
          json([{ id: 1, name: 'x', activeVersions: [] }]),
        );
      const client = new MvoClient('user', 'secret', [0, 0]);
      await expect(client.dataSet('x')).resolves.toMatchObject({ id: 1 });
      expect(fetch).toHaveBeenCalledTimes(4);
    });

    it('names MVO when it never answers', async () => {
      jest.spyOn(process.stdout, 'write').mockReturnValue(true);
      jest
        .spyOn(global, 'fetch')
        .mockRejectedValue(new DOMException('aborted due to timeout'));
      await expect(
        new MvoClient('user', 'secret', [0, 0]).dataSet('x'),
      ).rejects.toThrow(/MVO \/data-sets.* failed: .*aborted due to timeout/);
    });

    it('lists the fields when the data sets have no names it knows', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (input) =>
          urlOf(input).includes('openid-connect')
            ? json({ access_token: 'tok' })
            : json([{ id: 1, title: 'x' }]),
        );
      await expect(
        new MvoClient('user', 'secret').dataSet('Gone (GTFS)'),
      ).rejects.toThrow('fields: id, title');
    });

    it('names the data sets there are when one is missing, and never the password when sign-in fails', async () => {
      jest
        .spyOn(global, 'fetch')
        .mockImplementation(async (input) =>
          urlOf(input).includes('openid-connect')
            ? json({ access_token: 'tok' })
            : json([{ id: '1', name: 'Fahrplandaten Linz AG (GTFS)' }]),
        );
      await expect(
        new MvoClient('user', 'secret').dataSet('Gone (GTFS)'),
      ).rejects.toThrow('Fahrplandaten Linz AG (GTFS)');

      jest.restoreAllMocks();
      jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(json({ error: 'invalid_grant' }, 401));
      const failure = new MvoClient('user', 'secret').dataSet('x');
      await expect(failure).rejects.toThrow('MVO sign-in failed (401)');
      await expect(failure).rejects.not.toThrow('secret');
    });
  });
});
