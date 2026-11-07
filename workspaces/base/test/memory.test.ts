import { documentSuite, documentUniqueSuite, MemoryDocumentStore } from '@leyyo/document/testing';

const create = async (name: string) => {
  const store = MemoryDocumentStore.create(name.replaceAll('_', '-')).attach();
  await store.connect();
  return { collection: store.collection(name) };
};

documentSuite(2, create);
documentUniqueSuite(2, 5, create);
