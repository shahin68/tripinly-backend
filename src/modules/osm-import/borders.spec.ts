import { transformBorder } from './borders';

describe('transformBorder', () => {
  const square = {
    type: 'Polygon',
    coordinates: [
      [
        [16, 48],
        [17, 48],
        [17, 49],
        [16, 48],
      ],
    ],
  };
  const area = (
    id: string,
    properties: Record<string, unknown>,
    geometry: unknown = square,
  ) => ({ type: 'Feature', id, geometry, properties }) as never;

  it('keeps a named administrative area from country to district, by its relation or way', () => {
    // Budapest: area id 2 × 1244004 + 1.
    expect(
      transformBorder(
        area('a2488009', {
          boundary: 'administrative',
          admin_level: '8',
          name: ' Budapest ',
        }),
      ),
    ).toEqual({
      osmType: 'relation',
      osmId: 1244004n,
      name: 'Budapest',
      adminLevel: 8,
      geometry: JSON.stringify(square),
    });
    expect(
      transformBorder(
        area('a20', {
          boundary: 'administrative',
          admin_level: '10',
          name: 'Quarter',
        }),
      ),
    ).toMatchObject({ osmType: 'way', osmId: 10n, adminLevel: 10 });
  });

  it.each([
    ['no name', { boundary: 'administrative', admin_level: '4' }],
    [
      'level 11',
      { boundary: 'administrative', admin_level: '11', name: 'Block' },
    ],
    [
      'no level',
      { boundary: 'administrative', admin_level: 'yes', name: 'Somewhere' },
    ],
    [
      'not administrative',
      { boundary: 'national_park', admin_level: '4', name: 'Park' },
    ],
  ])('skips an area with %s', (_, properties) => {
    expect(transformBorder(area('a3', properties))).toBeNull();
  });

  it('skips lines and points', () => {
    const tags = { boundary: 'administrative', admin_level: '4', name: 'Wien' };
    expect(
      transformBorder(
        area('w5', tags, {
          type: 'LineString',
          coordinates: [
            [16, 48],
            [17, 48],
          ],
        }),
      ),
    ).toBeNull();
    expect(
      transformBorder(
        area('n5', tags, { type: 'Point', coordinates: [16, 48] }),
      ),
    ).toBeNull();
  });
});
