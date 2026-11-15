import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { sourceHooks } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents, type SourceOpened } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

// The hooks of the area and of one connection are in the contract suite (contract.test.ts, [13.7]
// and [13.8]); this is what the memory store reports.

afterEach(() => {
  documents.$testReset();
  sourceHooks.$testReset();
});

describe('[10.1] hooks', () => {
  test('[10.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const transport = testTool.transport();
    documents.hook({ opened: (e) => void opened.push(e) });
    documents.hook(transport);
    const item = DocumentMemory.create('reports').configure({}).attach();
    await item.connect();
    await item.close();
    await testTool.settle();
    testMatch.like(opened[0], {
      area: 'document',
      tech: 'memory',
      name: 'reports',
      given: 'options',
      omitted: [],
      hasNative: false,
    });
    assert.match(opened[0]?.driver ?? '', /DocumentMemory$/);
    testMatch.same(
      transport.sent.map((i) => i.channel),
      ['document.opened', 'document.closed'],
    );
    testMatch.same(transport.sent[0]?.data, opened[0]);
  });
});
