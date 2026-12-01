import type { Readable } from 'node:stream';

/**
 * The lines of a text stream, split on "\n" only (a trailing "\r" is dropped).
 * Node 24's readline also breaks lines at U+2028 and U+2029, which JSON allows
 * raw inside a string, so an OSM name or note holding one cut a GeoJSON record
 * in two ("Unterminated string in JSON", Austria import, 2026-12-01).
 */
export async function* linesOf(input: Readable): AsyncGenerator<string> {
  input.setEncoding('utf8');
  let rest = '';
  for await (const chunk of input as AsyncIterable<string>) {
    const parts = (rest + chunk).split('\n');
    rest = parts.pop() ?? '';
    for (const part of parts) yield withoutCr(part);
  }
  if (rest) yield withoutCr(rest);
}

const withoutCr = (line: string) =>
  line.endsWith('\r') ? line.slice(0, -1) : line;
