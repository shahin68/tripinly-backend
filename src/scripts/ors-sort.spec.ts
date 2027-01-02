import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

/** docker/ors/sort.py: the lines with their place on the curve in front. */
const keyed = (kind: 'nodes' | 'ways', lines: string[]) =>
  execFileSync(
    'python3',
    [
      '-c',
      `import runpy, sys
sort = runpy.run_path(sys.argv[1])
sys.stdout.buffer.writelines(sort[sys.argv[2]](sys.stdin.buffer))`,
      join(__dirname, '../../docker/ors/sort.py'),
      kind,
    ],
    { input: lines.map((line) => `${line}\n`).join(''), encoding: 'utf8' },
  )
    .trimEnd()
    .split('\n')
    .map((line) => {
      const [key, ...rest] = line.split('\t');
      return { key: Number(key), line: rest.join('\t') };
    });

describe("the streets' order", () => {
  it('puts neighbours together, west and south of zero too', () => {
    const places = ['x16.37 y48.2', 'x16.3701 y48.2', 'x9.7 y47.4'];
    const found = keyed('nodes', [
      ...places.map((place, i) => `n${i} T ${place}`),
      'n8 T x-58.4 y-34.6',
      'n9 T x y',
    ]);
    expect(found.map(({ line }) => line.slice(0, 2))).toEqual([
      'n0',
      'n1',
      'n2',
      'n8',
    ]);
    const [home, next, far] = found.map(({ key }) => key);
    expect(Math.abs(home - next)).toBeLessThan(Math.abs(home - far) / 1000);
  });

  it('keeps every street as it was, at the edge of the map too', () => {
    const streets = keyed('ways', [
      'n1 T x16.3 y48.2',
      'w1 Thighway=path,name=An%20%der%20%N%2c%1 Nn1x16.3y48.2,n2x16.4y48.3',
      'w2 Thighway=path Nn3,n4x-16.4y-48.3,n5',
      'w3 Thighway=path Nn6,n7',
      'r1 Ttype=route Mw1@',
    ]);
    expect(streets.map(({ line }) => line)).toEqual([
      'w1 Thighway=path,name=An%20%der%20%N%2c%1 Nn1,n2',
      'w2 Thighway=path Nn3,n4,n5',
    ]);
  });
});
