import { createServer, type Server } from 'node:http';

export const VALHALLA_STUB_PORT = 47835;
export const VALHALLA_STUB_URL = `http://127.0.0.1:${VALHALLA_STUB_PORT}`;

export interface ValhallaStub {
  /** 'ok' answers, 'asleep' never does, 'no_way' finds none, 'hang' is awake but too slow. */
  mode: 'ok' | 'asleep' | 'no_way' | 'hang';
  /** Paths asked, /status included. */
  requests: string[];
  close: () => Promise<void>;
}

/** A fake "valhalla" service on VALHALLA_BASE_URL (set by global-setup). */
export async function startValhallaStub(): Promise<ValhallaStub> {
  const stub = { mode: 'ok', requests: [] } as unknown as ValhallaStub;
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
      if (req.url === '/status') return json(200, { version: 'stub' });
      if (stub.mode === 'hang') return;
      if (stub.mode === 'no_way') return json(400, { error_code: 442 });
      const body = JSON.parse(raw) as { locations?: []; sources?: [] };
      if (body.sources) {
        return json(200, {
          sources_to_targets: {
            durations: body.sources.map((_, i) =>
              body.sources!.map((__, j) => Math.abs(i - j) * 60),
            ),
          },
        });
      }
      json(200, {
        trip: {
          legs: body.locations!.slice(1).map(() => ({
            summary: { length: 1.5, time: 1234 },
            // 48.2,16.36 > 48.2,16.37
            shape: '_s{|zA_cpe^?_pR',
          })),
        },
      });
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(VALHALLA_STUB_PORT, '127.0.0.1', resolve),
  );
  stub.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return stub;
}
