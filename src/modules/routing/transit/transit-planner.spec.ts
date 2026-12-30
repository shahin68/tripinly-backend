import type { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../../../common/config/env';
import type { LatLng } from '../geo';
import { RoutingUnavailableError } from '../routing.provider';
import { TransitPlanner } from './transit-planner';
import {
  type TransitItinerary,
  type TransitProvider,
  type TransitStep,
  TransitTimeRejectedError,
} from './transit.provider';

const MINUTE = 60_000;
const AT = new Date('2027-01-05T11:00:00.000Z');
const VIENNA = { lat: 48.2, lng: 16.37 };
const PIN = { lat: 47.38, lng: 11.54 };
/** Stops north of the pin, by distance: about 2, 4 and 40 km. */
const NEAR = { lat: 47.398, lng: 11.54 };
const NEXT = { lat: 47.416, lng: 11.54 };
const FAR = { lat: 47.74, lng: 11.54 };
const same = (a: LatLng, b: LatLng) => a.lat === b.lat && a.lng === b.lng;

/** Walk 5 min, ride 60 min, walk 1 min to the end. */
function ride(from: LatLng, to: LatLng, at: Date): TransitItinerary {
  const time = (minutes: number) =>
    new Date(at.getTime() + minutes * MINUTE).toISOString();
  const step = (
    kind: TransitStep['kind'],
    start: LatLng & { name: string | null },
    end: LatLng & { name: string | null },
    [leaves, arrives]: [number, number],
  ): TransitStep => ({
    kind,
    vehicle: kind === 'ride' ? 'train' : null,
    line: null,
    headsign: null,
    from: { ...start, time: time(leaves) },
    to: { ...end, time: time(arrives) },
    stops: 0,
    distanceMeters: 100,
    durationSeconds: (arrives - leaves) * 60,
    path: [start, end],
  });
  const first = { ...from, name: 'First' };
  const last = { ...to, name: 'Last' };
  return {
    departure: time(0),
    arrival: time(66),
    transfers: 0,
    steps: [
      step('walk', { ...from, name: null }, first, [0, 5]),
      step('ride', first, last, [5, 65]),
      step('walk', last, { ...to, name: null }, [65, 66]),
    ],
  };
}

describe('TransitPlanner, as far as public transport goes', () => {
  let stops: LatLng[];
  let reachable: LatLng[];
  /** Listing more than this answers "too many". */
  let listed: number;
  const plan = jest.fn();
  const reach = jest.fn();
  const around = jest.fn();
  const kept = new Map<string, string>();
  const planner = new TransitPlanner(
    { plan, reach, stops: around } as unknown as TransitProvider,
    { get: () => 600 } as unknown as ConfigService<Env, true>,
    {
      get: (key: string) => Promise.resolve(kept.get(key) ?? null),
      set: (key: string, value: string) =>
        Promise.resolve(kept.set(key, value) && 'OK'),
    } as unknown as Redis,
  );
  const trip = (from: LatLng, to: LatLng, covered = true, arriveBy = false) =>
    planner.trip({
      from,
      to,
      time: AT,
      arriveBy,
      timeZone: 'Europe/Vienna',
      covered,
      now: new Date('2027-01-05T10:00:00Z'),
    });

  beforeEach(() => {
    kept.clear();
    stops = [NEAR, NEXT, FAR];
    reachable = [FAR];
    listed = 100;
    plan
      .mockReset()
      .mockImplementation(
        ({ from, to, time }: { from: LatLng; to: LatLng; time: Date }) => {
          const served = [VIENNA, ...reachable];
          const found = [from, to].every((end) =>
            served.some((stop) => same(stop, end)),
          );
          return Promise.resolve({
            itineraries: found ? [ride(from, to, time)] : [],
            walk: null,
          });
        },
      );
    reach
      .mockReset()
      .mockImplementation(({ one, many }: { one: LatLng; many: LatLng[] }) =>
        Promise.resolve(
          many.map((stop) =>
            [VIENNA, ...reachable].some((served) => same(served, one)) &&
            reachable.some((served) => same(served, stop))
              ? same(stop, NEXT)
                ? 600
                : 3600
              : null,
          ),
        ),
      );
    around.mockReset().mockImplementation((pin: LatLng, radius: number) => {
      const box = radius / 111_195;
      const found = stops.filter((stop) => Math.abs(stop.lat - pin.lat) <= box);
      return Promise.resolve(found.length > listed ? null : found);
    });
  });

  it('rides to the closest stop that is served, then walks straight to the pin', async () => {
    const found = await trip(VIENNA, PIN);
    expect(found).toMatchObject({ partial: true, typicalTimes: false });
    const steps = found!.itinerary.steps;
    expect(steps.map((step) => step.kind)).toEqual(['walk', 'ride', 'walk']);
    expect(steps[2]).toMatchObject({
      from: { name: 'Last', ...FAR, time: steps[1].to.time },
      to: { name: null, ...PIN },
      path: [FAR, PIN],
    });
    // 40 km at 5 km/h, and the arrival counts it.
    expect(steps[2].durationSeconds).toBeGreaterThan(28_000);
    expect(found!.itinerary.arrival).toBe(steps[2].to.time);
  });

  it('takes the quickest of stops about as close', async () => {
    const beside = { lat: NEXT.lat + 0.002, lng: NEXT.lng };
    stops = [NEXT, beside];
    reachable = [NEXT, beside];
    reach.mockResolvedValueOnce([3600, 600]);
    const found = await trip(VIENNA, PIN);
    expect(found!.itinerary.steps[1].to).toMatchObject(beside);
  });

  it('walks straight first where only the start is far off, and leaves in time to be there', async () => {
    const found = await trip(PIN, VIENNA, false);
    const steps = found!.itinerary.steps;
    expect(steps.map((step) => step.kind)).toEqual(['walk', 'ride', 'walk']);
    expect(steps[0]).toMatchObject({
      from: { name: null, ...PIN },
      to: { name: 'First', ...FAR, time: steps[1].from.time },
    });
    expect(Date.parse(found!.itinerary.departure)).toBeGreaterThanOrEqual(
      AT.getTime(),
    );
    // Not covered: the whole way is never asked for.
    expect(
      plan.mock.calls.some(([asked]) =>
        same((asked as { from: LatLng }).from, PIN),
      ),
    ).toBe(false);
  });

  it('gets there by the time asked for, the straight walk included', async () => {
    plan.mockImplementation(
      ({ from, to, time }: { from: LatLng; to: LatLng; time: Date }) =>
        Promise.resolve({
          itineraries: same(to, FAR)
            ? [ride(from, to, new Date(time.getTime() - 66 * MINUTE))]
            : [],
          walk: null,
        }),
    );
    const found = await trip(VIENNA, PIN, true, true);
    expect(Date.parse(found!.itinerary.arrival)).toBeLessThanOrEqual(
      AT.getTime(),
    );
  });

  it('rides the middle where both ends are far from any stop', async () => {
    const start = { lat: 48.2, lng: 17.2 };
    const first = { lat: 48.2, lng: 17.0 };
    stops = [first, FAR];
    reachable = [first, FAR];
    const found = await trip(start, PIN, false);
    const steps = found!.itinerary.steps;
    expect(steps.map((step) => step.kind)).toEqual(['walk', 'ride', 'walk']);
    expect(steps[0].from).toMatchObject(start);
    expect(steps[2].to).toMatchObject(PIN);
  });

  it('narrows the circle when it holds more stops than MOTIS lists', async () => {
    stops = [
      FAR,
      ...[0, 1, 2].map((i) => ({ lat: 47.95 + i / 100, lng: 11.54 })),
    ];
    listed = 1;
    const found = await trip(VIENNA, PIN);
    expect(found!.itinerary.steps[1].to).toMatchObject(FAR);
  });

  it('prefers the whole way on another week', async () => {
    plan.mockImplementation(
      ({ from, to, time }: { from: LatLng; to: LatLng; time: Date }) =>
        Promise.resolve({
          itineraries:
            same(to, FAR) || time.getTime() !== AT.getTime()
              ? [ride(from, to, time)]
              : [],
          walk: null,
        }),
    );
    const found = await trip(VIENNA, PIN);
    expect(found).toMatchObject({ partial: false, typicalTimes: true });
  });

  it('rides a part on another week past the timetable, moved back to the day asked for', async () => {
    const answer = reach.getMockImplementation() as (asked: {
      time: Date;
      many: LatLng[];
    }) => Promise<unknown>;
    reach.mockImplementation((asked: { time: Date; many: LatLng[] }) =>
      asked.time.getTime() === AT.getTime()
        ? Promise.reject(new TransitTimeRejectedError())
        : answer(asked),
    );
    const found = await trip(VIENNA, PIN, false);
    expect(found).toMatchObject({ partial: true, typicalTimes: true });
    const { departure, arrival, steps } = found!.itinerary;
    expect(departure).toBe(AT.toISOString());
    expect(steps[2].from.time).toBe(steps[1].to.time);
    expect(arrival).toBe(steps[2].to.time);
  });

  it('has none when no stop is served, and remembers it', async () => {
    reachable = [];
    await expect(trip(VIENNA, PIN)).resolves.toBeNull();
    const calls = reach.mock.calls.length;
    await expect(trip(VIENNA, PIN)).resolves.toBeNull();
    expect(reach).toHaveBeenCalledTimes(calls);
  });

  it('has none when looking for a stop fails after the whole way was asked, without asking on', async () => {
    reach.mockRejectedValue(new RoutingUnavailableError('failed'));
    await expect(trip(VIENNA, PIN)).resolves.toBeNull();
    expect(reach).toHaveBeenCalledTimes(1);
  });

  it('is an outage when looking for a stop fails and nothing else was asked', async () => {
    reach.mockRejectedValue(new RoutingUnavailableError('failed'));
    await expect(trip(VIENNA, PIN, false)).rejects.toThrow(
      RoutingUnavailableError,
    );
    expect(reach).toHaveBeenCalledTimes(1);
  });
});
