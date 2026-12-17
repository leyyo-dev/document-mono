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
  // The contract opens every store at bootstrap: eager; `lazy` tests the open on the first call
  // (dsr.3.8), document-t208 and document-t209 what is the area's own.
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
  lazy: {
    setup: (name) => FlakyMemory.create(name).configure({ eager: false }),
    native: (store) => store.native,
    hold: (store) => {
      let release = (): void => undefined;
      (store as FlakyMemory).openGate = new Promise((resolve) => {
        release = resolve;
      });
      return () => {
        release();
      };
    },
  },
  reset: () => {
    connections.$testReset();
    // Forgets the metrics; they are created again at their first use.
    documentMetrics.$testReset();
  },
});
