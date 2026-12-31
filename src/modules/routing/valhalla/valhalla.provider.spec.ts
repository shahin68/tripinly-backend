import type { ConfigService } from '@nestjs/config';
import type { Env } from '../../../common/config/env';
import { RoutingUnavailableError } from '../routing.provider';
import { VALHALLA_TOWNS, townPaths } from './valhalla-towns';
import { ValhallaProvider } from './valhalla.provider';

describe('ValhallaProvider', () => {
  const values: Partial<Env> = {
    VALHALLA_BASE_URL: 'http://valhalla:8080/',
    VALHALLA_READY_MS: 500,
    VALHALLA_TIMEOUT_MS: 4000,
  };
  const points = [
    { lat: 48.2, lng: 16.36 },
    { lat: 48.2, lng: 16.37 },
    { lat: 48.21, lng: 16.37 },
  ];
  let provider: ValhallaProvider;
  let fetchMock: jest.SpyInstance;
  const answer = (status: number, body: unknown = {}) =>
    new Response(JSON.stringify(body), { status });
  const bodyOf = (call: number) =>
    JSON.parse(
      (fetchMock.mock.calls[call] as [string, { body: string }])[1].body,
    ) as { [key: string]: unknown };
  /** Precision 6: 48.2,16.36 > 48.2,16.37 and 48.2,16.37 > 48.21,16.37. */
  const route = {
    trip: {
      legs: [
        { summary: { length: 0.8, time: 600 }, shape: '_s{|zA_cpe^?_pR' },
        { summary: { length: 1.2, time: 900 }, shape: '_s{|zA_tcf^_pR?' },
      ],
    },
  };

  beforeEach(() => {
    provider = new ValhallaProvider({
      get: (key: keyof Env) => values[key],
    } as unknown as ConfigService<Env, true>);
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => fetchMock.mockRestore());

  it('joins the legs into one line, in metres and seconds', async () => {
    fetchMock.mockResolvedValueOnce(answer(200, route));
    await expect(provider.route(points, 'walking')).resolves.toEqual({
      line: points,
      distanceMeters: 2000,
      durationSeconds: 1500,
      legs: [
        { distanceMeters: 800, durationSeconds: 600 },
        { distanceMeters: 1200, durationSeconds: 900 },
      ],
      attribution: '© OpenStreetMap contributors',
    });
    expect(fetchMock.mock.calls[0]).toEqual([
      'http://valhalla:8080/route',
      expect.anything(),
    ]);
    expect(bodyOf(0)).toMatchObject({
      costing: 'pedestrian',
      costing_options: { pedestrian: { use_ferry: 0.1 } },
      locations: [
        { lat: 48.2, lon: 16.36 },
        { lat: 48.2, lon: 16.37 },
        { lat: 48.21, lon: 16.37 },
      ],
    });
  });

  it('tries roads near the pins when there is no way, then gives up', async () => {
    fetchMock
      .mockResolvedValueOnce(answer(400, { error_code: 442 }))
      .mockResolvedValueOnce(answer(200, route));
    await expect(provider.route(points, 'driving')).resolves.toBeDefined();
    expect(bodyOf(1)).toMatchObject({
      costing: 'auto',
      locations: [{ radius: 100 }, { radius: 100 }, { radius: 100 }],
    });

    fetchMock.mockImplementation(() => Promise.resolve(answer(400)));
    await expect(provider.route(points, 'driving')).rejects.toThrow(
      RoutingUnavailableError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it.each([
    ['a timeout', () => Promise.reject(new DOMException('', 'TimeoutError'))],
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['a 503', () => Promise.resolve(answer(503))],
    ['half an answer', () => Promise.resolve(answer(200, { trip: {} }))],
    ['no JSON', () => Promise.resolve(new Response('<html>'))],
  ])('gives up at once after %s', async (_, first) => {
    fetchMock.mockImplementation(first);
    await expect(provider.route(points, 'cycling')).rejects.toThrow(
      RoutingUnavailableError,
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('asks again for travel times only when some are missing', async () => {
    const times = (value: number | null) =>
      answer(200, {
        sources_to_targets: {
          durations: [
            [0, value, 5],
            [6, 0, 7],
            [8, 9, 0],
          ],
        },
      });
    fetchMock.mockResolvedValueOnce(times(4));
    await provider.matrix(points, 'walking');
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock
      .mockResolvedValueOnce(times(null))
      .mockResolvedValueOnce(times(3));
    const second = await provider.matrix(points, 'driving');
    expect(second[0][1]).toBe(3);

    // Still no way: the known ones are kept, the caller estimates the rest.
    fetchMock
      .mockResolvedValueOnce(times(null))
      .mockResolvedValueOnce(answer(400));
    const third = await provider.matrix(points, 'driving');
    expect(third[0]).toEqual([0, null, 5]);
  });

  it('knows whether it is awake, and asks again after a failure', async () => {
    fetchMock.mockRejectedValueOnce(new DOMException('', 'TimeoutError'));
    await expect(provider.isReady()).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(answer(503));
    await expect(provider.isReady()).resolves.toBe(false);
    fetchMock.mockResolvedValueOnce(answer(200));
    await expect(provider.isReady()).resolves.toBe(true);
    await expect(provider.isReady()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    fetchMock.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(provider.route(points, 'walking')).rejects.toThrow();
    fetchMock.mockResolvedValueOnce(answer(503));
    await expect(provider.isReady()).resolves.toBe(false);
  });
});

describe('townPaths', () => {
  it('asks for a walk, a ride and a drive in the towns of the regions', () => {
    const austria = townPaths(['europe/austria']);
    expect(austria).toHaveLength(VALHALLA_TOWNS['europe/austria'].length * 3);
    const asked = JSON.parse(
      new URL(austria[0], 'http://valhalla').searchParams.get('json')!,
    ) as { costing: string };
    expect(asked.costing).toBe('pedestrian');
    expect(townPaths(['europe', 'africa/canary-islands'])).toHaveLength(
      Object.values(VALHALLA_TOWNS).flat().length * 3,
    );
    expect(townPaths(['europe/aus'])).toEqual([]);
  });
});
