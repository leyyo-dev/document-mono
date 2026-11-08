import { afterEach, describe, expect, it } from 'vitest';
import { sourceHookTool } from '@leyyo/core';
import { documents, type DocumentSettings, type SourceOpened } from '@leyyo/document';
import {
  DocumentMongodb,
  DocumentMongodbConfig,
  DocumentMongodbSetup,
  type DocumentMongodbOptions,
} from '@leyyo/document-mongodb';

/** DocumentMongodb without a server: `open` and `shut` do nothing. */
class OfflineMongodb extends DocumentMongodb {
  static override create(name?: string): DocumentMongodbSetup {
    return new DocumentMongodbSetup(
      name,
      (settings, n, library) => new OfflineMongodb(n, settings, library),
      DocumentMongodbConfig,
    );
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMongodbOptions, DocumentMongodbOptions>,
    library: object | undefined,
  ) {
    super(name, settings, library);
  }

  protected override open(): Promise<void> {
    return Promise.resolve();
  }

  protected override shut(): Promise<void> {
    return Promise.resolve();
  }
}

/** Waits until the hooks' calls, which are not awaited, ran. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

const KEY = { id: 'k1', secret: 'document-hook-key' };

afterEach(() => {
  documents.$testReset();
});

describe('[5.1] hooks', () => {
  it('[5.1.1] the URL and the password of the config arrive as digests, never in clear', async () => {
    const got: SourceOpened[] = [];
    documents.hook({ opened: (e) => void got.push(e) }, { digestKey: KEY });
    const store = OfflineMongodb.create()
      .configure({
        url: 'mongodb://localhost:27017',
        database: 'app',
        username: 'yelmer',
        password: 'Fener77!!',
      })
      .attach();
    await store.connect();
    await settle();
    expect(got[0]).toMatchObject({
      area: 'document',
      tech: 'mongodb',
      name: 'main',
      given: 'options',
      fields: { database: 'app', username: 'yelmer' },
    });
    expect(got[0]?.fields['url']).toEqual(sourceHookTool.digest('mongodb://localhost:27017', KEY));
    expect(got[0]?.fields['password']).toEqual(sourceHookTool.digest('Fener77!!', KEY));
    expect(JSON.stringify(got[0])).not.toContain('Fener77');
    await store.close();
  });
});
