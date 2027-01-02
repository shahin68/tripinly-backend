import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MapStore, ownOrsJobEnvSchema, readOwnOrsJobEnv } from './own-ors-map';

const listen = async (server: Server) => {
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

describe('MapStore', () => {
  let folder: string;
  let server: Server;
  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), 'ors-'));
    jest.spyOn(process.stdout, 'write').mockReturnValue(true);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
    await rm(folder, { recursive: true });
  });

  it('takes a map in parts and gives it back whole after a broken connection', async () => {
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
      ownOrsJobEnvSchema.parse({
        R2_ENDPOINT: await listen(server),
        R2_ACCESS_KEY_ID: 'x',
        R2_SECRET_ACCESS_KEY: 'x',
        R2_BUCKET: 'b',
      }),
      8,
      [0, 0],
    );
    const file = join(folder, 'map.tar.gz');
    await writeFile(file, '0123456789abcdefghij');
    await store.upload('ors/maps/a.tar.gz', file);
    expect(parts.map(String)).toEqual(['01234567', '89abcdef', 'ghij']);

    const back = join(folder, 'back.tar.gz');
    await store.download('ors/maps/a.tar.gz', 20, back);
    expect(await readFile(back, 'utf8')).toBe('0123456789abcdefghij');
    expect(ranges).toEqual([
      'bytes=0-7',
      'bytes=3-10',
      'bytes=11-18',
      'bytes=19-19',
    ]);
  });
});

describe('the variables of the ors services', () => {
  const before = process.env;
  const storage = {
    R2_ACCOUNT_ID: 'x',
    R2_ACCESS_KEY_ID: 'x',
    R2_SECRET_ACCESS_KEY: 'x',
    R2_BUCKET: 'b',
  };
  afterEach(() => (process.env = before));

  it('take the default when empty', () => {
    process.env = { ...storage, OWN_ORS_STRIP_KM: '', OWN_ORS_COUNTRIES: ' ' };
    expect(readOwnOrsJobEnv()).toMatchObject({
      OWN_ORS_COUNTRIES: ['europe/austria'],
      OWN_ORS_STRIP_KM: 50,
      OWN_ORS_MAP_MAX_AGE_DAYS: 90,
      OWN_ORS_RETRY_DAYS: 3,
      OWN_ORS_BUILD_MAX_MINUTES: 180,
      OWN_ORS_WORK_DIR: '/data',
    });
  });

  it('name what is wrong, never its value', () => {
    process.env = { ...storage, OWN_ORS_COUNTRIES: 'austria' };
    expect(() => readOwnOrsJobEnv()).toThrow(
      /^Invalid environment: OWN_ORS_COUNTRIES\.0$/,
    );
  });
});
