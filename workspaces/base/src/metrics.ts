import { DocumentChangedError } from './errors/document-changed.error.ts';
import { DocumentConflictError } from './errors/document-conflict.error.ts';
import { DocumentExistsError } from './errors/document-exists.error.ts';
import { DocumentMissingError } from './errors/document-missing.error.ts';
import { testResets } from '@leyyo/core';

/** A counter of `@leyyo/app-infra`, as far as the document stores use it. */
interface MetricCounter {
  inc(labels: Readonly<Record<string, string>>, value?: number): void;
}

/** A histogram of `@leyyo/app-infra`, as far as the document stores use it. */
interface MetricHistogram {
  observe(labels: Readonly<Record<string, string>>, value: number): void;
}

/** The part of `metrics` of `@leyyo/app-infra` the document stores need. */
export interface MetricFactory {
  createCounter(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricCounter;
  createHistogram(config: {
    name: string;
    help: string;
    labelNames: readonly string[];
  }): MetricHistogram;
}

/**
 * How an operation ended: `not-found` when `get` found no document or a write found none to
 * change (`DocumentMissingError`), `conflict` for `DocumentExistsError`, `DocumentChangedError`
 * and `DocumentConflictError`, `error` for any other failure.
 */
export type DocumentResult = 'ok' | 'not-found' | 'conflict' | 'error';

/**
 * The Prometheus metrics of the document stores. Nothing is measured until the host attaches
 * them, which it does only when the application has imported `@leyyo/app-infra`.
 */
export interface DocumentMetrics {
  /** Creates the metrics once; later calls do nothing. */
  attach(factory: MetricFactory): void;
  /**
   * Counts an operation by how it ended and observes how long it took; `op` is the method's name,
   * written in kebab-case on the metrics (`getMany` is `get-many`).
   */
  measured(connection: string, op: string, result: DocumentResult, seconds: number): void;
  /** The result an error of an operation counts as. */
  resultOf(e: unknown): DocumentResult;
  /** Only for tests: forgets the metrics, so another factory can be attached. */
  $testReset(): void;
}

class DocumentMetricsImpl implements DocumentMetrics {
  private _operations: MetricCounter | undefined;
  private _duration: MetricHistogram | undefined;

  attach(factory: MetricFactory): void {
    if (this._operations !== undefined) {
      return;
    }
    this._operations = factory.createCounter({
      name: 'document_operations_total',
      help: 'Operations on a document store, by operation and how they ended',
      labelNames: ['connection', 'op', 'result'],
    });
    this._duration = factory.createHistogram({
      name: 'document_operation_duration_seconds',
      help: 'How long an operation on a document store took',
      labelNames: ['connection', 'op'],
    });
  }

  measured(connection: string, op: string, result: DocumentResult, seconds: number): void {
    const name = op.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
    this._operations?.inc({ connection, op: name, result });
    this._duration?.observe({ connection, op: name }, seconds);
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
}

/** The metrics of the document stores of the process. */
export const documentMetrics: DocumentMetrics = new DocumentMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.document.metrics', () => {
  documentMetrics.$testReset();
});
