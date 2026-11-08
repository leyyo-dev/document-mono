import { afterEach, describe, expect, it } from 'vitest';
import { sourceHooks, type HookTransport } from '@leyyo/core';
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
  sourceHooks.$testReset();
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
    // Only building an event reads the driver's class.
    Object.defineProperty(item, 'constructor', {
      get: () => {
        read += 1;
        return DocumentMemory;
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

  it('[10.1.4] a connection with hooks of its own sends only to them', async () => {
    const area: string[] = [];
    const own: string[] = [];
    const sent: { channel: string; data: object }[] = [];
    documents.hook({
      opened: (e) => void area.push(e.name),
      closed: (e) => void area.push(e.name),
    });
    const item = DocumentMemory.create('reports')
      .configure({})
      .hook({ opened: (e) => void own.push(`opened ${e.name}`) })
      .hook(fakeTransport(sent))
      .attach();
    await item.connect();
    await item.close();
    await settle();
    expect(own).toEqual(['opened reports']);
    expect(sent.map((i) => i.channel)).toEqual(['document.opened', 'document.closed']);
    expect(area).toEqual([]);
  });

  it('[10.1.5] a connection without hooks of its own still sends to the area', async () => {
    const area: string[] = [];
    const own: string[] = [];
    documents.hook({ opened: (e) => void area.push(e.name) });
    const item = DocumentMemory.create('reports')
      .configure({})
      .hook({ opened: (e) => void own.push(e.name) })
      .attach();
    const other = DocumentMemory.create('other').configure({}).attach();
    await item.connect();
    await other.connect();
    await settle();
    expect(own).toEqual(['reports']);
    expect(area).toEqual(['other']);
  });

  it('[10.1.6] an area hook with override replaces the hooks of a connection', async () => {
    const area: string[] = [];
    const plain: string[] = [];
    const own: string[] = [];
    documents.hook({ opened: (e) => void area.push(e.name) }, { override: true });
    documents.hook({ opened: (e) => void plain.push(e.name) });
    const item = DocumentMemory.create('reports')
      .configure({})
      .hook({ opened: (e) => void own.push(e.name) })
      .attach();
    const other = DocumentMemory.create('other').configure({}).attach();
    await item.connect();
    await other.connect();
    await settle();
    expect(area).toEqual(['reports', 'other']);
    expect(plain).toEqual(['other']);
    expect(own).toEqual([]);
  });

  it('[10.1.7] a hook of every data source reaches a connection of the area', async () => {
    const opened: string[][] = [];
    const closed: string[][] = [];
    const sent: { channel: string; data: object }[] = [];
    sourceHooks.hook({
      opened: (e) => void opened.push([e.area, e.name]),
      closed: (e) => void closed.push([e.area, e.name]),
    });
    sourceHooks.hook(fakeTransport(sent));
    const item = DocumentMemory.create('reports').configure({}).attach();
    await item.connect();
    await item.close();
    await settle();
    expect(opened).toEqual([['document', 'reports']]);
    expect(closed).toEqual([['document', 'reports']]);
    expect(sent.map((i) => i.channel)).toEqual(['document.opened', 'document.closed']);
  });

  it('[10.1.8] .hook(...) adds on every call and is refused once attached', async () => {
    const first: string[] = [];
    const second: string[] = [];
    const setup = DocumentMemory.create('reports')
      .configure({})
      .hook({ opened: (e) => void first.push(e.name) })
      .hook({ opened: (e) => void second.push(e.name) });
    const item = setup.attach();
    expect(() => setup.hook({})).toThrow(
      expect.objectContaining({ code: 'leyyo.document.attached' }),
    );
    await item.connect();
    await settle();
    expect(first).toEqual(['reports']);
    expect(second).toEqual(['reports']);
  });
});
