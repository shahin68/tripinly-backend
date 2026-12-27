import {
  retryAfterSeconds,
  WikimediaClient,
  WikimediaError,
} from './wikimedia.client';

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    ...init,
  });

const p18 = (value: string, rank = 'normal') => ({
  rank,
  mainsnak: { snaktype: 'value', datavalue: { value } },
});

describe('WikimediaClient', () => {
  let fetchMock: jest.SpyInstance;
  let client: WikimediaClient;

  beforeEach(() => {
    fetchMock = jest.spyOn(global, 'fetch');
    client = new WikimediaClient();
  });

  afterEach(() => {
    fetchMock.mockRestore();
    jest.useRealTimers();
  });

  it('reads where items are, leaving out the ones that are no place on Earth', async () => {
    const at = (title: string, lat: number, lon: number, globe = 'earth') => ({
      title,
      coordinates: [{ lat, lon, primary: true, globe }],
    });
    fetchMock.mockResolvedValueOnce(
      json({
        query: {
          redirects: [{ from: 'Q9', to: 'Q243' }],
          pages: [
            at('Q243', 48.858296, 2.294479),
            { title: 'Q11571' },
            at('Q405', 0.6, 23.4, 'moon'),
          ],
        },
      }),
    );
    const eiffel = { lat: 48.858296, lng: 2.294479 };
    expect(
      await client.wikidataLocations(['Q243', 'Q11571', 'Q405', 'Q9']),
    ).toEqual(
      new Map([
        ['Q243', eiffel],
        ['Q9', eiffel],
      ]),
    );
  });

  it('knows which items people live in, by their population', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        entities: {
          Q10313: { claims: { P1082: [{ rank: 'normal' }] } },
          Q243: { claims: {} },
          Q5: { claims: { P1082: [{ rank: 'deprecated' }] } },
          Q1741: {
            redirects: { from: 'Q9', to: 'Q1741' },
            claims: { P1082: [{ rank: 'preferred' }] },
          },
        },
      }),
    );
    expect(
      await client.wikidataPopulated(['Q10313', 'Q243', 'Q5', 'Q9']),
    ).toEqual(new Set(['Q10313', 'Q9']));
  });

  it('reads main images from Wikidata, preferring a preferred statement', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        entities: {
          Q1: {
            claims: { P18: [p18('Old.jpg', 'deprecated'), p18('A b.jpg')] },
          },
          Q2: {
            claims: { P18: [p18('Normal.jpg'), p18('Best.jpg', 'preferred')] },
          },
          Q3: { claims: {} },
          Q4: {
            claims: {
              P18: [{ rank: 'normal', mainsnak: { snaktype: 'novalue' } }],
            },
          },
        },
      }),
    );
    const images = await client.wikidataMainImages(['Q1', 'Q2', 'Q3', 'Q4']);
    expect(images).toEqual(
      new Map([
        ['Q1', 'File:A b.jpg'],
        ['Q2', 'File:Best.jpg'],
      ]),
    );
    const url = new URL(fetchMock.mock.calls[0][0] as URL);
    expect(url.origin + url.pathname).toBe(
      'https://www.wikidata.org/w/api.php',
    );
    expect(url.searchParams.get('ids')).toBe('Q1|Q2|Q3|Q4');
    expect(url.searchParams.has('maxlag')).toBe(false);
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.headers as Record<string, string>)['User-Agent']).toContain(
      'hello@pindover.com',
    );
  });

  it('reads Commons file details under the titles it was given', async () => {
    fetchMock.mockResolvedValueOnce(
      json({
        query: {
          normalized: [{ from: 'File:A_b.jpg', to: 'File:A b.jpg' }],
          pages: [
            {
              title: 'File:A b.jpg',
              imageinfo: [
                {
                  thumburl: 'https://upload.wikimedia.org/thumb/1280px-A_b.jpg',
                  width: 3000,
                  height: 2000,
                  mime: 'image/jpeg',
                  sha1: 'abc',
                  extmetadata: { License: { value: 'cc0' } },
                },
              ],
            },
            { title: 'File:Gone.jpg', missing: true },
          ],
        },
      }),
    );
    const images = await client.commonsImages([
      'File:A_b.jpg',
      'File:Gone.jpg',
    ]);
    expect(images.get('File:Gone.jpg')).toBeNull();
    expect(images.get('File:A_b.jpg')).toEqual({
      title: 'File:A b.jpg',
      mime: 'image/jpeg',
      width: 3000,
      height: 2000,
      extmetadata: { License: { value: 'cc0' } },
      thumbUrl: 'https://upload.wikimedia.org/thumb/1280px-A_b.jpg',
      sha1: 'abc',
    });
    const url = new URL(fetchMock.mock.calls[0][0] as URL);
    expect(url.searchParams.get('iiurlwidth')).toBe('1280');
  });

  it('never sends a title with "|", which would spoil the whole batch', async () => {
    fetchMock.mockResolvedValueOnce(json({ query: { pages: [] } }));
    const piped = 'File:A.jpg|File:B.jpg';
    const images = await client.commonsImages([piped, 'File:C.jpg']);
    expect(images.get(piped)).toBeNull();
    const url = new URL(fetchMock.mock.calls[0][0] as URL);
    expect(url.searchParams.get('titles')).toBe('File:C.jpg');
  });

  it('waits for Retry-After after a 429 and tries again', async () => {
    jest.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        new Response('', { status: 429, headers: { 'Retry-After': '7' } }),
      )
      .mockResolvedValueOnce(json({ entities: {} }));
    const pending = client.wikidataMainImages(['Q1']);
    await jest.advanceTimersByTimeAsync(6_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual(new Map());
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up after three 429 answers', async () => {
    jest.useFakeTimers();
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        new Response('', { status: 429, headers: { 'Retry-After': '1' } }),
      ),
    );
    const pending = client.wikidataMainImages(['Q1']);
    const assertion = expect(pending).rejects.toThrow(
      new WikimediaError('HTTP 429'),
    );
    await jest.advanceTimersByTimeAsync(2_000);
    await assertion;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('fails on other HTTP and API errors without retrying', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('<html>busy</html>', { status: 503 }),
    );
    await expect(client.commonsImages(['File:A.jpg'])).rejects.toThrow(
      'HTTP 503',
    );
    fetchMock.mockResolvedValueOnce(json({ error: { code: 'badvalue' } }));
    await expect(client.commonsImages(['File:A.jpg'])).rejects.toThrow(
      'API error badvalue',
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps requests a second apart', async () => {
    jest.useFakeTimers();
    fetchMock.mockImplementation(() => Promise.resolve(json({ entities: {} })));
    await client.wikidataMainImages(['Q1']);
    const second = client.wikidataMainImages(['Q2']);
    await jest.advanceTimersByTimeAsync(999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    await second;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('downloads thumbnails from the Commons file hosts only', async () => {
    fetchMock.mockResolvedValueOnce(new Response(Buffer.from('jpeg-bytes')));
    await expect(
      client.download('https://upload.wikimedia.org/thumb/1280px-A.jpg'),
    ).resolves.toEqual(Buffer.from('jpeg-bytes'));
    fetchMock.mockResolvedValueOnce(new Response(Buffer.from('thumb-bytes')));
    await expect(
      client.download(
        'https://thumb.wikimedia.org/wikipedia/commons/thumb/d/dd/A.JPG/1280px-A.JPG?utm_source=commons.wikimedia.org',
      ),
    ).resolves.toEqual(Buffer.from('thumb-bytes'));
    await expect(client.download('https://example.com/A.jpg')).rejects.toThrow(
      'not a Commons upload URL',
    );
    await expect(
      client.download('http://upload.wikimedia.org/A.jpg'),
    ).rejects.toThrow('not a Commons upload URL');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refuses downloads over 25 MB', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('x', {
        headers: { 'Content-Length': String(26 * 1024 * 1024) },
      }),
    );
    await expect(
      client.download('https://upload.wikimedia.org/big.jpg'),
    ).rejects.toThrow('too large');
  });

  it('refuses more than 50 items and skips empty requests', async () => {
    const many = Array.from({ length: 51 }, (_, i) => `Q${i}`);
    await expect(client.wikidataMainImages(many)).rejects.toThrow(RangeError);
    await expect(client.commonsImages([])).resolves.toEqual(new Map());
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('retryAfterSeconds', () => {
  it('reads seconds and dates, within 1 and 120 s', () => {
    expect(retryAfterSeconds(null)).toBe(5);
    expect(retryAfterSeconds('30')).toBe(30);
    expect(retryAfterSeconds('0')).toBe(1);
    expect(retryAfterSeconds('9999')).toBe(120);
    expect(
      retryAfterSeconds(new Date(Date.now() + 10_500).toUTCString()),
    ).toBeGreaterThanOrEqual(10);
    expect(retryAfterSeconds('soon')).toBe(5);
  });
});
