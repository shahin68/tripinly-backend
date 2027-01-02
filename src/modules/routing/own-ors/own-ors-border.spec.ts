import { Border, type Ring } from './own-ors-border';

const square = (
  west: number,
  south: number,
  east: number,
  north: number,
): Ring => [
  [west, south],
  [east, south],
  [east, north],
  [west, north],
  [west, south],
];

describe('Border', () => {
  const border = new Border([square(10, 46, 12, 48)]);

  it('knows islands and holes', () => {
    const country = new Border([
      square(10, 46, 12, 48),
      square(10.5, 46.5, 11, 47),
      square(14, 46, 15, 47),
    ]);
    expect(country.contains({ lat: 47.5, lng: 11.5 })).toBe(true);
    expect(country.contains({ lat: 46.5, lng: 14.5 })).toBe(true);
    expect(country.contains({ lat: 46.7, lng: 10.7 })).toBe(false);
    expect(country.contains({ lat: 46.5, lng: 13 })).toBe(false);
    expect(country.contains({ lat: 49, lng: 11 })).toBe(false);
  });

  /** Two stops 0.1° (11 km) from the southern edge, 0.5° (38 km) apart. */
  const points = [
    { lat: 46.1, lng: 10.8 },
    { lat: 46.1, lng: 11.3 },
  ];
  // Straight to the middle of the edge and back: 2 × √(19.3² + 11.1²) = 44.5 km.
  const fastest = (44_500 / 110) * 3.6;

  it('trusts a way no detour over the border could beat', () => {
    const trip = (seconds: number) =>
      border.couldBeFasterOutside(points, [{ from: 0, to: 1, seconds }], 110);
    expect(trip(fastest - 120)).toBe(false);
    expect(trip(fastest + 30)).toBe(true);
    expect(trip(Infinity)).toBe(true);
  });

  it('is stricter at a higher top speed, and with any one trip in doubt', () => {
    const fine = { from: 0, to: 1, seconds: fastest - 120 };
    expect(border.couldBeFasterOutside(points, [fine], 130)).toBe(true);
    expect(
      border.couldBeFasterOutside(
        points,
        [fine, { from: 1, to: 0, seconds: fastest * 2 }],
        110,
      ),
    ).toBe(true);
  });

  it('measures how deep inside the stops are', () => {
    expect(border.depth(points) / 1000).toBeCloseTo(11.1, 1);
    expect(border.depth([{ lat: 47, lng: 11 }])).toBeGreaterThan(70_000);
  });

  it('checks a whole best order of 50 stops in no time', () => {
    const stops = Array.from({ length: 50 }, (_, i) => ({
      lat: 47 + i / 1000,
      lng: 11 + i / 1000,
    }));
    const trips = stops.flatMap((_, from) =>
      stops.map((__, to) => ({ from, to, seconds: 600 })),
    );
    const started = Date.now();
    expect(border.couldBeFasterOutside(stops, trips, 110)).toBe(false);
    expect(Date.now() - started).toBeLessThan(300);
  });
});
