import { createServer, type Server } from 'node:http';

export const OWN_ORS_STUB_PORT = 47836;
export const OWN_ORS_STUB_URL = `http://127.0.0.1:${OWN_ORS_STUB_PORT}`;

export interface OwnOrsStub {
  /** 'ok' answers, 'asleep' never does, 'no_way' finds none, 'hang' is awake but too slow. */
  mode: 'ok' | 'asleep' | 'no_way' | 'hang';
  /** What every leg takes. */
  legSeconds: number;
  /** Paths asked, /countries included. */
  requests: string[];
  close: () => Promise<void>;
}

/** A fake "ors" service: a map around Vienna (15.4–17.4 east, 47.2–49.2 north) and one east of it from 16.9. */
export async function startOwnOrsStub(): Promise<OwnOrsStub> {
  const stub = {
    mode: 'ok',
    legSeconds: 1234,
    requests: [],
  } as unknown as OwnOrsStub;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      stub.requests.push(req.url!);
      if (stub.mode === 'asleep') return;
      const json = (status: number, value: unknown) =>
        res
          .writeHead(status, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(value));
      if (req.url === '/countries') {
        const square = (west: number, east: number) => [
          [
            [west, 47.2],
            [east, 47.2],
            [east, 49.2],
            [west, 49.2],
            [west, 47.2],
          ],
        ];
        return json(200, [
          { name: 'europe-austria', border: square(15.4, 17.4) },
          { name: 'europe-slovakia', border: square(16.9, 19) },
        ]);
      }
      if (stub.mode === 'hang') return;
      if (stub.mode === 'no_way') return json(404, { error: { code: 2009 } });
      const body = JSON.parse(raw) as {
        coordinates?: number[][];
        locations?: number[][];
      };
      if (body.locations) {
        return json(200, {
          durations: body.locations.map((_, i) =>
            body.locations!.map((__, j) => Math.abs(i - j) * 60),
          ),
        });
      }
      const segments = body.coordinates!.slice(1).map(() => ({
        distance: 1500,
        duration: stub.legSeconds,
      }));
      json(200, {
        features: [
          {
            geometry: { type: 'LineString', coordinates: body.coordinates },
            properties: {
              summary: {
                distance: 1500 * segments.length,
                duration: stub.legSeconds * segments.length,
              },
              segments,
            },
          },
        ],
      });
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(OWN_ORS_STUB_PORT, '127.0.0.1', resolve),
  );
  stub.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return stub;
}
