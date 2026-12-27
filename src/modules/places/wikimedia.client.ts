import { Injectable, Logger } from '@nestjs/common';
import type { CommonsFileInfo, ExtMetadata } from './commons-metadata';

const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';
const COMMONS_API = 'https://commons.wikimedia.org/w/api.php';
/** Wikimedia's User-Agent policy asks for a contact (Shahin's OK, 2026-10-11). */
const USER_AGENT = 'PindoverPlaceImages/1.0 (hello@pindover.com)';
/** Both APIs take at most 50 ids or titles per request. */
export const WIKIMEDIA_BATCH = 50;
/** A standard Commons thumbnail width; other widths are refused since 2026. */
const THUMB_WIDTH = 1280;
const TIMEOUT_MS = 15_000;
/** Times a request is tried when Wikimedia answers 429. */
const MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_AFTER_S = 5;
const MAX_RETRY_AFTER_S = 120;
/** At most about one request a second (Wikimedia robot policy). */
const REQUEST_GAP_MS = 1_000;
/** Wikimedia's file hosts: originals on upload, thumbnails on thumb (since 2026-10). */
const UPLOAD_HOSTS = new Set(['upload.wikimedia.org', 'thumb.wikimedia.org']);
const DOWNLOAD_TIMEOUT_MS = 30_000;
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024;

export interface CommonsImage extends CommonsFileInfo {
  /** The resized copy to download (≤ 1280 px wide), from the API. */
  thumbUrl: string;
  sha1: string;
}

/**
 * Reads Wikidata main images (P18) and Commons file details, and downloads
 * Commons thumbnails. Requests go one at a time, about one a second; when
 * Wikimedia answers 429 the client waits for Retry-After and tries again.
 * Use it from one job at a time.
 */
@Injectable()
export class WikimediaClient {
  private readonly logger = new Logger(WikimediaClient.name);
  private nextRequestAt = 0;

  /**
   * Each item's main image (P18) as a "File:…" title. Deprecated statements
   * are skipped and a preferred one wins. Items without one are left out.
   */
  async wikidataMainImages(qids: string[]): Promise<Map<string, string>> {
    return this.wikidataFiles(qids, 'P18');
  }

  /** Each item's logo image (P154) as a "File:…" title, picked as main images are. */
  async wikidataLogos(qids: string[]): Promise<Map<string, string>> {
    return this.wikidataFiles(qids, 'P154');
  }

  /**
   * Where each item is on Earth (its coordinates, P625). Items that have none, because they aren't places, are left
   * out; a merged item answers for the id asked.
   */
  async wikidataLocations(
    qids: string[],
  ): Promise<Map<string, { lat: number; lng: number }>> {
    assertBatch(qids);
    const result = new Map<string, { lat: number; lng: number }>();
    if (qids.length === 0) return result;
    const body = await this.get(WIKIDATA_API, {
      action: 'query',
      prop: 'coordinates',
      colimit: 'max',
      redirects: '1',
      titles: qids.join('|'),
    });
    const query = (body.query ?? {}) as CoordinatesQuery;
    const merged = new Map(query.redirects?.map((r) => [r.from, r.to]));
    const pages = new Map(query.pages?.map((page) => [page.title, page]));
    for (const qid of qids) {
      const at = pages.get(merged.get(qid) ?? qid)?.coordinates?.[0];
      if (at && (at.globe ?? 'earth') === 'earth') {
        result.set(qid, { lat: at.lat, lng: at.lon });
      }
    }
    return result;
  }

  /** Which of these items people live in (they have a population, P1082): towns, districts, countries. */
  async wikidataPopulated(qids: string[]): Promise<Set<string>> {
    const result = new Set<string>();
    for (const [id, entity] of await this.wikidataEntities(qids)) {
      if (entity.claims?.P1082?.some(({ rank }) => rank !== 'deprecated')) {
        result.add(entity.redirects?.from ?? id);
      }
    }
    return result;
  }

