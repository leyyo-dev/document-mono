import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { UnprocessableContentError } from '@leyyo/core';
import {
  DOCUMENT_PATTERN_MAX_LENGTH,
  DocumentPatternLengthError,
  DocumentRegexInvalidError,
  DocumentRegexRefusedError,
  DocumentRegexUnsafeError,
  documentMatcher,
  queryCheck,
  type DocumentCondition,
} from '@leyyo/document';

const matches = (value: string): DocumentCondition => ({
  path: 's',
  op: 'matches',
  values: [value],
});

describe('matches patterns', () => {
  test('[document-t79] a wildcard pattern runs in linear time, also on texts that nearly match', () => {
    const pattern = '*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*a*b';
    const text = 'a'.repeat(5000);
    const started = performance.now();
    assert.equal(documentMatcher.matches({ s: text }, [matches(pattern)]), false);
    assert.ok(performance.now() - started < 500);
    assert.equal(documentMatcher.matches({ s: `${text}b` }, [matches(pattern)]), true);
  });

  test('[document-t80] wildcards match like the regular expression the stores get, never a line break', () => {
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
      assert.equal(checked.test(text), expected, `${pattern} ~ ${JSON.stringify(text)}`);
      assert.equal(new RegExp(checked.source).test(text), expected);
    }
  });

  test('[document-t81] a regular expression only where the condition allows one', () => {
    assert.throws(() => queryCheck.pattern(matches('/a|b/')), DocumentRegexRefusedError);
    const allowed = queryCheck.pattern({ ...matches('/a|b/'), isRegexAllowed: true });
    assert.equal(allowed.source, 'a|b');
    assert.equal(allowed.test('xb'), true);
  });

  test('[document-t82] a pattern over the limit is refused, the value kept only in sensitive', () => {
    const value = 'a'.repeat(DOCUMENT_PATTERN_MAX_LENGTH + 1);
    let error: unknown;
    try {
      queryCheck.pattern(matches(value));
    } catch (e) {
      error = e;
    }
    assert.ok(error instanceof DocumentPatternLengthError);
    assert.ok(!('pattern' in error.params));
    assert.equal(error.sensitive['pattern'], value);
    assert.throws(
      () => queryCheck.pattern({ ...matches(`/${value}/`), isRegexAllowed: true }),
      DocumentPatternLengthError,
    );
  });

  test('[document-t83] the matcher compiles the pattern of a condition once for every document', () => {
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
      assert.equal(
        docs.every((d) => documentMatcher.matches(d, [allowed])),
        true,
      );
    } finally {
      queryCheck.pattern = original;
    }
    assert.equal(calls, 1);
  });

  test('[document-t84] the source of the backtracking stores matches like the matcher, without backtracking', () => {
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
      assert.equal(
        new RegExp(jsOf(checked.atomicSource)).test(text),
        checked.test(text),
        `${JSON.stringify(pattern)} ~ ${JSON.stringify(text)}`,
      );
    }
  });

  test('[document-t85] a pattern that keeps a backtracking engine busy ends at once in the source of the stores', () => {
    const checked = queryCheck.pattern(matches('*a*a*a*a*a*a*a*a*b'));
    assert.doesNotMatch(checked.atomicSource, /\.\*/);
    const regex = new RegExp(jsOf(checked.atomicSource));
    const text = 'a'.repeat(5000);
    const started = performance.now();
    assert.equal(regex.test(text), false);
    assert.ok(performance.now() - started < 500);
    assert.equal(regex.test(`${text}b`), true);
    // A run of * is one.
    assert.equal(
      queryCheck.pattern(matches('a***b')).atomicSource,
      queryCheck.pattern(matches('a*b')).atomicSource,
    );
  });

  test('[document-t86] an allowed regular expression that does not compile is a client error (422)', () => {
    let error: unknown;
    try {
      queryCheck.pattern({ ...matches('/a(b/'), isRegexAllowed: true });
    } catch (e) {
      error = e;
    }
    assert.ok(error instanceof DocumentRegexInvalidError);
    assert.ok(error instanceof UnprocessableContentError);
    assert.equal(JSON.stringify(error.params).includes('a(b'), false);
  });

  test('[document-t87] an allowed regular expression that repeats a repeating group is refused', () => {
    for (const unsafe of ['/(a+)+$/', '/(a*)*b/', '/(a|aa)+/', '/((ab)*c)+/', '/(x+){2,}/']) {
      assert.throws(
        () => queryCheck.pattern({ ...matches(unsafe), isRegexAllowed: true }),
        DocumentRegexUnsafeError,
        unsafe,
      );
    }
    for (const safe of ['/a+b*/', '/(ab)+/', '/[(a+)]+/', '/\\(a+\\)+/', '/(a|b)c/']) {
      assert.equal(
        typeof queryCheck.pattern({ ...matches(safe), isRegexAllowed: true }).test,
        'function',
        safe,
      );
    }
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
