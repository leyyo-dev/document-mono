import { describe, expect, it } from 'vitest';
import {
  DOCUMENT_PATTERN_MAX_LENGTH,
  DocumentPatternLengthError,
  DocumentRegexRefusedError,
  documentMatcher,
  queryCheck,
  type DocumentCondition,
} from '@leyyo/document';

const matches = (value: string): DocumentCondition => ({
  path: 's',
  op: 'matches',
  values: [value],
});

describe('[12.1] matches patterns', () => {
  it('[12.1.1] a wildcard pattern runs in linear time, also on texts that nearly match', () => {
    const pattern = '*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b';
    const text = 'a'.repeat(5000);
    const started = performance.now();
    expect(documentMatcher.matches({ s: text }, [matches(pattern)])).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
    expect(documentMatcher.matches({ s: `${text}b` }, [matches(pattern)])).toBe(true);
  });

  it('[12.1.2] wildcards match like the regular expression the stores get, never a line break', () => {
    const cases: [string, string, boolean][] = [
      ['a*c', 'abbc', true],
      ['a*c', 'ab\nc', false],
      ['a?c', 'a\nc', false],
      ['a*\n*c', 'ab\nbc', true],
      ['a*\n*c', 'ab\rbc', false],
      ['*', '', true],
      ['?', '', false],
      ['a.c', 'abc', false],
      ['a.c', 'a.c', true],
      ['a(b)c', 'a(b)c', true],
    ];
    for (const [pattern, text, expected] of cases) {
      const checked = queryCheck.pattern(matches(pattern));
      expect(checked.test(text), `${pattern} ~ ${JSON.stringify(text)}`).toBe(expected);
      expect(new RegExp(checked.source).test(text)).toBe(expected);
    }
  });

  it('[12.1.3] a regular expression only where the condition allows one', () => {
    expect(() => queryCheck.pattern(matches('/a|b/'))).toThrow(DocumentRegexRefusedError);
    const allowed = queryCheck.pattern({ ...matches('/a|b/'), isRegexAllowed: true });
    expect(allowed.source).toBe('a|b');
    expect(allowed.test('xb')).toBe(true);
  });

  it('[12.1.4] a pattern over the limit is refused, the value kept only in sensitive', () => {
    const value = 'a'.repeat(DOCUMENT_PATTERN_MAX_LENGTH + 1);
    let error: unknown;
    try {
      queryCheck.pattern(matches(value));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(DocumentPatternLengthError);
    expect((error as DocumentPatternLengthError).params).not.toHaveProperty('pattern');
    expect((error as DocumentPatternLengthError).sensitive['pattern']).toBe(value);
    expect(() => queryCheck.pattern({ ...matches(`/${value}/`), isRegexAllowed: true })).toThrow(
      DocumentPatternLengthError,
    );
  });

  it('[12.1.5] the matcher compiles the pattern of a condition once for every document', () => {
    const condition = matches('/a/');
    const allowed = { ...condition, isRegexAllowed: true };
    const docs = Array.from({ length: 50 }, (_v, i) => ({ s: `a${String(i)}` }));
    const original = queryCheck.pattern.bind(queryCheck);
    let calls = 0;
    queryCheck.pattern = (c) => {
      calls++;
      return original(c);
    };
    try {
      expect(docs.every((d) => documentMatcher.matches(d, [allowed]))).toBe(true);
    } finally {
      queryCheck.pattern = original;
    }
    expect(calls).toBe(1);
  });

  it('[12.1.6] the source of the backtracking stores matches like the matcher, without backtracking', () => {
    const cases: [string, string][] = [
      ['a*c', 'abbc'],
      ['a*c', 'ab\nc'],
      ['a*c', 'abcc'],
      ['a*c', 'abcd'],
      ['a?c', 'a\nc'],
      ['a?c', 'abc'],
      ['a*\n*c', 'ab\nbc'],
      ['a*\n*c', 'ab\rbc'],
      ['a*\n*c', 'ab\nb\nc'],
      ['*', ''],
      ['*', 'x\ny'],
      ['?', ''],
      ['', ''],
      ['', 'a'],
      ['a.c', 'abc'],
      ['a.c', 'a.c'],
      ['a(b)c', 'a(b)c'],
      ['a**b', 'ab'],
      ['*ab*ab*', 'xabyab'],
      ['*ab*ab*', 'xaby'],
      ['*a?c*', 'zzabcz'],
      ['*a?c', 'abcabc'],
      ['*a?c', 'abcab'],
      ['ab*b', 'ab'],
      ['ab*b', 'abb'],
      ['*aab', 'aaab'],
      ['x*y\u2028z', 'xy\u2028z'],
      ['x*z', 'xy\u2028z'],
      ['abc', 'abc\n'],
      ['[a]*{2}', '[a]q{2}'],
      ['*\\*', 'a\\b'],
      ['*$*^', 'a$b^'],
    ];
    for (const [pattern, text] of cases) {
      const checked = queryCheck.pattern(matches(pattern));
      expect(
        new RegExp(jsOf(checked.atomicSource)).test(text),
        `${JSON.stringify(pattern)} ~ ${JSON.stringify(text)}`,
      ).toBe(checked.test(text));
    }
  });

  it('[12.1.7] a pattern that keeps a backtracking engine busy ends at once in the source of the stores', () => {
    const checked = queryCheck.pattern(matches('*a*a*a*a*a*a*a*a*b'));
    expect(checked.atomicSource).not.toMatch(/\.\*/);
    const regex = new RegExp(jsOf(checked.atomicSource));
    const text = 'a'.repeat(5000);
    const started = performance.now();
    expect(regex.test(text)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
    expect(regex.test(`${text}b`)).toBe(true);
    // A run of * is one.
    expect(queryCheck.pattern(matches('a***b')).atomicSource).toBe(
      queryCheck.pattern(matches('a*b')).atomicSource,
    );
  });
});

/**
 * The atomic groups `(?>X)` of PCRE, which JavaScript lacks, in the form JavaScript runs the
 * same way: a lookahead (never backtracked into) that captures, and the capture.
 */
function jsOf(source: string): string {
  let out = '';
  let index = 0;
  let group = 0;
  while (index < source.length) {
    if (source.startsWith('(?>', index)) {
      // The group holds escaped text and character classes, never a parenthesis of its own.
      let end = index + 3;
      let inClass = false;
      while (end < source.length && (inClass || source[end] !== ')')) {
        if (source[end] === '\\') {
          end++;
        } else if (source[end] === '[') {
          inClass = true;
        } else if (source[end] === ']') {
          inClass = false;
        }
        end++;
      }
      const name = `g${String(group++)}`;
      out += `(?=(?<${name}>${source.slice(index + 3, end)}))\\k<${name}>`;
      index = end + 1;
    } else {
      out += source.charAt(index);
      index++;
    }
  }
  return out;
}
