import { afterEach, describe, expect, it } from 'vitest';
import { sourceHooks } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { documents, type SourceOpened } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

// The hooks of the area and of one connection are in the contract suite (contract.test.ts, [13.7]
// and [13.8]); this is what the memory store reports.

afterEach(() => {
  documents.$testReset();
  sourceHooks.$testReset();
});

describe('[10.1] hooks', () => {
  it('[10.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const transport = testTool.transport();
    documents.hook({ opened: (e) => void opened.push(e) });
    documents.hook(transport);
    const item = DocumentMemory.create('reports').configure({}).attach();
    await item.connect();
    await item.close();
    await testTool.settle();
    expect(opened[0]).toMatchObject({
      area: 'document',
      tech: 'memory',
      name: 'reports',
      given: 'options',
      omitted: [],
      hasNative: false,
    });
    expect(opened[0]?.driver).toMatch(/DocumentMemory$/);
    expect(transport.sent.map((i) => i.channel)).toEqual(['document.opened', 'document.closed']);
    expect(transport.sent[0]?.data).toEqual(opened[0]);
  });
});
