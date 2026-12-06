import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('unreadable or malformed queue ID never becomes an empty queue after inspection', async () => {
  const oldFetch = globalThis.fetch, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup, act } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  const user = '11111111-1111-4111-8111-111111111111'; let posts = 0;
  globalThis.fetch = async (path, init = {}) => {
    if (init.method === 'POST') { posts++; throw new Error('unexpected write'); }
    if (path.endsWith('/identity')) return Response.json({ userId: user });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'room-1', title: 'Ruang dummy', members: [] }] });
    if (path.endsWith('/queue')) return Response.json({ queue: null });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    throw new Error(`unexpected ${path}`);
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  try {
    for (const value of ['', 'not-a-uuid', 'unreadable']) {
      dom.window.sessionStorage.clear();
      if (value !== 'unreadable') dom.window.sessionStorage.setItem('local-queue-job:room-1', value);
      const storage = dom.window.Storage.prototype, originalGet = storage.getItem;
      if (value === 'unreadable') storage.getItem = function(key) { if (key === 'local-queue-job:room-1') throw new Error('unavailable'); return originalGet.call(this, key); };
      try {
        const view = render(React.createElement(LocalQueuePanel));
        click('Muat ruangan uji'); await screen.findByRole('option', { name: 'Ruang dummy' });
        fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
        click('Periksa antrean aktif'); await screen.findByText(/ID antrean tersimpan rusak atau penyimpanan tab tidak terbaca/);
        assert.equal(screen.getByRole('textbox', { name: 'Pesan uji' }).disabled, true);
        assert.equal(screen.getByRole('button', { name: 'Simpan pesan uji' }).disabled, true);
        assert.equal(screen.queryByRole('button', { name: 'Periksa ID terakhir' }), null);
        click('Buka tampilan chat uji');
        assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).disabled, true);
        click('Bersihkan'); assert.equal(posts, 0);
        if (value !== 'unreadable') assert.equal(dom.window.sessionStorage.getItem('local-queue-job:room-1'), value);
        view.unmount();
      } finally { storage.getItem = originalGet; }
    }
  } finally {
    cleanup(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = oldFetch;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});

test('a rejected create stays blocked if its stored ID cannot be removed', async () => {
  const oldFetch = globalThis.fetch, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup, act } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  let posts = 0;
  globalThis.fetch = async (path, init = {}) => {
    if (path.endsWith('/identity')) return Response.json({ userId: '11111111-1111-4111-8111-111111111111' });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'room-1', title: 'Ruang dummy', members: [] }] });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    if (path.endsWith('/queue') && init.method === 'POST') { posts++; return Response.json({ error: 'busy' }, { status: 409 }); }
    if (path.endsWith('/queue')) return Response.json({ queue: null });
    throw new Error(`unexpected ${path}`);
  };
  const storage = dom.window.Storage.prototype, remove = storage.removeItem;
  try {
    const view = render(React.createElement(LocalQueuePanel));
    fireEvent.click(view.getByRole('button', { name: 'Muat ruangan uji' })); await view.findByRole('option', { name: 'Ruang dummy' });
    fireEvent.change(view.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
    fireEvent.click(view.getByRole('button', { name: 'Periksa antrean aktif' }));
    await waitFor(() => assert.equal(view.getByRole('textbox', { name: 'Pesan uji' }).disabled, false));
    storage.removeItem = function(key) { if (key === 'local-queue-job:room-1') throw new Error('unavailable'); return remove.call(this, key); };
    fireEvent.change(view.getByRole('textbox', { name: 'Pesan uji' }), { target: { value: 'pesan dummy' } });
    fireEvent.click(view.getByRole('button', { name: 'Simpan pesan uji' }));
    await view.findByText(/Koneksi atau permintaan gagal/);
    fireEvent.click(view.getByRole('button', { name: 'Periksa antrean aktif' }));
    await view.findByText(/ID antrean tersimpan rusak atau penyimpanan tab tidak terbaca/);
    assert.equal(view.getByRole('textbox', { name: 'Pesan uji' }).disabled, true);
    assert.ok(dom.window.sessionStorage.getItem('local-queue-job:room-1'));
    assert.equal(posts, 1);
  } finally {
    storage.removeItem = remove; cleanup(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = oldFetch;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});
