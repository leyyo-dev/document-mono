import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, testResets } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import {
  DocumentExistsError,
  DocumentMissingError,
  documentMetrics,
  documents,
} from '@leyyo/document';
import { DocumentMemory } from '@leyyo/document/testing';
import { recordedCount, recordedLabelValues, recordedTotal } from './recorded.ts';

afterEach(async () => {
  documentMetrics.$testReset();
  documents.$testReset();
  config.$testReset();
  await testResets.$testRun();
});

describe('metrics', () => {
  test('[document-t74] operations are counted by name and how they ended, and timed; keys never become labels', async () => {
    config.load({ sources: [testTool.source()] });
    const infra = testTool.infra();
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
    const total = (op: string, result: string): number =>
      recordedTotal(infra, 'document_operations_total', { connection: 'main', op, result });
    assert.equal(total('insert', 'ok'), 1);
    assert.equal(total('insert', 'conflict'), 1);
    assert.equal(total('get', 'ok'), 1);
    assert.equal(total('get', 'not-found'), 1);
    assert.equal(total('get-many', 'ok'), 1);
    assert.equal(total('remove', 'not-found'), 1);
    const duration = 'document_operation_duration_seconds';
    assert.equal(recordedCount(infra, duration, { connection: 'main', op: 'get' }), 2);
    assert.ok(!recordedLabelValues(infra).includes('ping'));
    await orders.find({ where: [{ path: 'n', op: 'eq', values: [1] }] });
    const labels = recordedLabelValues(infra);
    for (const value of ['a', 'b', 'n']) {
      assert.ok(!labels.includes(value), value);
    }
    await store.close();
  });
});
