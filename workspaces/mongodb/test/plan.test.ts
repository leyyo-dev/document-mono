import { afterAll, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testTool } from '@leyyo/core/testing';
import { documentMatcher, documents, type DocumentQuery } from '@leyyo/document';
import { DocumentMongodb, type MongoCollection } from '@leyyo/document-mongodb';
import { vitestKit } from '@leyyo/test/vitest';

// The plans of ordered pages; against the server of DOCUMENT_MONGODB_URL, skipped without it.
const env = testTool.envOf('DOCUMENT_MONGODB');
const url = env['url'];
const database = env['database'] ?? 'leyyo_test';

/** One stage of a winning plan, as `explain` writes it. */
interface PlanStage {
  readonly stage: string;
  readonly direction?: string;
  readonly inputStage?: PlanStage;
  readonly inputStages?: readonly PlanStage[];
}

describe.skipIf(url === undefined)('plans of ordered pages', () => {
  vitestKit.useRealRun({
    package: '@leyyo/document-mongodb',
    target: 'MongoDB 8 (mongo:8)',
    kind: 'container',
  });
  let col: MongoCollection;
  let store: DocumentMongodb | undefined;
  const commands: Record<string, unknown>[] = [];

  beforeAll(async () => {
    store = DocumentMongodb.create('plans')
      .configure({ url: url ?? '', database })
      .native({ monitorCommands: true })
      .attach();
    await store.connect();
    col = store.collection(`plans_${String(process.pid)}_${String(Date.now())}`);
    // 400 of 4 000 documents match, 20 per order value: every page is cut inside the ties.
    await col.native.insertMany(
      Array.from({ length: 4000 }, (_v, i) => ({
        _id: `k${String((i * 7919) % 4000).padStart(5, '0')}`,
        t: i % 10 === 0 ? 'a' : 'b',
        g: i % 200,
      })),
    );
    // The index of the order: its paths, then the key, all ascending.
    await col.native.createIndex({ t: 1, g: 1, _id: 1 }, { name: 'ix_plans_t_g_id' }, undefined);
    store.native.on('commandStarted', (event) => {
      if (event.commandName === 'find') {
        commands.push(event.command);
      }
    });
  }, 120_000);

  afterAll(async () => {
    if (store?.isConnected === true) {
      await col.native.drop().catch(() => undefined);
    }
    await store?.close();
    documents.$testReset();
  });

  // The stages of the plan MongoDB picks for the find the driver sends for a query.
  const planOf = async (query: DocumentQuery): Promise<{ stages: string[]; keys: number }> => {
    commands.length = 0;
    await col.find(query);
    const sent = commands.at(-1) ?? {};
    const find = Object.fromEntries(
      ['find', 'filter', 'sort', 'limit', 'skip', 'projection']
        .filter((name) => sent[name] !== undefined)
        .map((name) => [name, sent[name]]),
    );
    const explained = await col.native.db.command({ explain: find, verbosity: 'executionStats' });
    const stages: string[] = [];
    const walk = (stage: PlanStage | undefined): void => {
      if (stage === undefined) {
        return;
      }
      stages.push(
        stage.direction === undefined ? stage.stage : `${stage.stage} ${stage.direction}`,
      );
      walk(stage.inputStage);
      (stage.inputStages ?? []).forEach(walk);
    };
    walk((explained['queryPlanner'] as { winningPlan: PlanStage }).winningPlan);
    return {
      stages,
      keys: (explained['executionStats'] as { totalKeysExamined: number }).totalKeysExamined,
    };
  };

  test('[document-t334] a descending page reads the ascending index of the order and the key backward, without a sort: by offset and by after', async () => {
    const where = [{ path: 't', op: 'eq', values: ['a'] }] as const;
    const orderBy = [{ path: 'g', direction: 'desc' }] as const;
    const page = await planOf({ where, orderBy, limit: 20, offset: 40 });
    assert.ok(!page.stages.includes('SORT'), page.stages.join(' > '));
    assert.ok(page.stages.includes('IXSCAN backward'), page.stages.join(' > '));
    // The page and what the offset skips, never the 400 that match.
    assert.ok(page.keys <= 61, String(page.keys));
    // The ascending page reads the same index forward.
    const up = await planOf({
      where,
      orderBy: [{ path: 'g', direction: 'asc' }],
      limit: 20,
      offset: 40,
    });
    assert.ok(!up.stages.includes('SORT'), up.stages.join(' > '));
    assert.ok(up.stages.includes('IXSCAN forward'), up.stages.join(' > '));
    // A keyset page from a place inside a run of ties.
    const whole = await col.find({ where, orderBy });
    const place = whole[49];
    assert.ok(place !== undefined);
    const after = documentMatcher.position(place, orderBy);
    const seek = await planOf({ where, orderBy, limit: 20, after });
    assert.ok(!seek.stages.includes('SORT'), seek.stages.join(' > '));
    assert.ok(seek.stages.includes('IXSCAN backward'), seek.stages.join(' > '));
    assert.ok(seek.keys <= 45, String(seek.keys));
    const next = await col.find({ where, orderBy, limit: 20, after });
    assert.deepEqual(
      next.map((r) => r.key),
      whole.slice(50, 70).map((r) => r.key),
    );
  });
});
