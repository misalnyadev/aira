import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('character delete marker survives reload and requires manual account-scoped recovery', async () => {
  const oldFetch = globalThis.fetch, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup, act } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  const user = '11111111-1111-4111-8111-111111111111', character = '22222222-2222-4222-8222-222222222222';
  let currentUser = user, posts = 0, confirmed = true;
  dom.window.confirm = () => confirmed;
  globalThis.fetch = async (path) => {
    if (path.endsWith('/identity')) return Response.json({ userId: currentUser });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'room-1', title: 'Ruang dummy', members: [{ characterId: character, name: 'Dummy' }] }] });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    if (path.endsWith('/queue')) return Response.json({ queue: null });
    if (path.endsWith('/local-idle-delete')) { posts++; throw new Error('response lost'); }
    throw new Error(`unexpected ${path}`);
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  const setup = async () => {
    click('Muat ruangan uji'); await screen.findByRole('option', { name: 'Ruang dummy' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
    click('Periksa antrean aktif');
    await waitFor(() => assert.equal(screen.getByRole('combobox', { name: 'Karakter dummy' }).disabled, false));
  };
  try {
    let view = render(React.createElement(LocalQueuePanel)); await setup();
    fireEvent.change(screen.getByRole('combobox', { name: 'Karakter dummy' }), { target: { value: character } });
    click('Hapus karakter dummy'); await screen.findByRole('region', { name: 'Pemulihan hapus karakter dummy' });
    await waitFor(() => assert.equal(posts, 1));
    assert.deepEqual(JSON.parse(dom.window.sessionStorage.getItem('local-character-delete-pending')), { userId: user, characterId: character });
    view.unmount(); view = render(React.createElement(LocalQueuePanel));
    await screen.findByRole('region', { name: 'Pemulihan hapus karakter dummy' });
    currentUser = '33333333-3333-4333-8333-333333333333';
    click('Periksa dan hapus penanda karakter'); await screen.findByText(/Penanda tidak terbaca atau akun berubah/);
    assert.ok(dom.window.sessionStorage.getItem('local-character-delete-pending'));
    currentUser = user; confirmed = false;
    click('Periksa dan hapus penanda karakter');
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Periksa dan hapus penanda karakter' }).disabled, false));
    assert.ok(dom.window.sessionStorage.getItem('local-character-delete-pending'));
    confirmed = true; click('Periksa dan hapus penanda karakter');
    await screen.findByText(/Penanda hapus karakter dihapus/);
    assert.equal(dom.window.sessionStorage.getItem('local-character-delete-pending'), null);
    assert.equal(posts, 1);
    await setup();
    fireEvent.change(screen.getByRole('combobox', { name: 'Karakter dummy' }), { target: { value: character } });
    const storagePrototype = Object.getPrototypeOf(dom.window.sessionStorage), originalSetItem = storagePrototype.setItem;
    storagePrototype.setItem = () => { throw new Error('storage unavailable'); };
    try {
      click('Hapus karakter dummy');
      await screen.findByText(/Koneksi atau permintaan gagal/);
      assert.equal(posts, 1, 'storage failure must prevent the destructive POST');
    } finally { storagePrototype.setItem = originalSetItem; }
  } finally {
    cleanup(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = oldFetch;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});
