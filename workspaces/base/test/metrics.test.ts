import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { MetricsService } from '@leyyo/app-infra';
import {
  DocumentExistsError,
  DocumentMissingError,
  documentMetrics,
  documents,
} from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';

afterEach(() => {
  documentMetrics.$testReset();
  documents.$testReset();
  config.$testReset();
});

describe('[9.1] metrics', () => {
  test('[9.1.1] operations are counted by name and how they ended, and timed', async () => {
    config.load({ sources: [testTool.source()] });
    const service = new MetricsService();
    documentMetrics.attach(service);
    documentMetrics.attach(service);
    const store = DocumentMemory.create('main').configure({}).attach();
    await store.connect();
    const orders = store.collection('orders');
    await orders.insert('a', { n: 1 });
    await assert.rejects(orders.insert('a', { n: 2 }), DocumentExistsError);
    await orders.get('a');
    await orders.get('b');
    await orders.getMany(['a', 'b']);
    await assert.rejects(orders.remove('b'), DocumentMissingError);
    await store.ping();
    const text = await service.render();
    const line = (op: string, result: string, count: number): string =>
      `document_operations_total{connection="main",op="${op}",result="${result}"} ${String(count)}`;
    assert.ok(text.includes(line('insert', 'ok', 1)));
    assert.ok(text.includes(line('insert', 'conflict', 1)));
    assert.ok(text.includes(line('get', 'ok', 1)));
    assert.ok(text.includes(line('get', 'not-found', 1)));
    assert.ok(text.includes(line('get-many', 'ok', 1)));
    assert.ok(text.includes(line('remove', 'not-found', 1)));
    assert.ok(
      text.includes('document_operation_duration_seconds_count{connection="main",op="get"} 2'),
    );
    assert.ok(!text.includes('op="ping"'));
    await store.close();
  });
});
