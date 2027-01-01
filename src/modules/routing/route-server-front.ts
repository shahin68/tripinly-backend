import {
  createServer,
  request,
  type Server,
  type ServerResponse,
} from 'node:http';

interface FrontOptions {
  port: number;
  /** Where the route server (MOTIS, openrouteservice) listens on this machine. */
  upstreamPort: number;
  /** Until then every request gets a 503. */
  isReady: () => boolean;
  onRequest?: (path: string, res: ServerResponse) => void;
  /** Answers 200 also while not ready, for Railway's healthcheck. */
  alivePath?: string;
  /** Paths it answers itself, as JSON, once it is ready. */
  answers?: Record<string, () => unknown>;
  log: (message: string) => void;
}

/**
 * Node in front of a route server: it listens on IPv4 and IPv6, which
 * Railway's private network needs, and says no while the server is not ready.
 * A route the api gave up on is still calculated to its end, so its data is in
 * memory for the next one.
 */
export function serveInFront(options: FrontOptions): Server {
  const { port, upstreamPort, isReady, onRequest, log } = options;
  const json = (res: ServerResponse, status: number, value: unknown) =>
    res
      .writeHead(status, { 'Content-Type': 'application/json' })
      .end(JSON.stringify(value));
  const server = createServer((req, res) => {
    const path = req.url ?? '/';
    if (path === options.alivePath || !isReady()) {
      json(res, path === options.alivePath ? 200 : 503, { ready: isReady() });
      return;
    }
    const answer = options.answers?.[path];
    if (answer) {
      json(res, 200, answer());
      return;
    }
    onRequest?.(path, res);
    const upstream = request(
      {
        host: '127.0.0.1',
        port: upstreamPort,
        path,
        method: req.method,
        headers: req.headers,
      },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  // No host: IPv6 and IPv4 where the machine has both.
  server.listen(port, () => log(`Listening on ${port}`));
  return server;
}

/** Asks the route server on this machine; throws on anything but a 2xx. */
export async function askLocal(port: number, path: string): Promise<void> {
  const answer = await fetch(`http://127.0.0.1:${port}${path}`);
  await answer.arrayBuffer();
  if (!answer.ok) throw new Error(String(answer.status));
}

/** Waits until the route server on this machine answers. */
export async function untilHealthy(
  port: number,
  path: string,
  isStopped: () => boolean = () => false,
): Promise<void> {
  while (!isStopped()) {
    try {
      const answer = await fetch(`http://127.0.0.1:${port}${path}`, {
        signal: AbortSignal.timeout(2000),
      });
      await answer.arrayBuffer();
      if (answer.ok) return;
    } catch {
      // Not listening yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}
