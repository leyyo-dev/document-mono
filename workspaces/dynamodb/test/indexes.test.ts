import { afterAll, afterEach, beforeAll, describe, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import type { DeveloperError } from '@leyyo/core';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  UpdateTableCommand,
} from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  DocumentQuotaError,
  DocumentTimeoutError,
  documents,
  type DocumentQuery,
  type DocumentWhere,
} from '@leyyo/document';
import { DocumentDynamodb, type DynamoCollection } from '@leyyo/document-dynamodb';
import { vitestKit } from '@leyyo/test/vitest';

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
    vitestKit.useRealRun({
      package: '@leyyo/document-dynamodb',
      target: 'DynamoDB Local (amazon/dynamodb-local:latest)',
      kind: 'emulator',
    });
    let store: DocumentDynamodb;
    const tables = new Set<string>();
    let serial = 0;

    // A new index settles for indexRefreshMs and the allowance of a write (at least 100 ms)
    // before it is filled: 120 ms here, a minute and 5 s by default.
    const storeOf = (
      name: string,
      options: {
        indexWaitMs?: number;
        indexRefreshMs?: number;
        indexFillSegmentCount?: number;
      } = {},
    ): DocumentDynamodb =>
      DocumentDynamodb.create(name)
        .configure({
          endpoint: endpoint ?? '',
          region: 'local',
          tablePrefix: 'leyyo_test_',
          indexRefreshMs: 20,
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

    /** The item of a document as the table holds it. */
    const itemOf = async (
      col: DynamoCollection,
      key: string,
    ): Promise<Record<string, unknown> | undefined> =>
      (await store.native.send(new GetCommand({ TableName: col.table, Key: { pk: key } }))).Item;

    /** A collection of another store on a table that exists. */
    const sameOf = (other: DocumentDynamodb, col: DynamoCollection): DynamoCollection =>
      other.collection(col.name);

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
      assert.deepEqual(
        await bothOf(col, [eq('status', 'open'), eq('total', 5)], 'ix_status_total'),
        ['a'],
      );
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

    test('[document-t374] a document without a value at the sort key of an index is found: such an index serves only a condition that narrows its sort key', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_t_n', fields: ['t', 'n'] });
      await col.insert('a', { t: 'x', n: 1 });
      await col.insert('b', { t: 'x' });
      await col.insert('c', { t: 'x', n: null });
      const reads = await readsOf(async () => {
        const keys = (await col.find({ where: [eq('t', 'x')] })).map((r) => r.key);
        assert.deepEqual(keys.sort(), ['a', 'b', 'c']);
        assert.equal(await col.count([eq('t', 'x')]), 3);
        assert.equal(await col.count([eq('t', 'x'), eq('n', 1)]), 1);
      });
      assert.deepEqual(
        reads.map((r) => [r.command, r.index]),
        [
          ['ScanCommand', undefined],
          ['ScanCommand', undefined],
          ['QueryCommand', 'ix_t_n'],
        ],
      );
    });

    test('[document-t286] a sorted query and groups read through the index too; the order comes from the base, not from the sort key', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_t_n', fields: ['t', 'n'] });
      await col.insert('a', { t: 'x', n: 3, name: 'b' });
      await col.insert('b', { t: 'x', n: 1, name: 'c' });
      await col.insert('c', { t: 'x', n: 2, name: 'a' });
      await col.insert('d', { t: 'y', n: 0, name: 'a' });
      const where = [eq('t', 'x'), { path: 'n', op: 'gte', values: [0] }] as const;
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
      // Each call goes on from where the index is; a busy DynamoDB Local may need the 300 ms
      // more than once.
      for (let attempt = 1; ; attempt++) {
        const failure: unknown = await col.ensureIndex(index).then(
          () => undefined,
          (e: unknown) => e,
        );
        if (failure === undefined) {
          break;
        }
        assert.ok(failure instanceof DocumentTimeoutError && attempt < 20);
      }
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

    test('[document-t293] a new index settles before it is filled: ensureIndex takes at least settleMs, readers scan until it is ready, and a write without copies that lands meanwhile is in the index', async () => {
      const slow = storeOf('settle', { indexRefreshMs: 400 });
      await slow.connect();
      assert.equal(slow.indexes.settleMs, 800);
      const col = sameOf(slow, await collectionOf());
      await col.insert('a', { status: 'open' });
      const where = [eq('status', 'open')];
      const startedAt = performance.now();
      const ensured = col.ensureIndex({ name: 'ix_status', fields: ['status'] });
      await sleep(300);
      // It exists by now, and is not ready: writers copy its path, no reader uses it.
      slow.indexes.forget(col.table);
      assert.deepEqual((await slow.indexes.of(col.table)).usable, []);
      assert.deepEqual((await slow.indexes.of(col.table)).paths, ['status']);
      // What a writer that has not read the indexes again still writes.
      await slow.native.send(
        new PutCommand({
          TableName: col.table,
          Item: { pk: 'b', v: { status: 'open' }, cas: 'c1' },
        }),
      );
      await ensured;
      assert.ok(performance.now() - startedAt >= 800, String(performance.now() - startedAt));
      const spied = vi.spyOn(slow.native, 'send');
      assert.deepEqual((await col.find({ where })).map((r) => r.key).sort(), ['a', 'b']);
      assert.equal(spied.mock.calls.at(-1)?.[0].constructor.name, 'QueryCommand');
      // The next call finds it ready and waits for nothing.
      const again = performance.now();
      await col.ensureIndex({ name: 'ix_status', fields: ['status'] });
      assert.ok(performance.now() - again < 400);
    });

    test('[document-t294] a store that was writing when another one created an index: what it writes before it reads the indexes again is in the index when readers use it', async () => {
      const writer = storeOf('stale-writer', { indexRefreshMs: 1000 });
      const creator = storeOf('creator', { indexRefreshMs: 1000 });
      await writer.connect();
      await creator.connect();
      const base = await collectionOf();
      const written = sameOf(writer, base);
      const created = sameOf(creator, base);
      // The writer reads the indexes of the table now: none.
      await written.insert('w0', { status: 'open' });
      const ensured = created.ensureIndex({ name: 'ix_status', fields: ['status'] });
      const spied = vi.spyOn(writer.connected.raw, 'send');
      // Written on its old state, without copies, long after DynamoDB Local made the index
      // active: a fill right after that would have missed them.
      await sleep(700);
      await written.insert('w1', { status: 'open' });
      await written.upsert('w2', { status: 'open' });
      await written.replace('w0', { status: 'open', n: 1 });
      assert.equal(spied.mock.calls.length, 0, 'the writer has not read the indexes again');
      assert.equal((await itemOf(base, 'w1'))?.['ix.status'], undefined);
      await ensured;
      // By now the writer's state is too old: it reads the indexes and writes the copies itself.
      await written.insert('w3', { status: 'open' });
      assert.equal((await itemOf(base, 'w3'))?.['ix.status'], 's:open');
      for (const key of ['w0', 'w1', 'w2']) {
        assert.equal((await itemOf(base, key))?.['ix.status'], 's:open', key);
      }
      const reads = vi.spyOn(creator.native, 'send');
      assert.deepEqual(
        (await created.find({ where: [eq('status', 'open')] })).map((r) => r.key).sort(),
        ['w0', 'w1', 'w2', 'w3'],
      );
      assert.equal(reads.mock.calls.at(-1)?.[0].constructor.name, 'QueryCommand');
    });

    test('[document-t295] a write that outlives settleMs writes its copies again itself: an insert, a transaction and a counter held back while their indexes were made, filled and marked ready', async () => {
      const writer = storeOf('late-writer', { indexRefreshMs: 100 });
      await writer.connect();
      const base = await collectionOf();
      const written = sameOf(writer, base);
      await written.insert('seed', { status: 'paid' });
      await written.insert('n', { value: 1 });
      // The writes of the writer wait at the door of DynamoDB until the gate opens.
      let open = (): void => undefined;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      const send = writer.native.send.bind(writer.native);
      const held = ['PutCommand', 'TransactWriteCommand', 'UpdateCommand'];
      vi.spyOn(writer.native, 'send').mockImplementation((async (command: never) => {
        if (held.includes((command as { constructor: { name: string } }).constructor.name)) {
          await gate;
        }
        return send(command);
      }) as never);
      const writes = [
        written.insert('a', { status: 'open' }),
        writer.transaction(async (tx) => {
          await tx.insert(written, 'b', { status: 'open' });
          await tx.insert(written, 'c', { status: 'open' });
        }),
        written.increment('n', { delta: 4 }),
      ];
      await sleep(50);
      await base.ensureIndex({ name: 'ix_status', fields: ['status'] });
      await base.ensureIndex({ name: 'ix_value', fields: ['value'] });
      await sleep(writer.indexes.settleMs);
      assert.equal(await itemOf(base, 'a'), undefined);
      open();
      await Promise.all(writes);
      for (const key of ['a', 'b', 'c']) {
        assert.equal((await itemOf(base, key))?.['ix.status'], 's:open', key);
      }
      assert.deepEqual(await bothOf(base, [eq('status', 'open')], 'ix_status'), ['a', 'b', 'c']);
      assert.deepEqual(await bothOf(base, [eq('value', 5)], 'ix_value'), ['n']);
      assert.deepEqual(await bothOf(base, [eq('value', 1)], 'ix_value'), []);
    });

    test('[document-t297] a fill scans the table in indexFillSegmentCount segments at once and writes only the items whose copies differ, under their CAS', async () => {
      const wide = storeOf('wide', { indexFillSegmentCount: 4 });
      await wide.connect();
      const col = sameOf(wide, await collectionOf());
      await col.ensureIndex({ name: 'ix_kind', fields: ['kind'] });
      const total = 240;
      const bare = 90;
      // 150 documents written with their copies, 90 without, and 10 of the first with a wrong one.
      for (let at = 0; at < total; at += 20) {
        await Promise.all(
          Array.from({ length: 20 }, (_, i) => at + i).map((n) =>
            n < bare
              ? wide.native.send(
                  new PutCommand({
                    TableName: col.table,
                    Item: { pk: `k${String(n)}`, v: { kind: 'x', n }, cas: `c${String(n)}` },
                  }),
                )
              : n < bare + 10
                ? wide.native.send(
                    new PutCommand({
                      TableName: col.table,
                      Item: {
                        pk: `k${String(n)}`,
                        v: { kind: 'x', n },
                        cas: `c${String(n)}`,
                        'ix.kind': 's:old',
                        'ix.gone': 's:left',
                      },
                    }),
                  )
                : col.insert(`k${String(n)}`, { kind: 'x', n }),
          ),
        );
      }
      const send = wide.native.send.bind(wide.native);
      let under = 0;
      let most = 0;
      const spy = vi.spyOn(wide.native, 'send').mockImplementation((async (command: never) => {
        most = Math.max(most, ++under);
        try {
          return await send(command);
        } finally {
          under--;
        }
      }) as never);
      await col.fillIndexes();
      const sent = spy.mock.calls.map(
        ([c]) => c as { constructor: { name: string }; input: object },
      );
      spy.mockRestore();
      const scans = sent
        .filter((c) => c.constructor.name === 'ScanCommand')
        .map(
          (c) => c.input as { Segment?: number; TotalSegments?: number; ConsistentRead?: boolean },
        );
      assert.deepEqual([...new Set(scans.map((s) => s.Segment))].sort(), [0, 1, 2, 3]);
      assert.ok(scans.every((s) => s.TotalSegments === 4 && s.ConsistentRead === true));
      const updates = sent.filter((c) => c.constructor.name === 'UpdateCommand');
      assert.equal(updates.length, bare + 10);
      assert.ok(
        updates.every(
          (u) => (u.input as { ConditionExpression?: string }).ConditionExpression === 'cas = :cas',
        ),
      );
      assert.ok(most > 1 && most <= 4, `at most 4 requests at once, saw ${String(most)}`);
      assert.equal(await col.count([eq('kind', 'x')]), total);
      assert.equal((await col.find({ where: [eq('kind', 'x')] })).length, total);
      const fixed = await itemOf(col, `k${String(bare)}`);
      assert.equal(fixed?.['ix.kind'], 's:x');
      assert.equal(fixed['ix.gone'], undefined);
      assert.equal(fixed['cas'], `c${String(bare)}`);
      // A second fill reads everything and writes nothing.
      const second = vi.spyOn(wide.native, 'send');
      await col.fillIndexes();
      assert.equal(
        second.mock.calls.filter(([c]) => c.constructor.name === 'UpdateCommand').length,
        0,
      );
    });

    test('[document-t298] a fill never overwrites a concurrent write: an item replaced between the scan and its update is read again and keeps the new body with its copy', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_status', fields: ['status'] });
      await store.native.send(
        new PutCommand({
          TableName: col.table,
          Item: { pk: 'a', v: { status: 'open' }, cas: 'c1' },
        }),
      );
      const send = store.native.send.bind(store.native);
      let isFirst = true;
      const spy = vi.spyOn(store.native, 'send').mockImplementation((async (command: never) => {
        if (
          (command as { constructor: { name: string } }).constructor.name === 'UpdateCommand' &&
          isFirst
        ) {
          isFirst = false;
          // Another writer that does not know the index gets in first.
          await send(
            new PutCommand({
              TableName: col.table,
              Item: { pk: 'a', v: { status: 'paid' }, cas: 'c2' },
            }) as never,
          );
        }
        return send(command);
      }) as never);
      await col.fillIndexes();
      const updates = spy.mock.calls.filter(([c]) => c.constructor.name === 'UpdateCommand');
      spy.mockRestore();
      assert.equal(updates.length, 2);
      const item = await itemOf(col, 'a');
      assert.deepEqual(item?.['v'], { status: 'paid' });
      assert.equal(item['cas'], 'c2');
      assert.equal(item['ix.status'], 's:paid');
      assert.deepEqual(await bothOf(col, [eq('status', 'paid')], 'ix_status'), ['a']);
      assert.deepEqual(await bothOf(col, [eq('status', 'open')], 'ix_status'), []);
    });

    test('[document-t299] an indexFillSegmentCount that is no whole number from 1 to 64 is a developer error of ensureIndex and fillIndexes, before anything is created', async () => {
      const base = await collectionOf();
      for (const [at, count] of [0, 65, 1.5].entries()) {
        const wrong = storeOf(`segments-${String(at)}`, { indexFillSegmentCount: count });
        await wrong.connect();
        const col = sameOf(wrong, base);
        for (const call of [
          () => col.ensureIndex({ name: 'ix_status', fields: ['status'] }),
          () => col.fillIndexes(),
        ]) {
          const error = await testTool.rejectionOf(call());
          assert.equal(
            (error as DeveloperError).code,
            'leyyo.document.dynamodb.invalid-fill-segments',
          );
        }
      }
      const described = await store.connected.raw.send(
        new DescribeTableCommand({ TableName: base.table }),
      );
      assert.equal(described.Table?.GlobalSecondaryIndexes, undefined);
    });

    test('[document-t300] a fill that fails in one segment fails ensureIndex and leaves the index unready; the next call fills and marks it; indexWaitMs 0 waits without a limit', async () => {
      const patient = storeOf('patient', { indexWaitMs: 0, indexFillSegmentCount: 3 });
      await patient.connect();
      const col = sameOf(patient, await collectionOf());
      for (let at = 0; at < 30; at++) {
        await col.insert(`k${String(at)}`, { status: 'open' });
      }
      const index = { name: 'ix_status', fields: ['status'] };
      // The index stays CREATING for the first three looks: longer than any wait of zero.
      const raw = patient.connected.raw.send.bind(patient.connected.raw);
      let looks = 0;
      vi.spyOn(patient.connected.raw, 'send').mockImplementation((async (command: never) => {
        const answer: unknown = await raw(command);
        const made = (answer as { Table?: { GlobalSecondaryIndexes?: { IndexStatus?: string }[] } })
          .Table?.GlobalSecondaryIndexes;
        if (made !== undefined && ++looks <= 3) {
          for (const one of made) {
            one.IndexStatus = 'CREATING';
          }
        }
        return answer;
      }) as never);
      const send = patient.native.send.bind(patient.native);
      let updates = 0;
      const spy = vi.spyOn(patient.native, 'send').mockImplementation((async (command: never) => {
        if (
          (command as { constructor: { name: string } }).constructor.name === 'UpdateCommand' &&
          ++updates === 4
        ) {
          throw Object.assign(new Error('throttled'), {
            name: 'ProvisionedThroughputExceededException',
          });
        }
        return send(command);
      }) as never);
      const error = await testTool.rejectionOf(col.ensureIndex(index));
      assert.ok(error instanceof DocumentQuotaError, String(error));
      assert.ok(looks > 3);
      // The other segments stopped: far fewer updates than documents.
      assert.ok(updates < 30, String(updates));
      spy.mockRestore();
      patient.indexes.forget(col.table);
      assert.deepEqual((await patient.indexes.of(col.table)).usable, []);
      await col.ensureIndex(index);
      assert.deepEqual(
        (await patient.indexes.of(col.table)).usable.map((u) => u.name),
        ['ix_status'],
      );
      assert.equal(await col.count([eq('status', 'open')]), 30);
    });

    /** The requests of a store that say what `ensureIndex` did, on the monotonic clock. */
    const watchOf = (
      watched: DocumentDynamodb,
      beforeScan: (scan: number) => Promise<void> = () => Promise.resolve(),
    ): {
      readonly seen: Map<string, number>;
      readonly scans: number[];
      readonly marks: { readonly at: number; readonly names: string[] }[];
    } => {
      const seen = new Map<string, number>();
      const scans: number[] = [];
      const marks: { at: number; names: string[] }[] = [];
      const raw = watched.connected.raw.send.bind(watched.connected.raw);
      vi.spyOn(watched.connected.raw, 'send').mockImplementation((async (command: never) => {
        const answer: unknown = await raw(command);
        const described = (
          answer as { Table?: { GlobalSecondaryIndexes?: { IndexName?: string }[] } }
        ).Table;
        for (const made of described?.GlobalSecondaryIndexes ?? []) {
          const name = made.IndexName ?? '';
          seen.set(name, seen.get(name) ?? performance.now());
        }
        return answer;
      }) as never);
      const send = watched.native.send.bind(watched.native);
      vi.spyOn(watched.native, 'send').mockImplementation((async (command: never) => {
        const { constructor, input } = command as {
          constructor: { name: string };
          input: {
            Segment?: number;
            ExclusiveStartKey?: unknown;
            ExpressionAttributeValues?: Record<string, unknown>;
          };
        };
        if (constructor.name === 'ScanCommand' && input.Segment === 0) {
          scans.push(performance.now());
          await beforeScan(scans.length);
        }
        const names = input.ExpressionAttributeValues?.[':n'];
        if (names instanceof Set) {
          marks.push({ at: performance.now(), names: [...(names as Set<string>)].sort() });
        }
        return send(command);
      }) as never);
      return { seen, scans, marks };
    };

    test('[document-t340] indexes asked at once settle side by side and one scan fills all that have settled, each only after its own settle time; one that settles during a scan waits for the next', async () => {
      const writer = storeOf('overlap-writer', { indexRefreshMs: 2500 });
      const creator = storeOf('overlap', { indexRefreshMs: 2500, indexFillSegmentCount: 1 });
      await writer.connect();
      await creator.connect();
      const base = await collectionOf();
      const written = sameOf(writer, base);
      const created = sameOf(creator, base);
      const settleMs = creator.indexes.settleMs;
      // The writer reads the indexes of the table now: none, for the next 2500 ms.
      await written.insert('w0', { a: 1, b: 1, c: 1, d: 1, e: 1 });
      let late: Promise<void> | undefined;
      // The first scan is held until the other three have settled; `e` is made meanwhile.
      const watch = watchOf(creator, async (scan) => {
        if (scan === 1) {
          late = created.ensureIndex({ name: 'ix_e', fields: ['e'] });
          await sleep((watch.seen.get('ix_d') ?? Infinity) + settleMs + 200 - performance.now());
        }
      });
      const startedAt = performance.now();
      const ensured = Promise.all(
        ['a', 'b', 'c', 'd'].map((f) => created.ensureIndex({ name: `ix_${f}`, fields: [f] })),
      );
      // Written on the old state while the indexes come and settle: without a copy.
      await sleep(1000);
      await written.insert('w1', { a: 1, b: 1, c: 1, d: 1, e: 1 });
      assert.equal((await itemOf(base, 'w1'))?.['ix.a'], undefined);
      // All four exist before the first has settled.
      await sleep(startedAt + 4500 - performance.now());
      assert.deepEqual([...watch.seen.keys()].sort(), ['ix_a', 'ix_b', 'ix_c', 'ix_d']);
      assert.equal(watch.scans.length, 0);
      await ensured;
      const tookMs = performance.now() - startedAt;
      assert.ok(tookMs < 2 * settleMs, `four settle waits overlap: ${String(tookMs)}`);
      await late;
      // Every index was marked by a scan that began after its own settle time.
      assert.equal(watch.marks.length, watch.scans.length);
      for (const [at, mark] of watch.marks.entries()) {
        for (const name of mark.names) {
          const settledMs = (watch.scans[at] ?? 0) - (watch.seen.get(name) ?? Infinity);
          // The watch sees the answer a moment before the driver does.
          assert.ok(settledMs >= settleMs - 1, `${name} settled ${String(settledMs)}`);
        }
      }
      assert.deepEqual(watch.marks.flatMap((m) => m.names).sort(), [
        'ix_a',
        'ix_b',
        'ix_c',
        'ix_d',
        'ix_e',
      ]);
      // The held scan took what had settled when it began, the second the rest, the last `ix_e`.
      assert.equal(watch.scans.length, 3, JSON.stringify(watch.marks));
      assert.deepEqual(watch.marks.at(-1)?.names, ['ix_e']);
      vi.restoreAllMocks();
      for (const f of ['a', 'b', 'c', 'd', 'e']) {
        assert.deepEqual(await keysOf(created, { where: [eq(f, 1)] }), ['w0', 'w1'], f);
      }
      const reads = await readsOf(() => base.find({ where: [eq('e', 1)] }));
      assert.equal(reads.length, 1);
    });

    test('[document-t352] ensureCollection creates the indexes it is given with the table, and ensureIndexes makes them ready; one DynamoDB does not take is left to ensureIndex, a wrong one is refused before anything is sent', async () => {
      const col = store.collection(`ix_${run}_${String(++serial)}`);
      const indexes = [
        { name: 'ix_status', fields: ['status'] },
        { name: 'ix_status_total', fields: ['status', 'total', 'at'] },
        { name: 'ix_tags', fields: ['tags'], isList: true },
        { name: 'ix_long', fields: ['p'.repeat(300)] },
      ];
      await assert.rejects(
        col.ensureCollection([{ name: 'ix wrong', fields: ['a'] }]),
        (e: DeveloperError) => e.message.includes('ix wrong'),
      );
      await col.ensureCollection(indexes);
      tables.add(col.table);
      const { raw } = store.connected;
      const described = await raw.send(new DescribeTableCommand({ TableName: col.table }));
      assert.deepEqual(described.Table?.GlobalSecondaryIndexes?.map((g) => g.IndexName).sort(), [
        'ix_status',
        'ix_status_total',
      ]);
      await col.insert('a', { status: 'open', total: 3 });
      const where: DocumentWhere[] = [{ path: 'status', op: 'eq', values: ['open'] }];
      // Not ready before `ensureIndex`: a writer may not know it yet.
      const before = await readsOf(() => col.find({ where }));
      assert.deepEqual(
        before.map((r) => r.command),
        ['ScanCommand'],
      );
      const spied = vi.spyOn(raw, 'send');
      await col.ensureIndexes(indexes.slice(0, 3));
      assert.equal(
        spied.mock.calls.some(([c]) => c.constructor.name === 'UpdateTableCommand'),
        false,
      );
      vi.restoreAllMocks();
      assert.deepEqual(await bothOf(col, where, 'ix_status'), ['a']);
      // The table exists: nothing of it changes.
      await col.ensureCollection([{ name: 'ix_other', fields: ['other'] }]);
      const after = await raw.send(new DescribeTableCommand({ TableName: col.table }));
      assert.equal(after.Table?.GlobalSecondaryIndexes?.length, 2);
    });

    test('[document-t353] an index deleted by hand and made again is not used before it is filled', async () => {
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_status', fields: ['status'] });
      const { raw } = store.connected;
      await raw.send(
        new UpdateTableCommand({
          TableName: col.table,
          GlobalSecondaryIndexUpdates: [{ Delete: { IndexName: 'ix_status' } }],
        }),
      );
      for (;;) {
        const { Table } = await raw.send(new DescribeTableCommand({ TableName: col.table }));
        if ((Table?.GlobalSecondaryIndexes ?? []).length === 0) {
          break;
        }
        await sleep(50);
      }
      // A document of a writer that knows no index: it has no copy.
      await store.native.send(
        new PutCommand({
          TableName: col.table,
          Item: { pk: 'a', v: { status: 'open' }, cas: 'c' },
        }),
      );
      const other = storeOf('settling', { indexRefreshMs: 400 });
      await other.connect();
      const made = other
        .collection(col.name)
        .ensureIndex({ name: 'ix_status', fields: ['status'] });
      const where: DocumentWhere[] = [{ path: 'status', op: 'eq', values: ['open'] }];
      const state = { isMade: false };
      void made.finally(() => {
        state.isMade = true;
      });
      while (!state.isMade) {
        assert.deepEqual(await keysOf(col, { where }), ['a']);
        await sleep(20);
      }
      await made;
      await other.close();
      assert.deepEqual(await bothOf(col, where, 'ix_status'), ['a']);
    });

    test('[document-t341] what another process knew or left behind never costs a document: a writer that saw no table yet, a fill that began before an index existed, and a process that ended between the creation and the fill; of indexes asked at once the others finish when one fails', async () => {
      const writer = storeOf('no-table-writer', { indexRefreshMs: 1000 });
      const creator = storeOf('new-table', { indexRefreshMs: 1000 });
      await writer.connect();
      await creator.connect();
      const created = creator.collection(`ix_${run}_${String(++serial)}`);
      const written = sameOf(writer, created);
      // The writer runs already and looks for the table before anybody made it.
      await assert.rejects(written.insert('w0', { status: 'open' }));
      await created.ensureCollection();
      tables.add(created.table);
      const ensured = created.ensureIndex({ name: 'ix_status', fields: ['status'] });
      await sleep(500);
      await written.insert('w1', { status: 'open' });
      // Why an empty table made by this very run settles too: the document has no copy.
      assert.equal((await itemOf(created, 'w1'))?.['ix.status'], undefined);
      await ensured;
      const where = [eq('status', 'open')];
      const spied = vi.spyOn(creator.native, 'send');
      assert.deepEqual(await keysOf(created, { where }), ['w1']);
      assert.equal(spied.mock.calls.at(-1)?.[0].constructor.name, 'QueryCommand');
      vi.restoreAllMocks();

      // A long fill of another process: its scan reaches the document after the index was made.
      const filler = storeOf('filler', { indexRefreshMs: 100, indexFillSegmentCount: 1 });
      await filler.connect();
      const col = await collectionOf();
      await col.ensureIndex({ name: 'ix_kind', fields: ['kind'] });
      watchOf(filler, async () => {
        await col.ensureIndex({ name: 'ix_status', fields: ['status'] });
        await col.insert('d', { kind: 'x', status: 'open' });
      });
      await sameOf(filler, col).fillIndexes();
      assert.equal((await itemOf(col, 'd'))?.['ix.status'], 's:open');
      assert.deepEqual(await bothOf(col, where, 'ix_status'), ['d']);

      // Another process ends between the creation and the fill; and of indexes asked at once the
      // others finish when one fails.
      const left = await collectionOf();
      await left.insert('a', { p: 1, q: 1, r: 1 });
      await left.ensureIndex({ name: 'ix_q', fields: ['q'] });
      const results = await Promise.allSettled([
        left.ensureIndex({ name: 'ix_p', fields: ['p'] }),
        left.ensureIndex({ name: 'ix_q', fields: ['other'] }),
        left.ensureIndex({ name: 'ix_r', fields: ['r'] }),
      ]);
      assert.deepEqual(
        results.map((r) => r.status),
        ['fulfilled', 'rejected', 'fulfilled'],
      );
      assert.deepEqual(await bothOf(left, [eq('r', 1)], 'ix_r'), ['a']);

      // The process ends between the creation and the fill: its scans never answer.
      const ended = storeOf('ended', { indexRefreshMs: 20 });
      await ended.connect();
      const watch = watchOf(ended, () =>
        Promise.reject(Object.assign(new Error('gone'), { name: 'InternalServerError' })),
      );
      const names = ['s', 't'];
      const failed = await Promise.allSettled(
        names.map((f) => sameOf(ended, left).ensureIndex({ name: `ix_${f}`, fields: [f] })),
      );
      assert.ok(failed.every((r) => r.status === 'rejected'));
      assert.deepEqual(watch.marks, []);
      // A document of a writer that knew neither index, on the tables as the process left them.
      await store.native.send(
        new PutCommand({
          TableName: left.table,
          Item: { pk: 'b', v: { s: 1, t: 1 }, cas: 'c1' },
        }),
      );
      const next = storeOf('next', { indexRefreshMs: 300 });
      await next.connect();
      assert.deepEqual((await next.indexes.of(left.table)).usable.map((u) => u.name).sort(), [
        'ix_p',
        'ix_q',
        'ix_r',
      ]);
      const updates = vi.spyOn(next.connected.raw, 'send');
      const startedAt = performance.now();
      await Promise.all(
        names.map((f) => sameOf(next, left).ensureIndex({ name: `ix_${f}`, fields: [f] })),
      );
      // Its own settle time: it cannot know when the other process made them.
      const tookMs = performance.now() - startedAt;
      assert.ok(tookMs >= next.indexes.settleMs - 1, String(tookMs));
      assert.ok(updates.mock.calls.every(([c]) => c.constructor.name === 'DescribeTableCommand'));
      store.indexes.forget(left.table);
      assert.deepEqual(await bothOf(left, [eq('s', 1)], 'ix_s'), ['b']);
      assert.deepEqual(await bothOf(left, [eq('t', 1)], 'ix_t'), ['b']);
    });
  },
  120_000,
);
