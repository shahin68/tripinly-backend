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
  year: string;
  dataSetVersion: { id: string; created: string };
}

export interface MvoDataSet {
  id: string;
  name: string;
  activeVersions?: MvoVersion[];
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
    .map((version) => `${version.year}:${version.dataSetVersion.id}`)
    .join(',');
}

export class MvoClient {
  private dataSets?: Promise<MvoDataSet[]>;

  constructor(
    private readonly username: string,
    private readonly password: string,
  ) {}

  /** The data set with this (German) name; the error lists the names there are, to fix a renamed one. */
  async dataSet(name: string): Promise<MvoDataSet> {
    this.dataSets ??= this.get<MvoDataSet[]>(
      '/data-sets?tagFilterModeInclusive=true',
    );
    const all = await this.dataSets;
    const found = all.find((dataSet) => dataSet.name === name);
    if (!found) {
      throw new Error(
        `MVO data set "${name}" not found; GTFS data sets there: ${all
          .map((dataSet) => dataSet.name)
          .filter((n) => n.includes('GTFS'))
          .join('; ')}`,
      );
    }
    return found;
  }

  /** A year's file of a data set, as the platform answers it (a zip). */
  async file(dataSet: MvoDataSet, year: string): Promise<Response> {
    return fetch(`${MVO_API}/data-sets/${dataSet.id}/${year}/file`, {
      headers: {
        Accept: 'application/zip',
        Authorization: `Bearer ${await this.token()}`,
      },
      signal: AbortSignal.timeout(10 * 60_000),
    });
  }

  private async get<T>(path: string): Promise<T> {
    const response = await fetch(`${MVO_API}${path}`, {
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${await this.token()}`,
      },
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) {
      throw new Error(`MVO ${path} answered ${response.status}`);
    }
    return (await response.json()) as T;
  }

  /** A fresh token for every call: they are short-lived and a feed download can take minutes. */
  private async token(): Promise<string> {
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
    };
    if (!response.ok || !body.access_token) {
      // Never the login itself in a log line.
      throw new Error(
        `MVO sign-in failed (${response.status}): check MVO_USERNAME/MVO_PASSWORD and that the licences are accepted`,
      );
    }
    return body.access_token;
  }
}
