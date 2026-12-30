import type { ConfigService } from '@nestjs/config';
import type { Redis } from 'ioredis';
import type { Env } from '../../../common/config/env';
import { RoutingUnavailableError } from '../routing.provider';
import { TransitProvider, TransitTimeRejectedError } from './transit.provider';

describe('TransitProvider', () => {
  const values: Partial<Env> = {
    TRANSIT_BASE_URL: 'http://transit:8080',
    TRANSIT_TIMEOUT_MS: 6000,
    TRANSIT_DAILY_QUOTA: 1000,
  };
  const incr = jest.fn(() => Promise.resolve(2));
  const provider = new TransitProvider(
    {
      get: (key: keyof Env) => values[key],
    } as unknown as ConfigService<Env, true>,
    { incr } as unknown as Redis,
  );
  const plan = () =>
    provider.plan({
      from: { lat: 48.2, lng: 16.37 },
      to: { lat: 47.26, lng: 11.39 },
      time: new Date('2026-12-31T08:00:00Z'),
      arriveBy: false,
    });
  const answer = (status: number) =>
    new Response(JSON.stringify({ itineraries: [], direct: [] }), { status });
  let fetchMock: jest.SpyInstance;

  beforeEach(() => {
    incr.mockClear();
    fetchMock = jest.spyOn(globalThis, 'fetch');
  });
  afterEach(() => fetchMock.mockRestore());

  it.each([
    ['a timeout', () => Promise.reject(new DOMException('', 'TimeoutError'))],
    ['a network error', () => Promise.reject(new TypeError('fetch failed'))],
    ['a 5xx', () => Promise.resolve(answer(502))],
  ])('asks once more after %s, and counts one call', async (_, first) => {
    fetchMock.mockImplementationOnce(first).mockResolvedValueOnce(answer(200));
    await expect(plan()).resolves.toEqual({ itineraries: [], walk: null });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(incr).toHaveBeenCalledTimes(1);
  });

  it('gives up after the second failure', async () => {
    fetchMock.mockRejectedValue(new DOMException('', 'TimeoutError'));
    await expect(plan()).rejects.toThrow(RoutingUnavailableError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('never asks again for a time MOTIS does not plan', async () => {
    fetchMock.mockResolvedValue(answer(400));
    await expect(plan()).rejects.toThrow(TransitTimeRejectedError);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
