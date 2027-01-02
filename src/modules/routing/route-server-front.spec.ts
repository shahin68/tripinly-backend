import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serveInFront } from './route-server-front';

const portOf = async (server: Server) => {
  if (!server.listening) {
    await new Promise((done) => server.once('listening', done));
  }
  return (server.address() as AddressInfo).port;
};

describe('serveInFront', () => {
  it('says no until the route server is ready, then passes requests on', async () => {
    const upstream = createServer((req, res) => {
      res.writeHead(418).end(`${req.method} ${req.url}`);
    }).listen(0, '127.0.0.1');
    let ready = false;
    const asked: string[] = [];
    const front = serveInFront({
      port: 0,
      upstreamPort: await portOf(upstream),
      isReady: () => ready,
      alivePath: '/health',
      answers: { '/countries': () => ['austria'] },
      onRequest: (path) => asked.push(path),
      log: () => undefined,
    });
    const get = (path: string) => fetch(`http://127.0.0.1:${port}${path}`);
    const port = await portOf(front);

    expect((await get('/route?json=1')).status).toBe(503);
    expect((await get('/countries')).status).toBe(503);
    expect((await get('/health')).status).toBe(200);
    expect(asked).toEqual([]);

    ready = true;
    const answer = await get('/route?json=1');
    expect(answer.status).toBe(418);
    expect(await answer.text()).toBe('GET /route?json=1');
    expect(await (await get('/countries')).json()).toEqual(['austria']);
    expect(asked).toEqual(['/route?json=1']);

    upstream.closeAllConnections();
    upstream.close();
    expect((await get('/route')).status).toBe(502);
    front.closeAllConnections();
    front.close();
  });
});
