import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('local gate panel requires explicit inspection and confirmation, never retries ambiguous or stale decisions', async () => {
  const originalFetch = globalThis.fetch;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000/' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, screen, fireEvent, waitFor, cleanup } = await import('@testing-library/react');
  const { LegacyGatePanel } = await import('../src/app/dev/collaboration-queue/legacy-gate-panel.tsx');
  const userId = '11111111-1111-4111-8111-111111111111', gateId = '22222222-2222-4222-8222-222222222222';
  let gate = { gateId, createdAt: '2026-01-01T00:00:00.000Z' }, mode = 'lost', resolution = 'revoked', identity = userId;
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url, init });
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      assert.deepEqual(body, { gateId, expectedUserId: userId, confirmProviderMayStillRun: true });
      if (mode === 'lost') { gate = null; throw new Error('lost after commit'); }
      if (mode === 'stale') return Response.json({}, { status: 409 });
      gate = null; return Response.json({ revoked: true });
    }
    if (url.endsWith('/identity')) return Response.json({ userId: identity });
    if (url.includes('?gateId=')) return Response.json({ resolution });
    return Response.json({ gate, userId });
  };
  const click = (name) => fireEvent.click(screen.getByRole('button', { name }));
  const inspect = async () => { click('Periksa gate penulis lama'); await screen.findByText(/Gate dibuat:/); };
  const confirm = () => fireEvent.click(screen.getByRole('checkbox'));
  try {
    const view = render(React.createElement(LegacyGatePanel, { roomId: 'room/1', key: 'room/1' }));
    assert.match(screen.getByText(/Panggilan provider mungkin/).textContent, /tidak membatalkan/);
    assert.equal(calls.length, 0);
    await inspect();
    assert.equal(calls[0].url, '/api/brainstorm/room%2F1/legacy-writer');
    assert.equal(screen.getByRole('button', { name: 'Cabut gate yang diperiksa' }).disabled, true);
    confirm(); click('Cabut gate yang diperiksa');
    await screen.findByText(/Hasil pencabutan belum pasti/);
    assert.equal(calls.length, 2);
    assert.equal(screen.queryByRole('button', { name: 'Cabut gate yang diperiksa' }), null);
    click('Periksa hasil gate terakhir');
    await screen.findByText(/Pencabutan gate terakhir tercatat/);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].url, `/api/brainstorm/room%2F1/legacy-writer?gateId=${gateId}&expectedUserId=${userId}`);
    resolution = 'unknown'; click('Periksa hasil gate terakhir');
    await screen.findByText(/Tidak adanya catatan bukan bukti kegagalan/);
    resolution = 'finalized'; click('Periksa hasil gate terakhir');
    await screen.findByText(/tidak menjamin semua talent berhasil/);
    resolution = 'active'; click('Periksa hasil gate terakhir');
    await screen.findByText(/Gate terakhir masih aktif/);
    click('Periksa gate penulis lama');
    await screen.findByText(/Tidak ada gate saat pemeriksaan/);
    assert.equal(calls.length, 7);
    gate = { gateId, createdAt: '2026-01-01T00:00:00.000Z' }; mode = 'stale';
    await inspect(); confirm(); click('Cabut gate yang diperiksa');
    await screen.findByText(/Gate sudah berubah/);
    assert.equal(calls.length, 9);
    assert.equal(screen.queryByRole('checkbox'), null);
    await inspect(); confirm();
    view.rerender(React.createElement(LegacyGatePanel, { roomId: 'room-2', key: 'room-2' }));
    assert.equal(screen.queryByRole('checkbox'), null);
    assert.equal(screen.queryByText(/Gate dibuat:/), null);
    assert.equal(screen.queryByRole('button', { name: 'Periksa hasil gate terakhir' }), null);
    assert.equal(calls.length, 10);
    mode = 'success'; await inspect(); confirm(); click('Cabut gate yang diperiksa');
    await screen.findByText(/Gate dicabut/);
    await waitFor(() => assert.equal(screen.queryByRole('checkbox'), null));
    assert.equal(calls.length, 12);
    assert.equal(calls[11].url, '/api/brainstorm/room-2/legacy-writer');
    view.unmount();
    render(React.createElement(LegacyGatePanel, { roomId: 'room-2', key: 'room-2' }));
    click('Ambil ID gate tersimpan');
    await screen.findByText(/ID gate tersimpan ditemukan/);
    click('Periksa hasil gate terakhir');
    await screen.findByText(/Gate terakhir masih aktif/);
    assert.equal(calls.filter(call => call.init.method === 'POST').length, 3);
    assert.equal(calls.at(-1).url, `/api/brainstorm/room-2/legacy-writer?gateId=${gateId}&expectedUserId=${userId}`);
    identity = '33333333-3333-4333-8333-333333333333';
    view.unmount(); cleanup();
    render(React.createElement(LegacyGatePanel, { roomId: 'room-2' }));
    click('Ambil ID gate tersimpan');
    await screen.findByText(/Tidak ada ID gate tersimpan/);
    assert.equal(screen.queryByRole('button', { name: 'Periksa hasil gate terakhir' }), null);
    gate = { gateId, createdAt: '2026-01-01T00:00:00.000Z' };
    await inspect(); confirm();
    const originalSet = dom.window.Storage.prototype.setItem;
    dom.window.Storage.prototype.setItem = () => { throw new Error('storage blocked'); };
    try {
      click('Cabut gate yang diperiksa');
      await screen.findByText(/Pencabutan tidak dikirim/);
      assert.equal(calls.filter(call => call.init.method === 'POST').length, 3);
    } finally { dom.window.Storage.prototype.setItem = originalSet; }
  } finally {
    cleanup(); dom.window.close(); globalThis.fetch = originalFetch;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
  }
});
