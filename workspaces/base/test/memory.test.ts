import { documentSuite, MemoryDocumentStore } from '@leyyo/document/testing';

documentSuite(2, async (name) => {
  const store = MemoryDocumentStore.create(name.replaceAll('_', '-')).attach();
  await store.connect();
  return { collection: store.collection(name) };
});