  private async wikidataEntities(
    qids: string[],
  ): Promise<[string, WikidataEntity][]> {
    assertBatch(qids);
    if (qids.length === 0) return [];
    const body = await this.get(WIKIDATA_API, {
      action: 'wbgetentities',
      ids: qids.join('|'),
      props: 'claims',
    });
    return Object.entries(
      (body.entities ?? {}) as Record<string, WikidataEntity>,
    );
  }

  private async wikidataFiles(
    qids: string[],
    property: 'P18' | 'P154',
  ): Promise<Map<string, string>> {
    const result = new Map<string, string>();
    for (const [id, entity] of await this.wikidataEntities(qids)) {
      const file = mainImage(entity.claims?.[property] ?? []);
      if (file) result.set(id, `File:${file}`);
    }
    return result;
  }

  /**
   * Details of Commons files by title. A title Commons doesn't have maps to
   * null (deleted or never existed); titles come back as given, even when
   * Commons normalizes them. "|" parts titles, so one holding it would make
   * Commons refuse the whole batch: it can't exist and maps to null too.
   */
  async commonsImages(
    titles: string[],
  ): Promise<Map<string, CommonsImage | null>> {
    assertBatch(titles);
    const result = new Map<string, CommonsImage | null>(
      titles.map((title) => [title, null]),
    );
    const asked = titles.filter((title) => !title.includes('|'));
    if (asked.length === 0) return result;
    const body = await this.get(COMMONS_API, {
      action: 'query',
      prop: 'imageinfo',
      iiprop: 'url|size|mime|sha1|extmetadata',
      iiurlwidth: String(THUMB_WIDTH),
      titles: asked.join('|'),
    });
    const query = (body.query ?? {}) as CommonsQuery;
    const asGiven = new Map<string, string>();
    for (const n of query.normalized ?? []) asGiven.set(n.to, n.from);
    for (const page of query.pages ?? []) {
      const title = asGiven.get(page.title) ?? page.title;
      if (!result.has(title)) continue;
      const info = page.imageinfo?.[0];
      result.set(
        title,
        page.missing || !info ? null : toImage(page.title, info),
      );
    }
    return result;
  }

  /**
   * A Commons thumbnail the imageinfo API returned. Only Wikimedia's file
   * hosts are fetched, and files over 25 MB are refused.
   */
  async download(thumbUrl: string): Promise<Buffer> {
    const url = new URL(thumbUrl);
    if (url.protocol !== 'https:' || !UPLOAD_HOSTS.has(url.hostname)) {
      throw new WikimediaError('not a Commons upload URL');
    }
    const response = await this.send(url, 'image/*', DOWNLOAD_TIMEOUT_MS);
    if (!response.ok) throw new WikimediaError(`HTTP ${response.status}`);
    const length = Number(response.headers.get('content-length') ?? 0);
    if (length > MAX_DOWNLOAD_BYTES) throw new WikimediaError('too large');
    const body = Buffer.from(await response.arrayBuffer());
    if (body.length > MAX_DOWNLOAD_BYTES) throw new WikimediaError('too large');
    return body;
  }

  private async get(
    endpoint: string,
    params: Record<string, string>,
  ): Promise<Record<string, unknown>> {
    // No maxlag parameter: it is meant for edits, and we only read. Wikidata's
    // lag (which counts its query service) stayed above 5 s for over an hour
    // on 2026-11-20, so every logo sync gave up (Shahin's worker log). The
    // one-request-a-second gap and 429 handling keep us polite.
    const url = new URL(endpoint);
    for (const [key, value] of Object.entries({
      ...params,
      format: 'json',
      formatversion: '2',
    })) {
      url.searchParams.set(key, value);
    }
    const response = await this.send(url, 'application/json', TIMEOUT_MS);
    if (!response.ok) throw new WikimediaError(`HTTP ${response.status}`);
    const body = (await response.json()) as Record<string, unknown>;
    if (!body.error) return body;
    const code = (body.error as { code?: string }).code;
    throw new WikimediaError(`API error ${code ?? 'unknown'}`);
  }

