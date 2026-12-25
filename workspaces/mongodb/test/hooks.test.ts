import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { sourceHookTool } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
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

  protected override open(): Promise<undefined> {
    return Promise.resolve(undefined);
  }

  protected override shut(): Promise<void> {
    return Promise.resolve();
  }
}

const KEY = { id: 'k1', secret: 'document-hook-key' };

afterEach(() => {
  documents.$testReset();
});

describe('hooks', () => {
  test('[document-t179] the URL and the password of the config arrive as digests, never in clear', async () => {
    const got: SourceOpened[] = [];
    documents.hook({ opened: (e) => void got.push(e) }, { digestKey: KEY });
    const store = OfflineMongodb.create()
      .configure({
        url: 'mongodb://localhost:27017',
        database: 'app',
        username: 'leyyo',
        password: 'Foobar123!!',
      })
      .attach();
    await store.connect();
    await testTool.settle();
    testMatch.like(got[0], {
      area: 'document',
      tech: 'mongodb',
      name: 'main',
      given: 'options',
      fields: { database: 'app', username: 'leyyo' },
    });
    testMatch.same(got[0]?.fields['url'], sourceHookTool.digest('mongodb://localhost:27017', KEY));
    testMatch.same(got[0]?.fields['password'], sourceHookTool.digest('Foobar123!!', KEY));
    assert.ok(!JSON.stringify(got[0]).includes('Foobar123'));
    await store.close();
  });
});
