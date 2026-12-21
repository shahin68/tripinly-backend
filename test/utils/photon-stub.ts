import { createServer, type Server } from 'node:http';

export const PHOTON_STUB_PORT = 47831;
export const PHOTON_STUB_URL = `http://127.0.0.1:${PHOTON_STUB_PORT}`;

export interface PhotonStub {
  /** GeoJSON features the next searches and reverse lookups return. */
  features: unknown[];
  /** 'ok' answers, 'error' returns 500, 'hang' never answers (client timeout). */
  mode: 'ok' | 'error' | 'hang';
  /** Milliseconds to wait before answering (0 by default). */
  delayMs: number;
  /** Query strings received, for asserting what we send. */
  requests: URLSearchParams[];
  close: () => Promise<void>;
}

/** A fake Photon on PHOTON_BASE_URL (set by global-setup). */
export async function startPhotonStub(): Promise<PhotonStub> {
  const stub = {
    features: [],
    mode: 'ok',
    delayMs: 0,
    requests: [],
  } as unknown as PhotonStub;
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', PHOTON_STUB_URL);
    stub.requests.push(url.searchParams);
    if (stub.mode === 'hang') return;
    if (stub.mode === 'error' || !['/api', '/reverse'].includes(url.pathname)) {
      res.writeHead(500).end();
      return;
    }
    const answer = () =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          type: 'FeatureCollection',
          features: stub.features,
        }),
      );
    if (stub.delayMs > 0) setTimeout(answer, stub.delayMs);
    else answer();
  });
  await new Promise<void>((resolve) =>
    server.listen(PHOTON_STUB_PORT, '127.0.0.1', resolve),
  );
  stub.close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return stub;
}
