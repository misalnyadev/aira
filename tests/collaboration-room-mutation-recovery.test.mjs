import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('ambiguous room deletion survives reload, even if the room disappeared', async () => {
  const oldFetch = globalThis.fetch, oldConfirm = globalThis.confirm, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup, act } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  const user = '11111111-1111-4111-8111-111111111111';
  let currentUser = user, posts = 0, rooms = [{ id: 'room-1', title: 'Ruang dummy', members: [] }], confirmed = true;
  dom.window.confirm = globalThis.confirm = () => confirmed;
  globalThis.fetch = async (path, init = {}) => {
    if (path.endsWith('/identity')) return Response.json({ userId: currentUser });
    if (path === '/api/brainstorm') return Response.json({ rooms });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    if (path.endsWith('/queue')) return Response.json({ queue: null });
    if (path.endsWith('/idle-mutations')) {
      posts++; assert.equal(JSON.parse(init.body).expectedUserId, user);
      rooms = []; throw new Error('response lost');
    }
    throw new Error(`unexpected ${path}`);
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  try {
    let view = render(React.createElement(LocalQueuePanel));
    click('Muat ruangan uji'); await screen.findByRole('option', { name: 'Ruang dummy' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
    click('Periksa antrean aktif'); await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buka tampilan chat uji' }).disabled, false));
    click('Buka tampilan chat uji'); click('Hapus meja');
    await screen.findByRole('region', { name: 'Pemulihan hapus ruang atau riwayat' });
    await waitFor(() => assert.equal(posts, 1));
    assert.deepEqual(JSON.parse(dom.window.sessionStorage.getItem('local-room-mutation-pending')), { userId: user, roomId: 'room-1', action: 'delete_room' });
    view.unmount(); view = render(React.createElement(LocalQueuePanel));
    await screen.findByRole('region', { name: 'Pemulihan hapus ruang atau riwayat' });
    currentUser = '33333333-3333-4333-8333-333333333333';
    click('Periksa dan hapus penanda ruang'); await screen.findByText(/Penanda ruang tidak terbaca atau akun berubah/);
    assert.ok(dom.window.sessionStorage.getItem('local-room-mutation-pending'));
    currentUser = user; confirmed = false; click('Periksa dan hapus penanda ruang');
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Periksa dan hapus penanda ruang' }).disabled, false));
    assert.ok(dom.window.sessionStorage.getItem('local-room-mutation-pending'));
    confirmed = true; click('Periksa dan hapus penanda ruang');
    await screen.findByText(/Penanda hapus ruang atau riwayat dihapus/);
    assert.equal(dom.window.sessionStorage.getItem('local-room-mutation-pending'), null);
    assert.equal(posts, 1);
  } finally {
    cleanup(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = oldFetch; globalThis.confirm = oldConfirm;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});
