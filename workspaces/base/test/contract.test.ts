import { connections } from '@leyyo/core';
import '@leyyo/app-infra';
import { health, metrics, MetricsService } from '@leyyo/app-infra';
import {
  DocumentHost,
  documentMetrics,
  documents,
  DocumentUnavailableError,
} from '@leyyo/document';
import { dataSourceContractSuite } from '@leyyo/test/vitest';
import { FlakyMemory } from './flaky.ts';

// The contract of a data source area (the leyyo `dsr` rule), through a memory store that can fail
// to open.
dataSourceContractSuite(13, {
  area: 'document',
  tech: 'memory',
  pool: documents,
  setup: (name) => FlakyMemory.create(name).configure({}),
  bare: (name) => FlakyMemory.create(name),
  host: () => new DocumentHost(),
  operate: (store) => store.collection('items').get('a'),
  unavailable: DocumentUnavailableError,
  failOpen: (store, isFailing) => {
    (store as FlakyMemory).failOpen = isFailing;
  },
  health,
  metrics: {
    service: () => new MetricsService(),
    attach: (service) => {
      documentMetrics.attach(service);
    },
    render: (service) => service.render(),
  },
  reset: () => {
    connections.$testReset();
    health.$testReset();
    // The host attaches the metrics to the service of the process; forget them on both sides.
    metrics.registry.clear();
    documentMetrics.$testReset();
  },
});
