import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { downloadBig } from '../../../common/osm/download-big';
import { assertGoodMap, whyBuild } from '../../../scripts/valhalla-build';
import {
  MapStore,
  readValhallaJobEnv,
  valhallaJobEnvSchema,
} from './valhalla-map';

const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

describe('the street map files', () => {
  let folder: string;
  let server: Server;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'valhalla-'));
    jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(folder, { recursive: true });
  });

  it('go up in parts and come back whole after a broken connection', async () => {
    const parts: Buffer[] = [];
    const ranges: string[] = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const query = new URL(req.url!, 'http://r2').searchParams;
        if (query.has('uploads')) {
          return res.end(
            '<InitiateMultipartUploadResult><UploadId>1</UploadId></InitiateMultipartUploadResult>',
          );
        }
        if (query.has('partNumber')) {
          parts.push(Buffer.concat(chunks));
          return res.setHeader('ETag', `"${parts.length}"`).end();
        }
        if (req.method === 'POST') {
          return res.end('<CompleteMultipartUploadResult/>');
        }
        ranges.push(req.headers.range!);
        const [from, to] = req.headers.range!.match(/\d+/g)!.map(Number);
        const body = Buffer.concat(parts).subarray(from, to + 1);
        res.writeHead(206, { 'Content-Length': body.length });
        if (ranges.length > 1) return res.end(body);
        res.write(body.subarray(0, 3), () =>
          setTimeout(() => res.destroy(), 100),
        );
      });
    });
    const store = new MapStore(
      valhallaJobEnvSchema.parse({
        R2_ENDPOINT: await listen(server),
        R2_ACCESS_KEY_ID: 'x',
        R2_SECRET_ACCESS_KEY: 'x',
        R2_BUCKET: 'b',
      }),
      8,
      [0, 0],
    );
    const file = join(folder, 'map.tar');
    await writeFile(file, '0123456789abcdefghij');
    await store.upload('valhalla/maps/a.tar', file);
    expect(parts.map(String)).toEqual(['01234567', '89abcdef', 'ghij']);

    const back = join(folder, 'back.tar');
    await store.download(
      { map: 'valhalla/maps/a.tar', sizeBytes: 20, builtAt: '', regions: [] },
      back,
    );
    expect(await readFile(back, 'utf8')).toBe('0123456789abcdefghij');
    expect(ranges).toEqual([
      'bytes=0-7',
      'bytes=3-10',
      'bytes=11-18',
      'bytes=19-19',
    ]);
  });

  it('start again when "latest" was replaced during a broken download', async () => {
    const old = 'old-old-old';
    const fresh = 'new-new-new-new';
    const versions: unknown[] = [];
    server = createServer((req, res) => {
      const first = versions.push(req.headers['if-range']) === 1;
      const body = first ? old : fresh;
      res.writeHead(200, {
        ETag: first ? '"v1"' : '"v2"',
        'Content-Length': body.length,
      });
      if (first)
        res.write(body.slice(0, 5), () => setTimeout(() => res.destroy(), 100));
      else res.end(body);
    });
    const file = join(folder, 'latest.osm.pbf');
    await downloadBig(await listen(server), file, [0]);
    expect(await readFile(file, 'utf8')).toBe(fresh);
    expect(versions).toEqual([undefined, '"v1"']);
  });

  it('go on where the connection broke in the same version', async () => {
    const body = '0123456789';
    const ranges: (string | undefined)[] = [];
    server = createServer((req, res) => {
      ranges.push(req.headers.range);
      const from = Number(/\d+/.exec(req.headers.range ?? '0')![0]);
      res.writeHead(from ? 206 : 200, {
        ETag: '"v1"',
        'Content-Length': body.length - from,
      });
      if (from) res.end(body.slice(from));
      else
        res.write(body.slice(0, 4), () => setTimeout(() => res.destroy(), 100));
    });
    const file = join(folder, 'latest.osm.pbf');
    await downloadBig(await listen(server), file, [0]);
    expect(await readFile(file, 'utf8')).toBe(body);
    expect(ranges).toEqual([undefined, 'bytes=4-']);
  });

  it('fail with the reason once every try is used up', async () => {
    server = createServer((_, res) => res.writeHead(404).end());
    await expect(
      downloadBig(await listen(server), join(folder, 'x'), [0]),
    ).rejects.toMatchObject({ cause: { message: 'answered 404' } });
  });
});

describe('whyBuild', () => {
  const env = {
    VALHALLA_REGIONS: ['europe'],
    VALHALLA_MAP_MAX_AGE_DAYS: 30,
  };
  const map = {
    map: 'a',
    sizeBytes: 1,
    builtAt: '2026-12-01T00:00:00Z',
    regions: ['europe'],
  };
  const now = Date.parse('2026-12-30T00:00:00Z');

  it('builds the first map, other regions and an old map, nothing else', () => {
    expect(whyBuild(null, env, now)).toBe('no map yet');
    expect(whyBuild({ ...map, regions: ['europe/austria'] }, env, now)).toBe(
      'regions changed',
    );
    expect(whyBuild(map, env, now + 86_400_000)).toBe('the map is 30 days old');
    expect(whyBuild(map, env, now)).toBeNull();
  });
});

describe('assertGoodMap', () => {
  const paths = ['1', '2', '3', '4', '5'];
  const failing = (...bad: string[]) =>
    jest.fn((path: string) =>
      bad.includes(path) ? Promise.reject(new Error()) : Promise.resolve(),
    );
  beforeEach(() => jest.spyOn(process.stdout, 'write').mockReturnValue(true));
  afterEach(() => jest.restoreAllMocks());

  it('takes a closed town centre, not a map that fails or crashes', async () => {
    await assertGoodMap(paths, failing('1'), () => true);
    await expect(
      assertGoodMap(paths, failing('1', '2'), () => true),
    ).rejects.toThrow('fails too many routes');
    await expect(
      assertGoodMap(paths, failing('5'), () => false),
    ).rejects.toThrow('fails too many routes');
  });
});

describe('the variables of the route server jobs', () => {
  const before = process.env;
  afterEach(() => (process.env = before));

  it('take the default when empty; an empty mirror is off', () => {
    process.env = {
      R2_ACCOUNT_ID: 'x',
      R2_ACCESS_KEY_ID: 'x',
      R2_SECRET_ACCESS_KEY: 'x',
      R2_BUCKET: 'b',
      VALHALLA_THREADS: '',
      OSM_EXTRACT_FALLBACK_URL: '',
    };
    expect(readValhallaJobEnv()).toMatchObject({
      VALHALLA_THREADS: 2,
      OSM_EXTRACT_FALLBACK_URL: '',
      VALHALLA_REGIONS: ['europe', 'africa/canary-islands'],
    });
  });
});
