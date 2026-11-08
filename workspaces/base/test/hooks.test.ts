import { afterEach, describe, expect, it } from 'vitest';
import type { HookTransport } from '@leyyo/core';
import { documents, type SourceClosed, type SourceOpened } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

/** Waits until the hooks' calls, which are not awaited, ran. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** A transport that keeps what it is sent. */
function fakeTransport(sent: { channel: string; data: object }[]): HookTransport {
  return {
    send: (channel, data) => {
      sent.push({ channel, data });
      return Promise.resolve();
    },
    request: () => Promise.reject(new Error('no request')),
    consume: () => Promise.resolve(() => Promise.resolve()),
  };
}

afterEach(() => {
  documents.$testReset();
});

describe('[10.1] hooks', () => {
  it('[10.1.1] a hook object and a transport get opened and closed', async () => {
    const opened: SourceOpened[] = [];
    const closed: SourceClosed[] = [];
    const sent: { channel: string; data: object }[] = [];
    documents.hook({ opened: (e) => void opened.push(e), closed: (e) => void closed.push(e) });
    documents.hook(fakeTransport(sent));
    const item = DocumentMemory.create('reports').configure({}).attach();
    await item.connect();
    await item.connect();
    await settle();
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({
      area: 'document',
      tech: 'memory',
      name: 'reports',
      given: 'options',
      omitted: [],
      hasNative: false,
    });
    expect(opened[0]?.driver).toMatch(/DocumentMemory$/);
    expect(opened[0]?.sharedWith).toBeUndefined();
    expect(Date.parse(opened[0]?.openedAt ?? '')).not.toBeNaN();
    await item.close();
    await item.close();
    await settle();
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ area: 'document', tech: 'memory', name: 'reports' });
    expect(closed[0]?.openMs).toBeGreaterThanOrEqual(0);
    expect(sent.map((i) => i.channel)).toEqual(['document.opened', 'document.closed']);
    expect(sent[0]?.data).toEqual(opened[0]);
  });

  it('[10.1.2] without a hook nothing is built', async () => {
    const item = DocumentMemory.create().configure({}).attach();
    let read = 0;
    Object.defineProperty(item, 'tech', {
      get: () => {
        read += 1;
        return 'memory';
      },
    });
    await item.connect();
    await item.close();
    await settle();
    expect(read).toBe(0);
  });

  it('[10.1.3] a failing hook fails neither connect nor close', async () => {
    const opened: SourceOpened[] = [];
    documents.hook({
      opened: () => Promise.reject(new Error('down')),
      closed: () => {
        throw new Error('sync');
      },
    });
    documents.hook({ opened: (e) => void opened.push(e) });
    const item = DocumentMemory.create().configure({}).attach();
    await expect(item.connect()).resolves.toBeUndefined();
    await expect(item.close()).resolves.toBeUndefined();
    await settle();
    expect(opened).toHaveLength(1);
  });
});
