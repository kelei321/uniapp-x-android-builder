import { describe, expect, it } from 'vitest';
import { parseJsonc } from '../packages/builder-core/jsonc.js';

describe('JSONC', () => {
  it('preserves string escapes and comment-like text, removes BOM/comments/trailing commas', () => {
    expect(parseJsonc('\uFEFF{/* comment */"url":"https://example.com/a/*b*/",// comment\n"escaped":"a\\"b","array":[1,2,],}')).toEqual({ url: 'https://example.com/a/*b*/', escaped: 'a"b', array: [1,2] });
  });
  it.each(['{/*', '{,}', '[,]', '[1,,]', '{"a":1 "b":2}', '{"a":"unterminated}', '[1/*comment*/2]'])('rejects malformed input %s', value => {
    expect(() => parseJsonc(value, 'fixture')).toThrow('fixture');
  });
});
