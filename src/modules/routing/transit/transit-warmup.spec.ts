import { TRANSIT_REGIONS, regionFor } from './transit-regions';
import {
  readUsage,
  TransitWarmUp,
  warmUpPaths,
  type MotisUsage,
} from './transit-warmup';

const env = {
  TRANSIT_WARM_ENABLED: true,
  TRANSIT_WARM_CHECK_MINUTES: 5,
  TRANSIT_WARM_KEEP_PERCENT: 80,
  TRANSIT_WARM_SLOW_MS: 2000,
  TRANSIT_WARM_START_SECONDS: 60,
};
const MINUTES = 60_000;

describe('TransitWarmUp', () => {
  let usage: MotisUsage | null;
  let ask: jest.Mock<Promise<void>, [string]>;
  let log: jest.Mock<void, [string]>;
  const warmUp = (overrides: Partial<typeof env> = {}) =>
    new TransitWarmUp({
      env: { ...env, ...overrides },
      paths: () => ['/a', '/b'],
      ask,
      usage: () => usage && { ...usage },
      log,
    });
  /** Lets waiting promises run without moving the clock. */
  const settle = () => jest.advanceTimersByTimeAsync(0);

  beforeEach(() => {
    jest.useFakeTimers();
    usage = { memoryBytes: 1_000e6, diskReads: 0 };
    ask = jest.fn((_path: string) => Promise.resolve());
    log = jest.fn();
  });
  afterEach(() => jest.useRealTimers());

  it('does nothing when switched off', async () => {
    const off = warmUp({ TRANSIT_WARM_ENABLED: false });
    await off.start();
    const done = off.route();
    usage = { memoryBytes: 1, diskReads: 900 };
    await jest.advanceTimersByTimeAsync(60 * MINUTES);
    done();
    await settle();
    expect(ask).not.toHaveBeenCalled();
  });

  it('warms up once at the start, then leaves warm data alone', async () => {
    await warmUp().start();
    expect(ask.mock.calls).toEqual([['/a'], ['/b']]);
    usage!.memoryBytes = 800e6;
    await jest.advanceTimersByTimeAsync(60 * MINUTES);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('warms up again when too little is left in memory, and measures from there', async () => {
    await warmUp().start();
    usage!.memoryBytes = 790e6;
    await jest.advanceTimersByTimeAsync(5 * MINUTES);
    expect(ask).toHaveBeenCalledTimes(4);
    expect(log).toHaveBeenLastCalledWith(
      expect.stringContaining('only 79% was still in memory: 2 routes'),
    );
    await jest.advanceTimersByTimeAsync(30 * MINUTES);
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('warms up after a slow route that read from the disk', async () => {
    const server = warmUp();
    await server.start();
    await jest.advanceTimersByTimeAsync(5 * MINUTES);
    const done = server.route();
    usage!.diskReads = 900;
    await jest.advanceTimersByTimeAsync(2000);
    done();
    await settle();
    expect(ask).toHaveBeenCalledTimes(4);
    expect(log).toHaveBeenLastCalledWith(
      expect.stringContaining('a route took 2000 ms with 900 disk reads'),
    );
  });

  it.each([
    ['quick', 1999, 900, 5 * MINUTES],
    ['slow without the disk', 9000, 0, 5 * MINUTES],
    ['right after a warm-up', 9000, 900, 0],
  ])('leaves it after a route that was %s', async (_, ms, reads, since) => {
    const server = warmUp();
    await server.start();
    await jest.advanceTimersByTimeAsync(since);
    const done = server.route();
    usage!.diskReads = reads;
    await jest.advanceTimersByTimeAsync(ms);
    done();
    await settle();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("waits while someone's route is calculated", async () => {
    const server = warmUp();
    const done = server.route();
    const started = server.start();
    await jest.advanceTimersByTimeAsync(1000);
    expect(ask).not.toHaveBeenCalled();
    done();
    await jest.advanceTimersByTimeAsync(100);
    await started;
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('never holds a restart longer than allowed, and goes on after it', async () => {
    let release = () => {};
    ask.mockImplementationOnce(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    let ready = false;
    void warmUp()
      .start()
      .then(() => (ready = true));
    await jest.advanceTimersByTimeAsync(59_999);
    expect(ready).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(ready).toBe(true);
    release();
    await settle();
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('goes on when a route fails, and can warm up again later', async () => {
    ask.mockRejectedValueOnce(new Error('400'));
    await warmUp().start();
    expect(log).toHaveBeenLastCalledWith(
      expect.stringContaining('2 routes in 0.0 s, 1 failed'),
    );
    usage!.memoryBytes = 100e6;
    await jest.advanceTimersByTimeAsync(5 * MINUTES);
    expect(ask).toHaveBeenCalledTimes(4);
  });

  it('works without numbers from the system', async () => {
    usage = null;
    const server = warmUp();
    await server.start();
    server.route()();
    await jest.advanceTimersByTimeAsync(30 * MINUTES);
    expect(ask).toHaveBeenCalledTimes(2);
  });
});

describe('readUsage', () => {
  const linux = process.platform === 'linux' ? it : it.skip;
  linux('reads the memory and disk reads of a running process', () => {
    const usage = readUsage(process.pid)!;
    const rss = process.memoryUsage().rss;
    expect(usage.memoryBytes).toBeGreaterThan(rss * 0.8);
    expect(usage.memoryBytes).toBeLessThan(rss * 1.2);
    expect(usage.diskReads).toBe(process.resourceUsage().majorPageFault);
  });

  it('answers null for a process that is not there', () => {
    expect(readUsage(undefined)).toBeNull();
  });
});

describe('warmUpPaths', () => {
  it('goes from each town to the next and back to the first, tomorrow morning', () => {
    const towns = TRANSIT_REGIONS.austria!.warmUpTowns;
    const queries = warmUpPaths(
      ['austria'],
      new Date('2026-12-30T22:00:00Z'),
    ).map((path) => new URL(path, 'http://motis').searchParams);
    expect(queries).toHaveLength(towns.length);
    expect(queries[0]!.get('time')).toBe('2026-12-31T08:00:00.000Z');
    expect(queries[0]!.get('toPlace')).toBe(towns[1]!.join(','));
    expect(queries.at(-1)!.get('toPlace')).toBe(towns[0]!.join(','));
  });

  it('has towns inside every region, and skips a region without a recipe', () => {
    for (const [id, region] of Object.entries(TRANSIT_REGIONS)) {
      expect(region.warmUpTowns.length).toBeGreaterThan(1);
      for (const [lat, lng] of region.warmUpTowns) {
        expect(regionFor([id], { lat, lng })).toBe(region);
      }
    }
    expect(warmUpPaths(['atlantis'])).toEqual([]);
  });
});
