import { HttpError, RETRY_WAITS_MS, withRetry } from './retry';

/**
 * The Mobilitätsverbünde Österreich data platform (data.mobilitaetsverbuende.at): Austria's timetables as GTFS.
 * Downloads need a registered login that accepted each data set's licence by hand; the builder signs in with it
 * the way the platform documents for scripts ("Public API Download for DBP", 2026-12-16).
 */
export const MVO_API = 'https://data.mobilitaetsverbuende.at/api/public/v1';
export const MVO_TOKEN_URL =
  'https://user.mobilitaetsverbuende.at/auth/realms/dbp-public/protocol/openid-connect/token';
const MVO_CLIENT_ID = 'dbp-public-ui';

/** One timetable year of a data set: the platform keeps one file per year and updates the current one. */
export interface MvoVersion {
  year: string | number;
  dataSetVersion?: { id: string | number; created?: string };
}

/**
 * A data set as the platform lists it. Its guide shows `name`, but the live list (2026-12-16) didn't carry it, so
 * every name field it may have counts (`nameDe`, `nameEn`, `name`).
 */
export interface MvoDataSet {
  id: string | number;
  name?: string;
  nameDe?: string;
  nameEn?: string;
  activeVersions?: MvoVersion[];
}

/** Every name a data set goes by. */
export function dataSetNames(dataSet: MvoDataSet): string[] {
  return [dataSet.nameDe, dataSet.name, dataSet.nameEn].filter(
    (name): name is string => typeof name === 'string',
  );
}

/**
 * The two newest timetable years of a data set: around the December timetable change the year just ending still
 * holds last week's days (TransitPlanner's stand-in) while the new one holds the coming year. Their days don't
 * overlap, so MOTIS loads both without counting a trip twice.
 */
export function newestVersions(dataSet: MvoDataSet): MvoVersion[] {
  return [...(dataSet.activeVersions ?? [])]
    .sort((a, b) => Number(b.year) - Number(a.year))
    .slice(0, 2);
}

/** What identifies the files a data set has now: unchanged means nothing to download. */
export function versionsTag(versions: MvoVersion[]): string {
  return versions
    .map(
      (version) =>
        `${version.year}:${version.dataSetVersion?.id ?? version.dataSetVersion?.created ?? ''}`,
    )
    .join(',');
}

export class MvoClient {
  private dataSets?: Promise<MvoDataSet[]>;
  private signIn?: Promise<{ token: string; until: number }>;

  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly waits: readonly number[] = RETRY_WAITS_MS,
  ) {}

  /** The data set with this (German) name; the error lists the names there are, to fix a renamed one. */
  async dataSet(name: string): Promise<MvoDataSet> {
    this.dataSets ??= this.get<MvoDataSet[]>(
      '/data-sets?tagFilterModeInclusive=true',
    );
    const all = await this.dataSets;
    const found = all.find((dataSet) => dataSetNames(dataSet).includes(name));
    if (!found) {
      const gtfs = all.flatMap(dataSetNames).filter((n) => n.includes('GTFS'));
      // No names at all: the list changed shape; its fields tell how to read it.
      throw new Error(
        `MVO data set "${name}" not found; ${
          gtfs.length > 0
            ? `GTFS data sets there: ${gtfs.join('; ')}`
            : `${all.length} data sets, fields: ${Object.keys(all[0] ?? {}).join(', ')}`
        }`,
      );
    }
    // The list may leave the years out: the data set's own page has them.
    return found.activeVersions
      ? found
      : this.get<MvoDataSet>(`/data-sets/${found.id}`);
  }

  /** A year's file of a data set, as the platform answers it (a zip). */
  async file(dataSet: MvoDataSet, year: string | number): Promise<Response> {
    return fetch(`${MVO_API}/data-sets/${dataSet.id}/${year}/file`, {
      headers: {
        Accept: 'application/zip',
        Authorization: `Bearer ${await this.token()}`,
      },
      signal: AbortSignal.timeout(10 * 60_000),
    });
  }

  /** Tried again like the downloads: MVO doesn't answer now and then (both nightly runs, 2026-12-29). */
  private async get<T>(path: string): Promise<T> {
    return withRetry(
      `MVO ${path}`,
      async () => {
        const response = await fetch(`${MVO_API}${path}`, {
          headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${await this.token()}`,
          },
          signal: AbortSignal.timeout(60_000),
        });
        if (!response.ok) throw new HttpError(response.status);
        return (await response.json()) as T;
      },
      this.waits,
    );
  }

  /**
   * One sign-in per run, reused until shortly before it runs out. A refused sign-in is kept too,
   * so a run never tries again: repeated sign-ins lock the account on MVO. One MVO didn't answer may be tried again.
   */
  private async token(): Promise<string> {
    const current = await this.signIn;
    if (current && current.until >= Date.now()) return current.token;
    this.signIn = this.newToken();
    try {
      return (await this.signIn).token;
    } catch (error) {
      const refused = error instanceof HttpError && error.status < 500;
      if (!refused) this.signIn = undefined;
      throw error;
    }
  }

  private async newToken(): Promise<{ token: string; until: number }> {
    const response = await fetch(MVO_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: MVO_CLIENT_ID,
        grant_type: 'password',
        scope: 'openid',
        username: this.username,
        password: this.password,
      }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await response.json().catch(() => ({}))) as {
      access_token?: string;
      expires_in?: number;
    };
    if (!response.ok || !body.access_token) {
      // Never the login itself in a log line.
      throw new HttpError(
        response.status,
        `MVO sign-in failed (${response.status}): check MVO_USERNAME/MVO_PASSWORD and that the licences are accepted`,
      );
    }
    // 30 s spare so a token never runs out on the way.
    const seconds = Math.max((body.expires_in ?? 60) - 30, 0);
    return { token: body.access_token, until: Date.now() + seconds * 1000 };
  }
}
