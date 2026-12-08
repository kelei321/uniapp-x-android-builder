import { readFileSync } from 'node:fs';

export type JsonObject = Record<string, unknown>;

export function asObject(value: unknown, label: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(label + ' must be an object');
  }
  return value as JsonObject;
}

export function parseJsonc(source: string, label = 'JSONC'): unknown {
  const input = source.replace(/^\uFEFF/, '');
  let clean = '';
  let quoted = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    const next = input[i + 1];
    if (quoted) {
      clean += c;
      if (c === '\\') {
        clean += input[++i] ?? '';
      } else if (c === '"') quoted = false;
    } else if (c === '"') {
      quoted = true;
      clean += c;
    } else if (c === '/' && next === '/') {
      clean += '  ';
      i++;
      while (i + 1 < input.length && !/[\r\n]/.test(input[i + 1] ?? '')) {
        i++;
        clean += ' ';
      }
    } else if (c === '/' && next === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end < 0) throw new Error(label + ': unterminated block comment');
      clean += input.slice(i, end + 2).replace(/[^\r\n]/g, ' ');
      i = end + 1;
    } else clean += c;
  }
  // Remove only a trailing comma following a value, never a comma in a string.
  let normalized = '';
  quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (quoted) {
      normalized += c;
      if (c === '\\') normalized += clean[++i] ?? '';
      else if (c === '"') quoted = false;
    } else if (c === '"') {
      quoted = true;
      normalized += c;
    } else if (c === ',' && /^\s*[}\]]/.test(clean.slice(i + 1)) && !/[{[, ]$/.test(normalized.trimEnd())) {
      normalized += ' ';
    } else normalized += c;
  }
  try {
    return JSON.parse(normalized) as unknown;
  } catch (error) {
    throw new Error(label + ': ' + (error instanceof Error ? error.message : String(error)));
  }
}

export function readObject(path: string): JsonObject {
  return asObject(parseJsonc(readFileSync(path, 'utf8'), path), path);
}
