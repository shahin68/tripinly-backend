import { readUsage, WarmUp, type ServerUsage } from './warm-up';

const settings = {
  enabled: true,
  checkMinutes: 5,
  keepPercent: 80,
  slowMs: 2000,
  startSeconds: 60,
};
const MINUTES = 60_000;

describe('WarmUp', () => {
  let usage: ServerUsage | null;
  let ask: jest.Mock<Promise<void>, [string]>;
  let log: jest.Mock<void, [string]>;
  const warmUp = (overrides: Partial<typeof settings> = {}) =>
    new WarmUp({
      settings: { ...settings, ...overrides },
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
    const off = warmUp({ enabled: false });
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
