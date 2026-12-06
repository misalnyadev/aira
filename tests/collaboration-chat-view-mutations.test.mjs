import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('room chat local deletion asks confirmation and handles busy or lost responses safely', async () => {
  const oldFetch = globalThis.fetch, oldConfirm = globalThis.confirm, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  let confirmed = false, mutation = 'busy', posts = [];
  dom.window.confirm = () => confirmed; globalThis.confirm = () => confirmed;
  const { render, fireEvent, screen, waitFor, cleanup, act } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  globalThis.fetch = async (path, init = {}) => {
    if (path.endsWith('/identity')) return Response.json({ userId: '11111111-1111-4111-8111-111111111111' });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'room-1', title: 'Ruang dummy', members: [] }] });
    if (path.endsWith('/messages')) return Response.json({ messages: [{ id: 'm', role: 'user', content: 'riwayat', createdAt: '2026-01-01T00:00:00Z' }] });
    if (path.endsWith('/queue')) return Response.json({ queue: null });
    if (path.endsWith('/idle-mutations')) {
      posts.push(JSON.parse(init.body));
      if (mutation === 'busy') return Response.json({ error: 'busy' }, { status: 409 });
      if (mutation === 'lost') throw new Error('response lost');
      return Response.json({ completed: true });
    }
    throw new Error(`unexpected ${path}`);
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  try {
    render(React.createElement(LocalQueuePanel));
    click('Muat ruangan uji'); await screen.findByRole('option', { name: 'Ruang dummy' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
    click('Periksa antrean aktif'); await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buka tampilan chat uji' }).disabled, false));
    click('Buka tampilan chat uji');
    click('Bersihkan'); assert.equal(posts.length, 0);
    click('Hapus meja'); assert.equal(posts.length, 0);
    confirmed = true; click('Bersihkan');
    await screen.findAllByText(/Ruang sedang dipakai/);
    assert.deepEqual(posts, [{ action: 'clear_history', confirm: true, expectedUserId: '11111111-1111-4111-8111-111111111111' }]);
    assert.ok(screen.getByText('riwayat'));
    click('Bersihkan'); assert.equal(posts.length, 1);
    click('Periksa antrean aktif');
    await waitFor(() => assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).disabled, false));
    mutation = 'success'; click('Bersihkan');
    await screen.findAllByText(/Riwayat ruang uji dibersihkan/);
    assert.equal(screen.queryByText('riwayat'), null);
    assert.equal(posts.length, 2);
    const storagePrototype = Object.getPrototypeOf(dom.window.sessionStorage), originalSetItem = storagePrototype.setItem;
    storagePrototype.setItem = () => { throw new Error('storage unavailable'); };
    try {
      click('Bersihkan'); await screen.findAllByText(/Koneksi atau permintaan gagal/);
      assert.equal(posts.length, 2, 'storage failure must prevent POST');
    } finally { storagePrototype.setItem = originalSetItem; }
    click('Periksa antrean aktif');
    await waitFor(() => assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).disabled, false));
    mutation = 'lost'; click('Hapus meja');
    await screen.findAllByText(/Koneksi atau permintaan gagal/);
    assert.equal(posts.length, 3);
    click('Hapus meja'); assert.equal(posts.length, 3);
  } finally {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); }); cleanup();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = oldFetch; globalThis.confirm = oldConfirm;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});
