import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { UnprocessableContentError } from '@leyyo/core';
import { testMatch } from '@leyyo/core/testing';
import {
  DOCUMENT_PATTERN_MAX_LENGTH,
  DocumentPatternLengthError,
  DocumentRegexInvalidError,
  DocumentRegexRefusedError,
  DocumentRegexUnsafeError,
  documentMatcher,
  documents,
  linearPattern,
  queryCheck,
  type DocumentCondition,
} from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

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
    assert.throws(() => queryCheck.pattern(matches('/[ab]/')), DocumentRegexRefusedError);
    const allowed = queryCheck.pattern({ ...matches('/[ab]/'), isRegexAllowed: true });
    assert.equal(allowed.source, '[ab]');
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

  test('[document-t222] an allowed regular expression outside the linear subset is refused with its reason, whatever it would cost', () => {
    const refused = [
      // Repeats side by side and optional repeats: polynomial and exponential on a backtracking engine.
      '/a*a*a*a*a*a*a*b/',
      '/(a?){28}a{28}/',
      `/${'a?'.repeat(28)}a{28}/`,
      '/^a+b*$/',
      '/^a{0,50}a{0,50}b/',
      // An unbounded repeat without ^ starts again at every place of the text.
      '/a+b/',
      '/err.*/',
      // Groups, alternatives, backreferences, lookarounds, lazy and possessive repeats.
      '/(a+)+$/',
      '/(a*)*b/',
      '/(a|aa)+/',
      '/^(al|ga)/',
      '/al|ga/',
      '/(a)\\1/',
      '/^a(?=b)/',
      '/^a(?!b)/',
      '/^a*?b/',
      '/^a*+b/',
      '/^a??b/',
      // What does not mean the same on every engine, or nothing at all.
      '/a\\b/',
      '/\\x41/',
      '/\\p{L}/',
      '/[[:alpha:]]/',
      '/a{2/',
      '/a{200}/',
      '/a{3,2}/',
      '/a^b/',
      '/a$b/',
      '/[z-a]/',
      '/[]/',
      '/[a/',
      '/*a/',
      '/a\\/',
      `/${'.{100}'.repeat(3)}/`,
    ];
    for (const pattern of refused) {
      let error: unknown;
      try {
        queryCheck.pattern({ ...matches(pattern), isRegexAllowed: true });
      } catch (e) {
        error = e;
      }
      // Both are client errors (422); one that compiles says why it is outside the subset.
      assert.ok(error instanceof UnprocessableContentError, pattern);
      if (error instanceof DocumentRegexUnsafeError) {
        assert.equal(typeof error.params['reason'], 'string', pattern);
        assert.equal(error.sensitive['pattern'], pattern);
        assert.ok(!('pattern' in error.params));
      } else {
        assert.ok(error instanceof DocumentRegexInvalidError, pattern);
      }
    }
    // The ones that compile on the engine of JavaScript are refused for the subset, not for that.
    assert.throws(
      () => queryCheck.pattern({ ...matches('/a*a*a*b/'), isRegexAllowed: true }),
      DocumentRegexUnsafeError,
    );
    // The subset: literals, classes, \d \w \s, one repeat per atom, ^ first and $ last.
    const accepted: [string, string, boolean][] = [
      ['/^al.*$/', 'alpha', true],
      ['/^al/', 'gamma', false],
      ['/mm/', 'gamma', true],
      ['/a$/', 'beta', true],
      ['/^[a-g]+$/', 'beta', false],
      ['/^[a-z]{4,5}$/', 'gamma', true],
      ['/^\\w{4}$/', 'beta', true],
      ['/^[^b]/', 'beta', false],
      ['/^b?e?ta?$/', 'beta', true],
      ['/^b?e?t$/', 'beta', false],
      ['/l\\.?p/', 'alpha', true],
      ['/^.{5}$/', 'alpha', true],
      ['/^[A-Z]{2}-\\d{1,3}$/', 'AB-12', true],
      ['/[\\d_]/', 'a_b', true],
      ['//', 'anything', true],
    ];
    for (const [pattern, text, expected] of accepted) {
      const checked = queryCheck.pattern({ ...matches(pattern), isRegexAllowed: true });
      assert.equal(checked.test(text), expected, `${pattern} ~ ${text}`);
      assert.equal(linearPattern.problemOf(pattern.slice(1, -1)), undefined, pattern);
    }
  });

  test('[document-t223] an accepted expression at its worst runs in a time linear in the text on the in-process scan', async () => {
    // The most the bounds allow: an unbounded repeat and 16 ways to share the rest, never matching.
    const worst = ['/^a*a?a?a?a?b$/', `/a{0,15}${'a'.repeat(60)}b/`, '/^[^b]*a{0,7}a?b$/'];
    const long = 'a'.repeat(200_000);
    const started = performance.now();
    for (const pattern of worst) {
      const where = { ...matches(pattern), isRegexAllowed: true };
      assert.equal(documentMatcher.matches({ s: long }, [where]), false, pattern);
      assert.equal(documentMatcher.matches({ s: `${long}b` }, [where]), true, pattern);
    }
    const store = DocumentMemory.create('worst').configure({}).attach();
    await store.connect();
    try {
      const col = store.collection('texts');
      await col.insert('long', { s: long });
      for (const pattern of worst) {
        const where = [{ ...matches(pattern), isRegexAllowed: true }];
        testMatch.same(await col.find({ where }), [], pattern);
      }
    } finally {
      await store.close();
      documents.$testReset();
    }
    assert.ok(performance.now() - started < 5000, 'nine runs over 200 000 characters');
  });

  test('[document-t224] an accepted expression answers as the engine of JavaScript, in process and in the source of the backtracking stores', () => {
    const texts = [
      '',
      'a',
      'ab',
      'alpha',
      'a.b',
      'a-b_c 12',
      'x\ny',
      'x\ry',
      'x y',
      'ab\n',
      'AB-12',
      'aaaa',
      'b',
      ' 7 ',
    ];
    for (const source of [
      '',
      'a',
      '^a',
      'a$',
      'b$',
      '^a$',
      '^$',
      '^a*$',
      '^a+b?$',
      '^.+$',
      '.',
      'x.y',
      '\\.',
      '\\d',
      '^\\D+$',
      '\\s\\d\\s',
      '^\\w+$',
      '\\W',
      '^\\S*$',
      '[a-c]{2}',
      '^[^a]',
      '[-a]',
      '[a\\-z]b',
      '[\\d_]',
      '[.]',
      '^[A-Z]{2}-\\d{1,3}$',
      'a{0}b',
      '^a{2,}',
      'a?a?a',
      'l.?h',
      '\\$',
      'a\\+',
      'b\\$',
    ]) {
      assert.equal(linearPattern.problemOf(source), undefined, source);
      const checked = queryCheck.pattern({ ...matches(`/${source}/`), isRegexAllowed: true });
      const expression = new RegExp(source);
      // The source of MongoDB and Cosmos DB (PCRE), here on the engine of JavaScript: `.` and a
      // last `$` are written so that they mean there what they mean here.
      const pcre = new RegExp(checked.atomicSource);
      for (const text of texts) {
        const label = `${source} on ${JSON.stringify(text)}`;
        assert.equal(checked.test(text), expression.test(text), label);
        assert.equal(pcre.test(text), expression.test(text), label);
      }
    }
    assert.equal(
      queryCheck.pattern({ ...matches('/^a.c$/'), isRegexAllowed: true }).atomicSource,
      '^a[^\n\r  ]c(?![\\s\\S])',
    );
  });

  test('[document-t225] a query with a regular expression is told apart, also inside an any or an or', () => {
    const regex = { ...matches('/^a/'), isRegexAllowed: true };
    const wildcard = matches('a*');
    assert.equal(queryCheck.hasRegex(undefined), false);
    assert.equal(queryCheck.hasRegex([wildcard, { path: 'n', op: 'eq', values: ['/a/'] }]), false);
    assert.equal(queryCheck.hasRegex([wildcard, regex]), true);
    assert.equal(queryCheck.hasRegex([{ ...regex, op: 'not-matches' }]), true);
    assert.equal(queryCheck.hasRegex([{ any: 'lines', where: [regex] }]), true);
    assert.equal(queryCheck.hasRegex([{ or: [[wildcard], [{ any: 'l', where: [regex] }]] }]), true);
    assert.equal(queryCheck.hasRegex([{ or: [[wildcard], [wildcard]] }]), false);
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
