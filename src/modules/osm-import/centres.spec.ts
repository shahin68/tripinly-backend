import { parseCentreLine } from './centres';

describe('parseCentreLine', () => {
  it('reads a place point with its decoded name and people', () => {
    expect(
      parseCentreLine(
        'n17328659 v1 dV c0 t i0 u Tname=Bansk%e1%%20%%160%tiavnica,place=town,population=10000 x18.8988 y48.4581',
      ),
    ).toEqual({
      place: {
        id: '17328659',
        name: 'Banská Štiavnica',
        rank: 1,
        population: 10000,
        lat: 48.4581,
        lng: 18.8988,
      },
    });
  });

  it('keeps a place whose people nobody counted, or wrote as words', () => {
    const people = (tag: string) =>
      parseCentreLine(`n1 v1 Tname=Rust,place=town${tag} x16.6 y47.8`).place
        ?.population;
    expect(people('')).toBeNull();
    expect(people(',population=about%20%2000')).toBeNull();
  });

  it("reads a border's centre members, not its other points and lines", () => {
    expect(
      parseCentreLine(
        'r34719 v1 Tadmin_level=8,name=Rust Mw5@outer,n7@admin_centre,n8@label,n9@',
      ),
    ).toEqual({
      members: [
        { relationId: '34719', nodeId: '7', role: 0 },
        { relationId: '34719', nodeId: '8', role: 1 },
      ],
    });
  });

  it.each([
    ['a point without a name', 'n1 v1 Tplace=town x16 y48'],
    ['a point that is no town', 'n1 v1 Tname=Peak,natural=peak x16 y48'],
    ['a deleted point', 'n1 v1 Tname=Rust,place=town x y'],
    ['a way', 'w1 v1 Tname=Rust,place=town Nn1,n2'],
    ['an empty line', ''],
  ])('ignores %s', (_, line) => {
    expect(parseCentreLine(line)).toEqual({});
  });
});
