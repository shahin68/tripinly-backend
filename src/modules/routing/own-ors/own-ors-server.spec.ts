import { MAP_VERSION } from './own-ors-map';
import { firstRoutes } from './own-ors-server';

it('asks a route from town to town each way of travel, past one without a way', async () => {
  const town = (lng: number) => ({ lat: 48, lng });
  const asked: string[] = [];
  await firstRoutes(
    [
      {
        country: 'europe/austria',
        map: 'a',
        sizeBytes: 1,
        builtAt: '',
        stripKm: 50,
        version: MAP_VERSION,
        border: [],
        towns: [town(14), town(15), town(16)],
      },
    ],
    (path, body) => {
      const { coordinates } = body as { coordinates: number[][] };
      asked.push(`${path} ${coordinates.map(([lng]) => lng).join('-')}`);
      return Promise.reject(new Error('404'));
    },
  );
  expect(asked).toHaveLength(6);
  expect(asked.slice(0, 2)).toEqual([
    expect.stringMatching(/europe-austria-.*geojson 14-15$/),
    expect.stringMatching(/europe-austria-.*geojson 15-16$/),
  ]);
});
