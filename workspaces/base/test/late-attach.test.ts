import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  Config,
  config,
  ConfigLoadError,
  connections,
  Field,
  Injectable,
  logger,
  OnBootstrap,
  OnReady,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  DocumentHost,
  documents,
  DocumentSetup,
  DocumentUnavailableError,
  type DocumentSettings,
} from '@leyyo/document';
import { DocumentMemory, type DocumentMemoryOptions } from '@leyyo/document/testing';
import { FlakyMemory } from './flaky.ts';

afterEach(async () => {
  connections.$testReset();
  documents.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

/** A store left for its first call, as a driver of a real server. */
const COLD = { eager: false };

@Config('document.test.LateMemoryConfig', { prefix: 'DOCUMENT_LATE_MEMORY', onDemand: true })
class LateMemoryConfig implements DocumentMemoryOptions {
  @Field('leyyo.core.PlainText')
  label!: string;
  @Field('boolean | undefined')
  eager: boolean | undefined;
}

/** A memory store that reads `DOCUMENT_LATE_MEMORY_*`, like a driver with a config class. */
class LateMemory extends DocumentMemory {
  static late(name?: string): DocumentSetup<LateMemory, DocumentMemoryOptions> {
    return new DocumentSetup<LateMemory, DocumentMemoryOptions>(
      name,
      (settings, n) => new LateMemory(n, settings),
      LateMemoryConfig,
    );
  }

  protected constructor(
    name: string,
    settings: DocumentSettings<DocumentMemoryOptions, DocumentMemoryOptions>,
  ) {
    super(name, settings);
  }
}

/** What the application's hooks of a test do; set by the test before the start. */
const steps: { bootstrap: () => Promise<void> | void; ready: () => Promise<void> | void } = {
  bootstrap: () => undefined,
  ready: () => undefined,
};

/** An application class whose bootstrap hook runs after `DocumentHost` opened the stores. */
@Injectable()
class AppSetup {
  @OnBootstrap({ after: [DocumentHost] })
  async attach(): Promise<void> {
    await steps.bootstrap();
  }

  @OnReady()
  async use(): Promise<void> {
    await steps.ready();
  }
}

/** An application class whose bootstrap hook says it runs before `DocumentHost`. */
@Injectable()
class EarlySetup {
  @OnBootstrap({ before: [DocumentHost] })
  attach(): void {
    FlakyMemory.create('early').configure(COLD).attach();
  }
}

function load(env: Record<string, string> = {}): void {
  config.load({ sources: [testTool.source(env, 'env')] });
}

function flaky(name: string, options: { eager: boolean }): FlakyMemory {
  return FlakyMemory.create(name).configure(options).attach() as FlakyMemory;
}

describe('stores attached inside a bootstrap hook (record-39)', () => {
  test('[document-t304] a store attached in a bootstrap hook after the host opens on its first call and has its health check', async () => {
    const infra = testTool.infra();
    load();
    let late: FlakyMemory | undefined;
    steps.bootstrap = () => {
      late = flaky('late', COLD);
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([DocumentHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.ok(late !== undefined);
      assert.equal(late.isConnected, false);
      assert.equal(connections.find('document', 'late')?.isIdle, true);
      assert.ok(infra.checks.has('document-late'));
      assert.equal(await late.collection('items').get('a'), undefined);
      assert.equal(late.isConnected, true);
      assert.equal(late.opens, 1);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
  });

  test('[document-t305] an eager store attached in a bootstrap hook is open before the ready hooks use it, opened once', async () => {
    load();
    let late: FlakyMemory | undefined;
    let wasOpenAtReady: boolean | undefined;
    steps.bootstrap = () => {
      late = flaky('late', { eager: true });
    };
    steps.ready = async () => {
      await late?.collection('items').get('a');
      wasOpenAtReady = late?.isConnected;
    };
    const lifecycle = testTool.lifecycle([DocumentHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.equal(wasOpenAtReady, true);
      assert.equal(late?.opens, 1);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
  });

  test('[document-t306] an eager store attached in a bootstrap hook that cannot open fails the start with DocumentUnavailableError', async () => {
    load({ CONNECTIONS_START_TRIES: '1' });
    steps.bootstrap = () => {
      flaky('late', { eager: true }).failOpen = true;
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([DocumentHost, AppSetup]);
    const error = (await testTool.rejectionOf(lifecycle.start())) as BaseError;
    testMatch.like(error.params, { target: 'DocumentHost', member: 'connectLate' });
    assert.ok(error.$causes[0] instanceof DocumentUnavailableError, String(error.$causes[0]));
    assert.equal(lifecycle.state, 'failed');
  });

  test('[document-t307] a wrong config of a store attached in a bootstrap hook fails the start', async () => {
    load();
    steps.bootstrap = () => {
      LateMemory.late('late').configure(LateMemoryConfig).attach();
    };
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([DocumentHost, AppSetup]);
    const error = (await testTool.rejectionOf(lifecycle.start())) as BaseError;
    testMatch.like(error.params, { target: 'DocumentHost', member: 'connectLate' });
    assert.ok(error.$causes[0] instanceof ConfigLoadError, String(error.$causes[0]));
  });

  test('[document-t308] a store attached while the application runs opens on its first call and closes at shutdown', async () => {
    load();
    steps.bootstrap = () => undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([DocumentHost, AppSetup]);
    await lifecycle.start();
    const late = flaky('runtime', COLD);
    try {
      await late.collection('items').get('a');
      assert.equal(late.isConnected, true);
      assert.equal(late.opens, 1);
    } finally {
      await lifecycle.stop();
    }
    assert.equal(late.isConnected, false);
  });

  test('[document-t309] an eager store attached while the application runs that cannot open is logged as an error, and its call fails', async () => {
    load({ CONNECTIONS_START_TRIES: '1' });
    steps.bootstrap = () => undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([DocumentHost, AppSetup]);
    await lifecycle.start();
    const lines = logger.$testCapture();
    try {
      const late = flaky('runtime', { eager: true });
      late.failOpen = true;
      await testTool.until(() =>
        lines.some((line) => line.message === 'A document store attached after the start failed'),
      );
      assert.ok(
        (await testTool.rejectionOf(late.collection('items').get('a'))) instanceof
          DocumentUnavailableError,
      );
    } finally {
      await lifecycle.stop();
    }
  });

  test('[document-t310] a bootstrap hook that says before: [DocumentHost] attaches in time: the host opens it as any other', async () => {
    load();
    const lifecycle = testTool.lifecycle([DocumentHost, EarlySetup]);
    await lifecycle.start();
    try {
      assert.equal(connections.find('document', 'early')?.isIdle, true);
      await documents.get('early').collection('items').get('a');
    } finally {
      await lifecycle.stop();
    }
  });

  test('[document-t311] a store attached after the shutdown is not opened', async () => {
    load();
    steps.bootstrap = () => undefined;
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([DocumentHost, AppSetup]);
    await lifecycle.start();
    await lifecycle.stop();
    const late = flaky('after', { eager: true });
    await testTool.flush();
    assert.equal(late.isConnected, false);
    assert.equal(late.opens, 0);
  });
});
