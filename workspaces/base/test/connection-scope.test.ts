import { afterEach, describe, onTestFinished, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, connections } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  DocumentConnectionScopeItems,
  DocumentHost,
  documents,
  type DocumentConnectionScope,
  type DocumentSettings,
} from '@leyyo/document';
import {
  DocumentMemory,
  DocumentMemorySetup,
  type DocumentMemoryOptions,
} from '@leyyo/document/testing';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

afterEach(() => {
  connections.$testReset();
  documents.$testReset();
  config.$testReset();
});

/** Starts a host over the attached stores and closes it when the test ends. */
const start = async (): Promise<void> => {
  const host = new DocumentHost();
  onTestFinished(() => host.close());
  await host.connect();
};

describe('connection scope', () => {
  test('[document-t214] a store runs for the process; a driver without request refuses it at attach; the lazy open stays', async () => {
    config.load({ sources: [testTool.source()] });
    const main = DocumentMemory.create('main').configure({}).attach();
    const given = DocumentMemory.create('given')
      .configure({ connectionScope: 'process', eager: false })
      .attach();
    assert.equal(main.connectionScope, 'process');
    assert.equal(given.connectionScope, 'process');
    // The scope does not change when a store opens (dsr.3.8): read at start, opened on first call.
    await start();
    assert.equal(main.isConnected, true);
    assert.equal(given.isConnected, false);
    assert.equal(connections.find('document', 'given')?.isIdle, true);
    await given.collection('items').insert('a', { n: 1 });
    assert.equal(given.isConnected, true);
    assert.equal(
      testTool.codeOf(() =>
        DocumentMemory.create('edge').configure({ connectionScope: 'request' }).attach(),
      ),
      'leyyo.document.unsupported-scope',
    );
  });

  test('[document-t215] a driver that runs per request takes the request scope; every scope has a text', async () => {
    config.load({ sources: [testTool.source()] });
    const edge = EdgeMemory.create('edge').configure({ connectionScope: 'request' }).attach();
    assert.equal(edge.connectionScope, 'request');
    await start();
    assert.equal(edge.isConnected, false);
    assert.equal(await edge.collection('items').get('a'), undefined);
    assert.equal(edge.isConnected, true);

    // Never eager with the request scope, not even on a driver that is by default: `eager: true`
    // is refused at attach, `DOCUMENT_EAGER` at start.
    assert.equal(
      testTool.codeOf(() =>
        EdgeMemory.create('eager').configure({ connectionScope: 'request', eager: true }).attach(),
      ),
      'leyyo.document.eager-request',
    );
    connections.$testReset();
    documents.$testReset();
    config.$testReset();
    EdgeMemory.create('edge').configure({ connectionScope: 'request' }).attach();
    config.load({ sources: [testTool.source({ DOCUMENT_EAGER: 'true' }, 'env')] });
    assert.equal(
      await testTool.rejectionCodeOf(new DocumentHost().connect()),
      'leyyo.document.eager-request',
    );

    const texts = (en as Record<string, Record<string, string> | undefined>)[
      'leyyo.document.DocumentConnectionScope'
    ];
    testMatch.same(Object.keys(texts ?? {}).sort(), [...DocumentConnectionScopeItems].sort());
  });
});

/** A store that opens a client per request, as an edge driver would. */
class EdgeMemory extends DocumentMemory {
  static override create(name?: string): DocumentMemorySetup {
    return new DocumentMemorySetup(name, (settings, n) => new EdgeMemory(n, settings), undefined);
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMemoryOptions, DocumentMemoryOptions>,
  ) {
    super(name, settings);
  }

  protected override get connectionScopes(): readonly DocumentConnectionScope[] {
    return ['process', 'request'];
  }
}
