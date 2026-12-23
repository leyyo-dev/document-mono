import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import type { DeveloperError } from '@leyyo/core';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
} from '@aws-sdk/client-dynamodb';
import { PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import {
  DocumentTimeoutError,
  documents,
  type DocumentQuery,
  type DocumentWhere,
} from '@leyyo/document';
import { DocumentDynamodb, type DynamoCollection } from '@leyyo/document-dynamodb';

// Runs against DynamoDB Local when DOCUMENT_DYNAMODB_ENDPOINT is set (`http://host:port`), skipped
// otherwise. Each test works in tables of its own, deleted at the end.
const endpoint = testTool.envOf('DOCUMENT_DYNAMODB')['endpoint'];
const run = Date.now().toString(36);

/** A read the driver sent: the command and its input. */
interface Sent {
  readonly command: string;
  readonly index: string | undefined;
  readonly key: string | undefined;
  readonly isConsistent: boolean | undefined;
}

describe.skipIf(endpoint === undefined)(
  'dynamodb indexes',
  () => {
    let store: DocumentDynamodb;
    const tables = new Set<string>();
    let serial = 0;

    const storeOf = (name: string, options: { indexWaitMs?: number } = {}): DocumentDynamodb =>
      DocumentDynamodb.create(name)
        .configure({
          endpoint: endpoint ?? '',
          region: 'local',
          tablePrefix: 'leyyo_test_',
          ...options,
        })
        .native({ credentials: { accessKeyId: 'local', secretAccessKey: 'local' } })
        .attach();

    /** A new collection with its table. */
    const collectionOf = async (): Promise<DynamoCollection> => {
      const col = store.collection(`ix_${run}_${String(++serial)}`);
      await col.ensureCollection();
      tables.add(col.table);
      return col;
    };

    /** The reads (`Query`, `Scan`) the store sends while `work` runs. */
    const readsOf = async (work: () => Promise<unknown>): Promise<Sent[]> => {
      const sent: Sent[] = [];
      const spy = vi.spyOn(store.native, 'send');
      try {
        await work();
        for (const [command] of spy.mock.calls) {
          const name = command.constructor.name;
          if (name === 'QueryCommand' || name === 'ScanCommand') {
            const input = command.input as {
              IndexName?: string;
              KeyConditionExpression?: string;
              ConsistentRead?: boolean;
            };
            sent.push({
              command: name,
              index: input.IndexName,
              key: input.KeyConditionExpression,
              isConsistent: input.ConsistentRead,
            });
          }
        }
      } finally {
        spy.mockRestore();
      }
      return sent;
    };

    const keysOf = async (col: DynamoCollection, query: DocumentQuery): Promise<string[]> =>
      (await col.find(query)).map((r) => r.key).sort();

    /** The keys of a query through its index and through the consistent scan; they must agree. */
    const bothOf = async (
      col: DynamoCollection,
      where: readonly DocumentWhere[],
      index: string,
    ): Promise<string[]> => {
      let found: string[] = [];
      const reads = await readsOf(async () => {
        found = await keysOf(col, { where });
      });
      assert.deepEqual(
        reads.map((r) => [r.command, r.index]),
        [['QueryCommand', index]],
        JSON.stringify(where),
      );
      assert.deepEqual(
        found,
        await keysOf(col, { where, isConsistent: true }),
        JSON.stringify(where),
      );
      assert.equal(await col.count(where), found.length, JSON.stringify(where));
      return found;
    };

    const eq = (path: string, value: string | number | boolean): DocumentWhere => ({
      path,
      op: 'eq',
      values: [value],
    });

    beforeAll(async () => {
      store = storeOf('indexes');
      await store.connect();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    afterAll(async () => {
      for (const table of tables) {
        await store.connected.raw
          .send(new DeleteTableCommand({ TableName: table }))
          .catch(() => undefined);
      }
      await Promise.all(documents.list().map((d) => d.close().catch(() => undefined)));
      documents.$testReset();
    });

    test('[document-t280] ensureIndex creates a global secondary index, fills it with the documents written before and leaves it alone the next time', async () => {
      const col = await collectionOf();
      await col.insert('a', { status: 'open', total: 5 });
      await col.insert('b', { status: 'open', total: 'five' });
      await col.insert('c', { status: 'paid' });
      await col.insert('d', { other: 1 });
      const index = { name: 'ix_status_total', fields: ['status', 'total', 'ignored'] };
      // Not usable before: a scan.
      assert.deepEqual(
        (await readsOf(() => col.find({ where: [eq('status', 'open')] }))).map((r) => r.command),
        ['ScanCommand'],
      );
      await col.ensureIndex(index);
      const described = await store.connected.raw.send(
        new DescribeTableCommand({ TableName: col.table }),
      );
      const made = described.Table?.GlobalSecondaryIndexes?.at(0);
      assert.equal(made?.IndexName, 'ix_status_total');
      assert.equal(made.IndexStatus, 'ACTIVE');
      assert.equal(made.Projection?.ProjectionType, 'ALL');
      assert.deepEqual(
        made.KeySchema?.map((k) => [k.AttributeName, k.KeyType]),
        [
          ['ix.status', 'HASH'],
          ['ix.total', 'RANGE'],
        ],
      );
      assert.deepEqual(await bothOf(col, [eq('status', 'open')], 'ix_status_total'), ['a', 'b']);
      // The second call sends no UpdateTable and fills nothing.
      const raw = vi.spyOn(store.connected.raw, 'send');
      const reads = await readsOf(() => col.ensureIndex(index));
      assert.deepEqual(
        raw.mock.calls.map(([c]) => c.constructor.name),
        ['DescribeTableCommand'],
      );
      assert.deepEqual(reads, []);
      // The marker of the filled indexes is no document.
      assert.equal(await col.count([], { isConsistent: true }), 4);
      assert.equal(await col.count(), 4);
      assert.equal((await col.find()).length, 4);
    });

    test('[document-t281] a Query on the index answers what the scan answers: other types, missing fields, nested paths and booleans', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_owner', fields: ['owner.id'] });
      await col.ensureIndex({ name: 'ix_done', fields: ['done'] });
      await col.ensureIndex({ name: 'ix_n', fields: ['n'] });
      await col.insert('a', { owner: { id: 'u1' }, done: true, n: 1 });
      await col.insert('b', { owner: { id: 'u1' }, done: false, n: '1' });
      await col.insert('c', { owner: { id: 'u2' }, n: 1.5 });
      await col.insert('d', { owner: 'u1', done: 'true', n: -0 });
      await col.insert('e', { n: 0 });
      await col.insert('f', { owner: { id: 'x'.repeat(300) }, n: 1 });
      assert.deepEqual(await bothOf(col, [eq('owner.id', 'u1')], 'ix_owner'), ['a', 'b']);
      assert.deepEqual(await bothOf(col, [eq('owner.id', 'u1'), eq('done', false)], 'ix_done'), [
        'b',
      ]);
      assert.deepEqual(await bothOf(col, [{ path: 'done', op: 'true' }], 'ix_done'), ['a']);
      assert.deepEqual(await bothOf(col, [eq('n', 1)], 'ix_n'), ['a', 'f']);
      assert.deepEqual(await bothOf(col, [eq('n', '1')], 'ix_n'), ['b']);
      assert.deepEqual(await bothOf(col, [eq('n', 0)], 'ix_n'), ['d', 'e']);
      // A text longer than the cut of a key, and one that only shares its first 250 characters.
      assert.deepEqual(await bothOf(col, [eq('owner.id', 'x'.repeat(300))], 'ix_owner'), ['f']);
      assert.deepEqual(await bothOf(col, [eq('owner.id', 'x'.repeat(299))], 'ix_owner'), []);
      // The rest of the conditions is the filter, also what the base checks itself.
      assert.deepEqual(
        await keysOf(col, {
          where: [eq('owner.id', 'u1'), { path: 'done', op: 'not-eq', values: [true] }],
        }),
        ['b'],
      );
      // Documents that lack the key are not in the index: a query that must find them scans.
      const reads = await readsOf(async () => {
        assert.deepEqual(await keysOf(col, { where: [{ path: 'done', op: 'undefined' }] }), [
          'c',
          'e',
          'f',
        ]);
      });
      assert.deepEqual(
        reads.map((r) => r.command),
        ['ScanCommand'],
      );
    });

    test('[document-t282] conditions on the sort key narrow the Query: =, <, <=, >, >=, between and a prefix', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_t_n', fields: ['t', 'n'] });
      await col.ensureIndex({ name: 'ix_t_name', fields: ['t', 'name'] });
      const numbers = [-10, -1.5, 0, 1, 2, 2.5, 10, 100];
      for (const [at, n] of numbers.entries()) {
        await col.insert(`n${String(at)}`, { t: 'x', n });
      }
      await col.insert('s1', { t: 'x', n: '2', name: 'abc' });
      await col.insert('s2', { t: 'x', name: 'abd' });
      await col.insert('s3', { t: 'x', name: 'b' });
      await col.insert('s4', { t: 'x', name: 5 });
      await col.insert('o1', { t: 'y', n: 2, name: 'abc' });
      const t = eq('t', 'x');
      const cases: [DocumentWhere[], string[], string][] = [
        [[{ path: 'n', op: 'eq', values: [2] }], ['n4'], '='],
        [[{ path: 'n', op: 'gt', values: [2] }], ['n5', 'n6', 'n7'], 'BETWEEN'],
        [[{ path: 'n', op: 'gte', values: [2] }], ['n4', 'n5', 'n6', 'n7'], 'BETWEEN'],
        [[{ path: 'n', op: 'lt', values: [0] }], ['n0', 'n1'], 'BETWEEN'],
        [[{ path: 'n', op: 'lte', values: [0] }], ['n0', 'n1', 'n2'], 'BETWEEN'],
        [[{ path: 'n', op: 'between', values: [-1.5, 2] }], ['n1', 'n2', 'n3', 'n4'], 'BETWEEN'],
        [
          [
            { path: 'n', op: 'gt', values: [-10] },
            { path: 'n', op: 'lt', values: [2] },
          ],
          ['n1', 'n2', 'n3'],
          'BETWEEN',
        ],
        [[{ path: 'n', op: 'gte', values: ['2'] }], ['s1'], 'BETWEEN'],
        [[{ path: 'name', op: 'starts', values: ['ab'] }], ['s1', 's2'], 'begins_with'],
        [[{ path: 'name', op: 'gt', values: ['abc'] }], ['s2', 's3'], 'BETWEEN'],
        [[{ path: 'name', op: 'between', values: ['abd', 'b'] }], ['s2', 's3'], 'BETWEEN'],
      ];
      for (const [conditions, expected, operator] of cases) {
        const where = [t, ...conditions];
        const index =
          'path' in (conditions[0] ?? {}) && JSON.stringify(conditions).includes('"name"')
            ? 'ix_t_name'
            : 'ix_t_n';
        assert.deepEqual(await bothOf(col, where, index), expected, JSON.stringify(conditions));
        const [read] = await readsOf(() => col.find({ where }));
        assert.ok(read?.key?.includes(operator), `${String(read?.key)} ${operator}`);
      }
    });

    test('[document-t283] a consistent read never uses an index: it scans the table with ConsistentRead', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_status', fields: ['status'] });
      await col.insert('a', { status: 'open' });
      const where = [eq('status', 'open')];
      const reads = await readsOf(async () => {
        await col.find({ where, isConsistent: true });
        await col.count(where, { isConsistent: true });
        await col.find({ where });
        await col.count(where);
      });
      assert.deepEqual(
        reads.map((r) => [r.command, r.index, r.isConsistent]),
        [
          ['ScanCommand', undefined, true],
          ['ScanCommand', undefined, true],
          ['QueryCommand', 'ix_status', undefined],
          ['QueryCommand', 'ix_status', undefined],
        ],
      );
    });

    test('[document-t284] the window of a Query is cut after the filter, over as many pages as it takes', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_kind', fields: ['kind'] });
      // 30 items of 60 KB under one partition key, 20 of them matching the filter: more than one
      // page of 1 MB (DynamoDB Local measures a page after the filter, DynamoDB before it).
      const pad = 'p'.repeat(60_000);
      for (let at = 0; at < 30; at++) {
        await col.insert(`k${String(at).padStart(2, '0')}`, {
          kind: 'big',
          isLast: at >= 10,
          at,
          pad,
        });
      }
      await col.insert('other', { kind: 'small', isLast: true });
      const where = [eq('kind', 'big'), eq('isLast', true)];
      let all: string[] = [];
      const reads = await readsOf(async () => {
        all = await keysOf(col, { where });
      });
      assert.ok(reads.length > 1, 'more than one page');
      assert.ok(reads.every((r) => r.command === 'QueryCommand' && r.index === 'ix_kind'));
      assert.deepEqual(
        all,
        Array.from({ length: 20 }, (_, at) => `k${String(at + 10)}`),
      );
      // A window: as many documents as asked, whichever page holds them.
      const found = await keysOf(col, { where, select: ['at'], limit: 2, offset: 1 });
      assert.equal(found.length, 2);
      assert.ok(found.every((k) => all.includes(k)));
      assert.equal(await col.count(where), 20);
      assert.equal(await col.count([eq('kind', 'big')]), 30);
      assert.deepEqual(await keysOf(col, { where, limit: 0 }), []);
      assert.deepEqual(await keysOf(col, { where, offset: 20 }), []);
      assert.equal((await keysOf(col, { where, select: ['at'], offset: 18 })).length, 2);
    });

    test('[document-t285] every write keeps the copies of the indexed paths: replace, patch, upsert, remove, a transaction and a counter', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_status', fields: ['status'] });
      await col.ensureIndex({ name: 'ix_value', fields: ['value'] });
      const open = [eq('status', 'open')];
      const paid = [eq('status', 'paid')];
      await col.insert('a', { status: 'open' });
      await col.insert('b', { status: 'open' });
      await col.insert('c', { status: 'open' });
      await col.insert('d', { status: 'open' });
      await col.replace('a', { status: 'paid' });
      await col.patch('b', { set: { status: 'paid' } });
      await col.patch('c', { unset: ['status'] });
      await col.remove('d');
      await col.upsert('e', { status: 'open' });
      assert.deepEqual(await bothOf(col, open, 'ix_status'), ['e']);
      assert.deepEqual(await bothOf(col, paid, 'ix_status'), ['a', 'b']);
      await store.transaction(async (tx) => {
        const e = await tx.get(col, 'e');
        const a = await tx.get(col, 'a');
        assert.ok(e !== undefined && a !== undefined);
        await tx.replace(col, e, { ...e.value, status: 'paid' });
        await tx.insert(col, 'f', { status: 'open' });
        await tx.remove(col, a);
      });
      assert.deepEqual(await bothOf(col, open, 'ix_status'), ['f']);
      assert.deepEqual(await bothOf(col, paid, 'ix_status'), ['b', 'e']);
      // A counter whose value is indexed.
      assert.equal(await col.increment('n', { initial: 5 }), 5);
      assert.deepEqual(
        await Promise.all([col.increment('n'), col.increment('n', { delta: 2 })]).then((r) =>
          r.sort((x, y) => x - y).at(-1),
        ),
        8,
      );
      assert.deepEqual(await bothOf(col, [eq('value', 8)], 'ix_value'), ['n']);
      assert.deepEqual(await bothOf(col, [eq('value', 5)], 'ix_value'), []);
    });

    test('[document-t286] a sorted query and groups read through the index too; the order comes from the base, not from the sort key', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_t_n', fields: ['t', 'n'] });
      await col.insert('a', { t: 'x', n: 3, name: 'b' });
      await col.insert('b', { t: 'x', n: 1, name: 'c' });
      await col.insert('c', { t: 'x', n: 2, name: 'a' });
      await col.insert('d', { t: 'y', n: 0, name: 'a' });
      const where = [eq('t', 'x')];
      const reads = await readsOf(async () => {
        const sorted = await col.find({ where, orderBy: [{ path: 'name', direction: 'desc' }] });
        assert.deepEqual(
          sorted.map((r) => r.key),
          ['b', 'a', 'c'],
        );
        const groups = await col.aggregate({
          where,
          groupBy: [],
          values: [{ as: 'sum', fn: 'sum', path: 'n' }],
        });
        assert.equal(groups.groups[0]?.values['sum'], 6);
      });
      assert.deepEqual(
        reads.map((r) => [r.command, r.index]),
        [
          ['QueryCommand', 'ix_t_n'],
          ['QueryCommand', 'ix_t_n'],
        ],
      );
    });

    test('[document-t287] an index of the same name with another key, and a name or a path DynamoDB cannot take, are developer errors', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_status', fields: ['status'] });
      for (const fields of [['other'], ['status', 'total']]) {
        const error = await testTool.rejectionOf(col.ensureIndex({ name: 'ix_status', fields }));
        assert.equal((error as DeveloperError).code, 'leyyo.document.dynamodb.index-differs');
      }
      await assert.doesNotReject(
        col.ensureIndex({ name: 'ix_status', fields: ['status', 'x'].slice(0, 1) }),
      );
      const refused = [
        { name: 'ix', fields: ['status'] },
        { name: 'ix_long', fields: [`a${'b'.repeat(260)}`] },
      ];
      for (const index of refused) {
        const error = await testTool.rejectionOf(col.ensureIndex(index));
        assert.equal((error as DeveloperError).code, 'leyyo.document.dynamodb.invalid-index');
      }
      // A list index makes nothing, as before.
      await col.ensureIndex({ name: 'ix_tags', fields: ['tags'], isList: true });
      const described = await store.connected.raw.send(
        new DescribeTableCommand({ TableName: col.table }),
      );
      assert.deepEqual(
        described.Table?.GlobalSecondaryIndexes?.map((g) => g.IndexName),
        ['ix_status'],
      );
    });

    test('[document-t288] a provisioned table gives the index its capacity; indexes asked at once are made one after the other; an index made by other code is not used', async () => {
      const col = store.collection(`ix_${run}_${String(++serial)}`);
      tables.add(col.table);
      await store.connected.raw.send(
        new CreateTableCommand({
          TableName: col.table,
          AttributeDefinitions: [
            { AttributeName: 'pk', AttributeType: 'S' },
            { AttributeName: 'cas', AttributeType: 'S' },
          ],
          KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }],
          BillingMode: 'PROVISIONED',
          ProvisionedThroughput: { ReadCapacityUnits: 7, WriteCapacityUnits: 3 },
          GlobalSecondaryIndexes: [
            {
              IndexName: 'foreign',
              KeySchema: [{ AttributeName: 'cas', KeyType: 'HASH' }],
              Projection: { ProjectionType: 'KEYS_ONLY' },
              ProvisionedThroughput: { ReadCapacityUnits: 1, WriteCapacityUnits: 1 },
            },
          ],
        }),
      );
      await col.ensureCollection();
      const names = ['p', 'q', 'r'];
      await Promise.all(
        [...names, ...names].map((f) => col.ensureIndex({ name: `ix_${f}`, fields: [f] })),
      );
      const described = await store.connected.raw.send(
        new DescribeTableCommand({ TableName: col.table }),
      );
      const made = (described.Table?.GlobalSecondaryIndexes ?? []).filter((g) =>
        g.IndexName?.startsWith('ix_'),
      );
      assert.deepEqual(made.map((g) => g.IndexName).sort(), ['ix_p', 'ix_q', 'ix_r']);
      for (const index of made) {
        assert.equal(index.IndexStatus, 'ACTIVE');
        assert.equal(index.ProvisionedThroughput?.ReadCapacityUnits, 7);
        assert.equal(index.ProvisionedThroughput.WriteCapacityUnits, 3);
      }
      await col.insert('a', { p: 1, cas: 'body' });
      assert.deepEqual(await bothOf(col, [eq('p', 1)], 'ix_p'), ['a']);
      const reads = await readsOf(() => col.find({ where: [eq('cas', 'body')] }));
      assert.deepEqual(
        reads.map((r) => r.command),
        ['ScanCommand'],
      );
    });

    test('[document-t289] an index that is not active in time fails with DocumentTimeoutError and is finished by the next call; fillIndexes repairs items written without their copies', async () => {
      const slow = storeOf('slow', { indexWaitMs: 300 });
      await slow.connect();
      const col = slow.collection(`ix_${run}_${String(++serial)}`);
      await col.ensureCollection();
      tables.add(col.table);
      await col.insert('a', { status: 'open' });
      const index = { name: 'ix_status', fields: ['status'] };
      // The index stays CREATING for this store.
      const send = slow.connected.raw.send.bind(slow.connected.raw);
      const creating = async (command: never): Promise<unknown> => {
        const answer: unknown = await send(command);
        const indexes = (
          answer as { Table?: { GlobalSecondaryIndexes?: { IndexStatus?: string }[] } }
        ).Table?.GlobalSecondaryIndexes;
        for (const made of indexes ?? []) {
          made.IndexStatus = 'CREATING';
        }
        return answer;
      };
      const spy = vi.spyOn(slow.connected.raw, 'send').mockImplementation(creating as never);
      const startedAt = Date.now();
      const error = await testTool.rejectionOf(col.ensureIndex(index));
      assert.ok(error instanceof DocumentTimeoutError);
      assert.ok(Date.now() - startedAt < 5000);
      // Created, but not filled: its writers write the copies, its readers still scan.
      const where = [eq('status', 'open')];
      assert.deepEqual(
        (await col.find({ where })).map((r) => r.key),
        ['a'],
      );
      spy.mockRestore();
      slow.indexes.forget(col.table);
      const spied = vi.spyOn(slow.native, 'send');
      await col.find({ where });
      assert.equal(spied.mock.calls.at(-1)?.[0].constructor.name, 'ScanCommand');
      await col.ensureIndex(index);
      await col.find({ where });
      assert.equal(spied.mock.calls.at(-1)?.[0].constructor.name, 'QueryCommand');
      spied.mockRestore();
      // An item written by a process that did not know the index: no copy, so not in the index.
      await slow.native.send(
        new PutCommand({
          TableName: col.table,
          Item: { pk: 'b', v: { status: 'open' }, cas: 'c1' },
        }),
      );
      assert.deepEqual(
        (await col.find({ where })).map((r) => r.key),
        ['a'],
      );
      await col.fillIndexes();
      assert.deepEqual((await col.find({ where })).map((r) => r.key).sort(), ['a', 'b']);
      assert.equal((await col.get('b'))?.cas, 'c1');
      const items = await slow.native.send(new ScanCommand({ TableName: col.table }));
      assert.equal(items.Items?.find((i) => i['pk'] === 'b')?.['ix.status'], 's:open');
    });
  },
  120_000,
);
