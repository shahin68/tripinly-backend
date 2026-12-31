import { readFileSync } from 'node:fs';

/** What the kernel says about the route server's process. */
export interface ServerUsage {
  /** Its own memory plus the parts of its files that are in memory. */
  memoryBytes: number;
  /** Times it had to wait for the disk, since it started. */
  diskReads: number;
}

/** The five *_WARM_* variables of a route server (TRANSIT_WARM_…, VALHALLA_WARM_…). */
export interface WarmUpSettings {
  enabled: boolean;
  /** How often it looks whether the data is still in memory, and the shortest time between two warm-ups. */
  checkMinutes: number;
  /** It warms up again when less than this is left of what was in memory after the last warm-up. */
  keepPercent: number;
  /** A route slower than this that read from the disk starts a warm-up too. */
  slowMs: number;
  /** How long a restart may wait for its first warm-up before it takes routes. */
  startSeconds: number;
}

interface WarmUpOptions {
  settings: WarmUpSettings;
  /** Paths of the route server to ask, one after the other. */
  paths: () => string[];
  /** Asks it one of them. */
  ask: (path: string) => Promise<void>;
  usage: () => ServerUsage | null;
  log: (message: string) => void;
}

/**
 * Keeps a route server's data (MOTIS, Valhalla) in memory, so nobody waits for
 * the disk (Shahin, 2026-12-30): it asks for routes in towns all over the
 * covered area. Once at the start, then only when it helps: when much of
 * what was in memory is gone, or when someone's route was slow because the server
 * read from the disk. In between it only reads two small numbers.
 */
export class WarmUp {
  private running = false;
  private finishedAt = 0;
  /** Memory right after the last warm-up. */
  private warmBytes = 0;
  /** Routes of real people being calculated now; the warm-up waits for them. */
  private routes = 0;
  private checks?: NodeJS.Timeout;

  constructor(private readonly options: WarmUpOptions) {}

  /** Returns once warm, or after `startSeconds` (the rest goes on in the background). */
  async start(): Promise<void> {
    const { settings } = this.options;
    if (!settings.enabled) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.warm('the start'),
      new Promise((resolve) => {
        timer = setTimeout(resolve, settings.startSeconds * 1000);
      }),
    ]);
    clearTimeout(timer);
    // Valhalla starts again with every new map.
    clearInterval(this.checks);
    this.checks = setInterval(
      () => void this.check(),
      settings.checkMinutes * 60_000,
    ).unref();
  }

  /** Someone's route starts; call the answer when it is done or given up on. */
  route(): () => void {
    const { settings } = this.options;
    if (!settings.enabled) return () => undefined;
    const started = Date.now();
    const readsBefore = this.options.usage()?.diskReads ?? 0;
    this.routes++;
    return () => {
      this.routes--;
      const ms = Date.now() - started;
      // Slow without disk reads is a hard route, not a cold server.
      const reads = (this.options.usage()?.diskReads ?? 0) - readsBefore;
      if (ms < settings.slowMs || reads <= 0) return;
      if (Date.now() - this.finishedAt < settings.checkMinutes * 60_000) {
        return;
      }
      void this.warm(`a route took ${ms} ms with ${reads} disk reads`);
    };
  }

  async check(): Promise<void> {
    const memory = this.options.usage()?.memoryBytes ?? 0;
    if (!memory || !this.warmBytes) return;
    const percent = Math.round((memory / this.warmBytes) * 100);
    if (percent >= this.options.settings.keepPercent) return;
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

/** Null where the system has no /proc (not Linux). */
export function readUsage(pid: number | undefined): ServerUsage | null {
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

const megabytes = (usage: ServerUsage) => Math.round(usage.memoryBytes / 1e6);
