import { Readable } from 'node:stream';
import { linesOf } from './lines';

async function collect(chunks: string[]): Promise<string[]> {
  const lines: string[] = [];
  for await (const line of linesOf(Readable.from(chunks))) lines.push(line);
  return lines;
}

describe('linesOf', () => {
  it('keeps U+2028 and U+2029 inside a line', async () => {
    const records = ['{"name":"a b"}', '{"note":"c d"}'];
    const lines = await collect([records.join('\n') + '\n']);
    expect(lines).toEqual(records);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toHaveLength(2);
  });

  it('joins a line split across chunks and drops a trailing \\r', async () => {
    expect(await collect(['one\r\ntw', 'o\nthr', 'ee'])).toEqual([
      'one',
      'two',
      'three',
    ]);
  });

  it('yields nothing for an empty stream', async () => {
    expect(await collect([])).toEqual([]);
  });
});
