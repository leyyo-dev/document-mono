import { afterEach, describe, expect, it } from 'vitest';
import { config } from '@leyyo/core';
import '@leyyo/app-infra';
import { health } from '@leyyo/app-infra';
import { DocumentHost, documents } from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

afterEach(() => {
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
});
