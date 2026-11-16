import { DocumentChangedError } from './errors/document-changed.error.ts';
import { DocumentConflictError } from './errors/document-conflict.error.ts';
import { DocumentExistsError } from './errors/document-exists.error.ts';
import { DocumentMissingError } from './errors/document-missing.error.ts';
import { metricFactory, testResets, type MetricCounter, type MetricHistogram } from '@leyyo/core';

/**
 * How an operation ended: `not-found` when `get` found no document or a write found none to
 * change (`DocumentMissingError`), `conflict` for `DocumentExistsError`, `DocumentChangedError`
 * and `DocumentConflictError`, `error` for any other failure.
 */
export type DocumentResult = 'ok' | 'not-found' | 'conflict' | 'error';

/**
 * The Prometheus metrics of the document stores, created through `metricFactory` of `@leyyo/core`
 * at their first use. Nothing is measured until the application plugs a metrics package into the
 * core.
 */
export interface DocumentMetrics {
  /**
   * Counts an operation by how it ended and observes how long it took; `op` is the method's name,
   * written in kebab-case on the metrics (`getMany` is `get-many`).
   */
  measured(connection: string, op: string, result: DocumentResult, seconds: number): void;
  /** The result an error of an operation counts as. */
  resultOf(e: unknown): DocumentResult;
  /** Only for tests: forgets the metrics; they are created again at their first use. */
  $testReset(): void;
}

class DocumentMetricsImpl implements DocumentMetrics {
  private _operations: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  measured(connection: string, op: string, result: DocumentResult, seconds: number): void {
    const name = op.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    this._operationsMetric().inc({ connection, op: name, result });
    this._durationMetric().observe({ connection, op: name }, seconds);
  }

  resultOf(e: unknown): DocumentResult {
    if (e instanceof DocumentMissingError) {
      return 'not-found';
    }
    if (
      e instanceof DocumentExistsError ||
      e instanceof DocumentChangedError ||
      e instanceof DocumentConflictError
    ) {
      return 'conflict';
    }
    return 'error';
  }

  $testReset(): void {
    this._operations = undefined;
    this._duration = undefined;
  }

  /** The counter of the operations, created at its first use. */
  private _operationsMetric(): MetricCounter {
    this._operations ??= metricFactory.createCounter({
      name: 'document_operations_total',
      help: 'Operations on a document store, by operation and how they ended',
      labelNames: ['connection', 'op', 'result'],
    });
    return this._operations;
  }

  /** The histogram of the operation durations, created at its first use. */
  private _durationMetric(): MetricHistogram {
    this._duration ??= metricFactory.createHistogram({
      name: 'document_operation_duration_seconds',
      help: 'How long an operation on a document store took',
      labelNames: ['connection', 'op'],
    });
    return this._duration;
  }
}

/** The metrics of the document stores of the process. */
export const documentMetrics: DocumentMetrics = new DocumentMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.document.metrics', () => {
  documentMetrics.$testReset();
});
