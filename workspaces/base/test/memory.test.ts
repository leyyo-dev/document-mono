import { DocumentMemory } from '@leyyo/document/testing';
import { documentSuite, documentUniqueSuite } from '@leyyo/document/testing/suite';

const create = async (name: string) => {
  const store = DocumentMemory.create(name.replaceAll('_', '-')).configure({}).attach();
  await store.connect();
  return { collection: store.collection(name) };
};

documentSuite(2, create);
documentUniqueSuite(2, 5, create);