  /**
   * One request at a time, at least REQUEST_GAP_MS apart (the robot policy),
   * tried again after Retry-After when Wikimedia answers 429.
   */
  private async send(
    url: URL,
    accept: string,
    timeoutMs: number,
  ): Promise<Response> {
    for (let attempt = 1; ; attempt++) {
      const wait = this.nextRequestAt - Date.now();
      if (wait > 0) await sleep(wait);
      this.nextRequestAt = Date.now() + REQUEST_GAP_MS;
      const response = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT, Accept: accept },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.status !== 429) return response;
      if (attempt >= MAX_ATTEMPTS) throw new WikimediaError('HTTP 429');
      await this.slowDown('HTTP 429', response);
    }
  }

  private async slowDown(reason: string, response: Response): Promise<void> {
    const waitS = retryAfterSeconds(response.headers.get('retry-after'));
    this.logger.warn(
      `Wikimedia asked to slow down (${reason}); waiting ${waitS} s`,
    );
    await sleep(waitS * 1000);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class WikimediaError extends Error {
  override name = 'WikimediaError';
}

interface WikidataStatement {
  rank?: 'preferred' | 'normal' | 'deprecated';
  mainsnak?: { snaktype?: string; datavalue?: { value?: unknown } };
}

interface WikidataEntity {
  claims?: Record<string, WikidataStatement[]>;
  /** A merged item, asked by its old id. */
  redirects?: { from: string; to: string };
}

interface CommonsQuery {
  normalized?: { from: string; to: string }[];
  pages?: {
    title: string;
    missing?: boolean;
    imageinfo?: CommonsImageInfo[];
  }[];
}

interface CoordinatesQuery {
  redirects?: { from: string; to: string }[];
  pages?: {
    title: string;
    coordinates?: { lat: number; lon: number; globe?: string }[];
  }[];
}

interface CommonsImageInfo {
  thumburl?: string;
  url?: string;
  width?: number;
  height?: number;
  mime?: string;
  sha1?: string;
  extmetadata?: ExtMetadata;
}

function mainImage(statements: WikidataStatement[]): string | null {
  const usable = statements.filter(
    (s) =>
      s.rank !== 'deprecated' &&
      s.mainsnak?.snaktype === 'value' &&
      typeof s.mainsnak.datavalue?.value === 'string',
  );
  const best = usable.find((s) => s.rank === 'preferred') ?? usable[0];
  return best ? (best.mainsnak!.datavalue!.value as string) : null;
}

function toImage(title: string, info: CommonsImageInfo): CommonsImage | null {
  const thumbUrl = info.thumburl ?? info.url;
  if (!thumbUrl || !info.mime || !info.sha1) return null;
  return {
    title,
    mime: info.mime,
    width: info.width ?? 0,
    height: info.height ?? 0,
    extmetadata: info.extmetadata ?? {},
    thumbUrl,
    sha1: info.sha1,
  };
}

function assertBatch(items: string[]): void {
  if (items.length > WIKIMEDIA_BATCH) {
    throw new RangeError(`At most ${WIKIMEDIA_BATCH} per request`);
  }
}

/** Retry-After in seconds (HTTP allows seconds or a date), within limits. */
export function retryAfterSeconds(header: string | null): number {
  if (!header) return DEFAULT_RETRY_AFTER_S;
  const seconds = /^\d+$/.test(header.trim())
    ? Number(header.trim())
    : (Date.parse(header) - Date.now()) / 1000;
  if (!Number.isFinite(seconds)) return DEFAULT_RETRY_AFTER_S;
  return Math.min(MAX_RETRY_AFTER_S, Math.max(1, Math.ceil(seconds)));
}
