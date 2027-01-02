import { Logger } from '@nestjs/common';
import { FallbackRoutingProvider } from './fallback.provider';
import { OwnOrsUnavailableError } from './own-ors/own-ors.provider';

describe('FallbackRoutingProvider', () => {
  const route = { line: [] };
  const own = { route: jest.fn() };
  const free = { route: jest.fn().mockResolvedValue(route) };
  const counts: Record<string, number> = {};
  const redis = {
    hincrby: jest.fn((_key: string, field: string) => {
      counts[field] = (counts[field] ?? 0) + 1;
      return Promise.resolve(counts[field]);
    }),
    expire: jest.fn(),
    hgetall: jest.fn(() => Promise.resolve(counts)),
  };
  const provider = new FallbackRoutingProvider(
    own as never,
    free as never,
    { get: () => true } as never,
    redis as never,
  );
  const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();

  afterAll(() => log.mockRestore());

  it('logs who answered each route, with its share of the day', async () => {
    own.route.mockResolvedValueOnce(route);
    await expect(provider.route([], 'walking')).resolves.toBe(route);
    expect(free.route).not.toHaveBeenCalled();
    expect(log).toHaveBeenLastCalledWith(
      expect.stringMatching(
        /^Our own openrouteservice takes a walking route in \d+ ms \(1 of 1 today\)$/,
      ),
    );

    own.route.mockRejectedValueOnce(new OwnOrsUnavailableError('was asleep'));
    await expect(provider.route([], 'driving')).resolves.toBe(route);
    expect(log).toHaveBeenLastCalledWith(
      'The free openrouteservice takes a driving route, ours: was asleep (1 of 2 today)',
    );

    own.route.mockResolvedValueOnce(route);
    await provider.route([], 'cycling');
    expect(log).toHaveBeenLastCalledWith(
      expect.stringContaining('(2 of 3 today)'),
    );
  });
});
