import test from 'node:test';
import assert from 'node:assert/strict';
import { providerRequestError } from '../src/lib/providerDiagnostics.ts';

test('provider errors distinguish session, server and malformed response without exposing response body', () => {
  assert.match(providerRequestError(401, undefined, 'Deteksi'), /Sesi/);
  assert.match(providerRequestError(500, undefined, 'Deteksi'), /HTTP 500/);
  assert.match(providerRequestError(200, undefined, 'Deteksi'), /tidak dapat dibaca/);
  assert.equal(providerRequestError(200, 'Kuota tercapai', 'Deteksi'), 'Kuota tercapai');
});
