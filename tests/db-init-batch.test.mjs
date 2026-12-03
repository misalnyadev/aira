import test from 'node:test';
import assert from 'node:assert/strict';
import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { buildDbInitBatches } from '../src/lib/dbInitBatch.ts';

test('schema batches retain order, boundaries and unparameterized SQL', () => {
  const statements = Array.from({ length: 25 }, (_, i) => sql.raw(`SELECT ${i}`));
  const dialect = new PgDialect();
  const batches = buildDbInitBatches(statements);
  assert.equal(batches.length, 3);
  const queries = batches.map((batch) => dialect.sqlToQuery(batch));
  assert.deepEqual(queries.flatMap((query) => query.sql.split(';\n')), statements.map((_, i) => `SELECT ${i}`));
  assert.ok(queries.every((query) => query.params.length === 0));
  assert.throws(() => buildDbInitBatches(statements, 0));
  assert.deepEqual(buildDbInitBatches([]), []);
});

test('batches run sequentially and stop on failure', async () => {
  const { runDbInitBatches } = await import('../src/lib/dbInitBatch.ts');
  const batches = buildDbInitBatches([sql`SELECT 1`, sql`SELECT 2`, sql`SELECT 3`], 1);
  const seen = [];
  const failure = new Error('failure');
  await assert.rejects(runDbInitBatches(batches, async (batch, index) => {
    seen.push(index);
    assert.equal(batch, batches[index]);
    if (index === 1) throw failure;
  }), (error) => error === failure);
  assert.deepEqual(seen, [0, 1]);
});

test('production schema remains static for PostgreSQL multi-statement execution', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/lib/dbReady.ts', import.meta.url), 'utf8');
  const schema = source.split('const DDL = [')[1]?.split('\n];')[0];
  assert.ok(schema);
  assert.doesNotMatch(schema, /\$\{/);
});
