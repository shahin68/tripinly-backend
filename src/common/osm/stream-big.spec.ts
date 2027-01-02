import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { streamBig } from './stream-big';

describe('streamBig', () => {
  let server: Server;
  const read = async (answer: RequestListener, waits = [0]) => {
    server = createServer(answer);
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const { port } = server.address() as AddressInfo;
    const chunks: Uint8Array[] = [];
    const url = `http://127.0.0.1:${port}/latest`;
    for await (const chunk of streamBig(url, { waits })) chunks.push(chunk);
    return Buffer.concat(chunks).toString();
  };
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((done) => server.close(done));
  });

  /** Breaks off after 4 bytes the first time; then [etag]'s rest or the whole new file. */
  const breaking = (etag: string, ranges: unknown[]): RequestListener => {
    const body = '0123456789';
    return (req, res) => {
      ranges.push(req.headers.range);
      const isSame = req.headers['if-range'] === etag;
      const from = isSame ? 4 : 0;
      res.writeHead(from ? 206 : 200, {
        ETag: ranges.length === 1 ? '"v1"' : etag,
        'Content-Length': body.length - from,
      });
      if (ranges.length > 1) res.end(body.slice(from));
      else
        res.write(body.slice(0, 4), () => setTimeout(() => res.destroy(), 100));
    };
  };

  it('goes on where the connection broke in the same version', async () => {
    const ranges: unknown[] = [];
    expect(await read(breaking('"v1"', ranges))).toBe('0123456789');
    expect(ranges).toEqual([undefined, 'bytes=4-']);
  });

  it('never mixes two versions of a file', async () => {
    await expect(read(breaking('"v2"', []), [0, 0, 0])).rejects.toMatchObject({
      cause: { message: expect.stringContaining('changed') as string },
    });
  });

  it('fails with the reason once every try is used up', async () => {
    let asked = 0;
    await expect(
      read((_, res) => {
        asked++;
        res.writeHead(404).end();
      }),
    ).rejects.toMatchObject({ cause: { message: 'answered 404' } });
    expect(asked).toBe(2);
  });
});
