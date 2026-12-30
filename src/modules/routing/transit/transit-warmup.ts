import { readFileSync } from 'node:fs';
import type { TransitJobEnv } from './transit-package';
import { TRANSIT_REGIONS } from './transit-regions';

/** What the kernel says about the MOTIS process. */
export interface MotisUsage {
  /** Its own memory plus the parts of its files that are in memory. */
  memoryBytes: number;
  /** Times it had to wait for the disk, since it started. */
  diskReads: number;
}

interface WarmUpOptions {
  env: Pick<
    TransitJobEnv,
    | 'TRANSIT_WARM_ENABLED'
    | 'TRANSIT_WARM_CHECK_MINUTES'
    | 'TRANSIT_WARM_KEEP_PERCENT'
    | 'TRANSIT_WARM_SLOW_MS'
    | 'TRANSIT_WARM_START_SECONDS'
  >;
  /** MOTIS paths to ask, see [warmUpPaths]. */
  paths: () => string[];
  /** Asks MOTIS one of them. */
  ask: (path: string) => Promise<void>;
  usage: () => MotisUsage | null;
  log: (message: string) => void;
}

/**
 * Keeps the timetables and streets in memory, so nobody waits for the disk
 * (Shahin, 2026-12-30): it asks MOTIS for routes between towns all over the
 * covered area. Once at the start, then only when it helps: when much of
 * what was in memory is gone, or when someone's route was slow because MOTIS
 * read from the disk. In between it only reads two small numbers.
 */
export class TransitWarmUp {
  private running = false;
  private finishedAt = 0;
  /** Memory right after the last warm-up. */
  private warmBytes = 0;
  /** Routes of real people being calculated now; the warm-up waits for them. */
  private routes = 0;

  constructor(private readonly options: WarmUpOptions) {}

  /** Returns once warm, or after TRANSIT_WARM_START_SECONDS (the rest goes on in the background). */
  async start(): Promise<void> {
    const { env } = this.options;
    if (!env.TRANSIT_WARM_ENABLED) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.warm('the start'),
      new Promise((resolve) => {
        timer = setTimeout(resolve, env.TRANSIT_WARM_START_SECONDS * 1000);
      }),
    ]);
    clearTimeout(timer);
    setInterval(
      () => void this.check(),
      env.TRANSIT_WARM_CHECK_MINUTES * 60_000,
    ).unref();
  }

  /** Someone's route starts; call the answer when it is done or given up on. */
  route(): () => void {
    const { env } = this.options;
    if (!env.TRANSIT_WARM_ENABLED) return () => undefined;
    const started = Date.now();
    const readsBefore = this.options.usage()?.diskReads ?? 0;
    this.routes++;
    return () => {
      this.routes--;
      const ms = Date.now() - started;
      // Slow without disk reads is a hard route, not a cold server.
      const reads = (this.options.usage()?.diskReads ?? 0) - readsBefore;
      if (ms < env.TRANSIT_WARM_SLOW_MS || reads <= 0) return;
      if (
        Date.now() - this.finishedAt <
        env.TRANSIT_WARM_CHECK_MINUTES * 60_000
      ) {
        return;
      }
      void this.warm(`a route took ${ms} ms with ${reads} disk reads`);
    };
  }

  async check(): Promise<void> {
    const memory = this.options.usage()?.memoryBytes ?? 0;
    if (!memory || !this.warmBytes) return;
    const percent = Math.round((memory / this.warmBytes) * 100);
    if (percent >= this.options.env.TRANSIT_WARM_KEEP_PERCENT) return;
    await this.warm(`only ${percent}% was still in memory`);
  }

  private async warm(reason: string): Promise<void> {
    if (this.running) return;
    this.running = true;
    const { paths, ask, usage, log } = this.options;
    const before = usage();
    const started = Date.now();
    let asked = 0;
    let failed = 0;
    for (const path of paths()) {
      while (this.routes > 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      asked++;
      await ask(path).catch(() => failed++);
    }
    const after = usage();
    log(
      `Warm-up because of ${reason}: ${asked} routes in ${((Date.now() - started) / 1000).toFixed(1)} s` +
        (failed ? `, ${failed} failed` : '') +
        (before && after
          ? `, ${after.diskReads - before.diskReads} disk reads, memory ${megabytes(before)} to ${megabytes(after)} MB`
          : ''),
    );
    this.warmBytes = after?.memoryBytes ?? 0;
    this.finishedAt = Date.now();
    this.running = false;
  }
}

/** One route from each town of these regions to the next, tomorrow morning, asked like the api asks. */
export function warmUpPaths(
  regions: readonly string[],
  now = new Date(),
): string[] {
  const time = new Date(now.getTime() + 86_400_000);
  time.setUTCHours(8, 0, 0, 0);
  return regions
    .map((id) => TRANSIT_REGIONS[id]?.warmUpTowns ?? [])
    .flatMap((towns) =>
      towns.map((from, i) => {
        const query = new URLSearchParams({
          fromPlace: from.join(','),
          toPlace: towns[(i + 1) % towns.length]!.join(','),
          time: time.toISOString(),
          maxPreTransitTime: '1800',
          maxPostTransitTime: '1800',
          maxDirectTime: '3600',
        });
        return `/api/v5/plan?${query}`;
      }),
    );
}

/** Null where the system has no /proc (not Linux). */
export function readUsage(pid: number | undefined): MotisUsage | null {
  try {
    const status = readFileSync(`/proc/${pid}/status`, 'utf8');
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return {
      memoryBytes: Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? 0) * 1024,
      // After the name in brackets: state is field 3, major faults field 12.
      diskReads: Number(
        stat.slice(stat.lastIndexOf(')') + 2).split(' ')[9] ?? 0,
      ),
    };
  } catch {
    return null;
  }
}

const megabytes = (usage: MotisUsage) => Math.round(usage.memoryBytes / 1e6);
