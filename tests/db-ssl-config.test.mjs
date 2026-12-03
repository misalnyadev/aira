import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { defaultSslConfig, explicitPgSslMode, needsSsl, isLocalHost } from '../src/db/sslConfig.ts';

test('legacy modes retain pg 8 TLS semantics without changing URL credentials or other options', () => {
  for (const mode of ['prefer', 'require', 'verify-ca']) {
    const url = `postgresql://user:p%40ss@db.example.com/db?application_name=x%20y&sslmode=${mode}&connect_timeout=10`;
    const normalized = explicitPgSslMode(url);
    assert.equal(normalized, url.replace(`sslmode=${mode}`, 'sslmode=verify-full'));
    const before = new pg.Client({ connectionString: url }).connectionParameters.ssl;
    const after = new pg.Client({ connectionString: normalized }).connectionParameters.ssl;
    assert.deepEqual(after, before);
    assert.notEqual(after.rejectUnauthorized, false);
  }
});

test('does not alter explicit or ambiguous connection settings', () => {
  for (const query of ['sslmode=verify-full', 'sslmode=disable', 'sslmode=require&uselibpqcompat=true', 'sslmode=require&uselibpqcompat=false', 'sslmode=require&sslmode=prefer', 'sslmode=%72equire', 'ssl=true', '']) {
    const url = `postgres://user:pass@host/db?${query}`;
    assert.equal(explicitPgSslMode(url), url);
  }
  assert.equal(explicitPgSslMode('postgres://user:pass@host/db'), 'postgres://user:pass@host/db');
});

test('cloud SSL fallback verifies certificates and local detection remains unchanged', () => {
  const url = 'postgres://user:pass@sample.neon.tech/db';
  assert.equal(needsSsl(url), true);
  assert.equal(isLocalHost(url), false);
  assert.equal(isLocalHost('postgres://user:pass@localhost:5432/db'), true);
  const client = new pg.Client({ connectionString: url, ssl: defaultSslConfig(url) });
  assert.equal(client.connectionParameters.ssl.rejectUnauthorized, true);
  assert.equal(defaultSslConfig('postgres://user:pass@localhost:5432/db'), undefined);
});
