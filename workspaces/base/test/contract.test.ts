import { connections } from '@leyyo/core';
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
  // The contract opens every store at bootstrap: eager, as before stores opened on their first
  // call (broker-308); the lazy open is covered by document-t208 and document-t209.
  setup: (name) => FlakyMemory.create(name).configure({ eager: true }),
  bare: (name) => FlakyMemory.create(name),
  host: () => new DocumentHost(),
  operate: (store) => store.collection('items').get('a'),
  unavailable: DocumentUnavailableError,
  failOpen: (store, isFailing) => {
    (store as FlakyMemory).failOpen = isFailing;
  },
  drop: (store, isDropped) => {
    (store as FlakyMemory).isDropped = isDropped;
  },
  infra: true,
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    documentMetrics.$testReset();
  },
});
