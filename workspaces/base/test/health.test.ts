import { afterEach, describe, expect, it, vi } from 'vitest';
import { config, connections } from '@leyyo/core';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import {
  DocumentHost,
  documents,
  DocumentUnavailableError,
  type DocumentSettings,
} from '@leyyo/document';
import {
  DocumentMemory,
  DocumentMemorySetup,
  type DocumentMemoryOptions,
} from '@leyyo/document/testing';

/** When set, a `FlakyMemory` fails to open with it. */
let failOpen: Error | undefined;

/** A memory store that fails to open while `failOpen` is set. */
class FlakyMemory extends DocumentMemory {
  static override create(name?: string): DocumentMemorySetup {
    return new DocumentMemorySetup(name, (settings, n) => new FlakyMemory(n, settings), undefined);
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMemoryOptions, DocumentMemoryOptions>,
  ) {
    super(name, settings);
  }

  protected override open(): Promise<void> {
    return failOpen === undefined ? super.open() : Promise.reject(failOpen);
  }
}

afterEach(() => {
  failOpen = undefined;
  vi.useRealTimers();
  connections.$testReset();
  documents.$testReset();
  health.$testReset();
  config.$testReset();
});

describe('[6.1] health checks', () => {
  it('[6.1.1] every store gets a non-critical check once @leyyo/app-infra is loaded', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const main = DocumentMemory.create('main').configure({}).attach();
    const host = new DocumentHost();
    await host.connect();
    expect((await health.check()).components['document-main']).toMatchObject({
      status: 'UP',
      critical: false,
    });
    await main.close();
    await host.close();
  });

  it('[6.1.2] an optional store that cannot open lets the start go on, fails fast and comes back', async () => {
    vi.useFakeTimers();
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    const cache = FlakyMemory.create('cache').configure({}).optional().attach();
    failOpen = new DocumentUnavailableError({ store: 'cache', op: 'connect' });
    const host = new DocumentHost();
    await host.connect();
    expect((await health.check()).components['document-cache']).toMatchObject({
      status: 'DOWN',
      critical: false,
      required: false,
    });
    await expect(cache.collection('items').get('a')).rejects.toBeInstanceOf(
      DocumentUnavailableError,
    );
    failOpen = undefined;
    await vi.advanceTimersByTimeAsync(1000);
    expect(connections.find('document', 'cache')?.isUp).toBe(true);
    expect(await cache.collection('items').get('a')).toBeUndefined();
    await host.close();
  });

  it('[6.1.3] a required store that cannot open stops the start', async () => {
    config.load({ sources: [{ name: 'test', keys: () => [], get: () => undefined }] });
    FlakyMemory.create('main').configure({}).attach();
    failOpen = new DocumentUnavailableError({ store: 'main', op: 'connect' });
    await expect(new DocumentHost().connect()).rejects.toBeInstanceOf(DocumentUnavailableError);
  });
});
