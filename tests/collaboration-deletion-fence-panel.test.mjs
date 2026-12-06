import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('pending deletion fences chat and queue controls across rooms until manual recovery', async () => {
  const oldFetch = globalThis.fetch, oldConfirm = globalThis.confirm, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup, act } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  const user = '11111111-1111-4111-8111-111111111111';
  let queue = { jobId: 'job', roomId: 'other-room', status: 'active', continuityFinalized: false, turns: [{ ordinal: 0, characterId: 'one', status: 'waiting', uncertaintyVersion: 0 }] }, posts = 0;
  dom.window.confirm = globalThis.confirm = () => true;
  globalThis.fetch = async (path, init = {}) => {
    if (init.method === 'POST') { posts++; throw new Error('unexpected write'); }
    if (path.endsWith('/identity')) return Response.json({ userId: user });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'other-room', title: 'Ruang lain', members: [{ characterId: 'one', name: 'Dummy' }] }] });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    if (path.includes('/queue')) return Response.json({ queue });
    throw new Error(`unexpected ${path}`);
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  try {
    for (const [key, marker, recovery] of [
      ['local-room-mutation-pending', { userId: user, roomId: 'deleted-room', action: 'delete_room' }, 'Periksa dan hapus penanda ruang'],
      ['local-character-delete-pending', { userId: user, characterId: 'character' }, 'Periksa dan hapus penanda karakter'],
    ]) {
      dom.window.sessionStorage.setItem(key, JSON.stringify(marker));
      queue = { jobId: 'job', roomId: 'other-room', status: 'active', continuityFinalized: false, turns: [{ ordinal: 0, characterId: 'one', status: 'waiting', uncertaintyVersion: 0 }] };
      const view = render(React.createElement(LocalQueuePanel));
      await screen.findByText(/Pembuatan ruang dijeda/);
      assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, true);
      click('Buat ruang dummy'); assert.equal(posts, 0);
      click('Muat ruangan uji'); await screen.findByRole('option', { name: 'Ruang lain' });
      fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'other-room' } });
      const waitingQueue = queue; queue = null;
      click('Periksa antrean aktif');
      await screen.findByText(/Tidak ada antrean aktif/);
      assert.equal(screen.getByRole('textbox', { name: 'Pesan uji' }).disabled, true);
      click('Buka tampilan chat uji');
      assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).disabled, true);
      click('Bersihkan'); assert.equal(posts, 0);
      click('Tutup tampilan chat uji');
      queue = waitingQueue; click('Periksa antrean aktif');
      await screen.findByRole('button', { name: 'Jalankan satu giliran' });
      assert.equal(screen.getByRole('button', { name: 'Jalankan satu giliran' }).disabled, true);
      assert.equal(screen.getByRole('button', { name: 'Jalankan hingga berhenti' }).disabled, true);
      assert.equal(screen.getByRole('combobox', { name: 'Karakter dummy' }).disabled, true);
      queue.turns[0].status = 'uncertain'; click('Periksa antrean aktif');
      await screen.findByRole('button', { name: 'Izinkan coba lagi' });
      assert.equal(screen.getByRole('button', { name: 'Izinkan coba lagi' }).disabled, true);
      assert.equal(screen.getByRole('button', { name: 'Lewati giliran' }).disabled, true);
      queue = { ...queue, status: 'completed', turns: [] }; click('Periksa antrean aktif');
      await screen.findByRole('button', { name: 'Selesaikan kesinambungan' });
      assert.equal(screen.getByRole('button', { name: 'Selesaikan kesinambungan' }).disabled, true);
      queue = null; click('Periksa antrean aktif');
      await waitFor(() => assert.equal(screen.getByRole('textbox', { name: 'Pesan uji' }).disabled, true));
      click('Buka tampilan chat uji');
      assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).disabled, true);
      click('Bersihkan'); assert.equal(posts, 0);
      click(recovery);
      await waitFor(() => assert.equal(dom.window.sessionStorage.getItem(key), null));
      await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, false));
      queue = { jobId: 'job', roomId: 'other-room', status: 'completed', continuityFinalized: true, turns: [] };
      click('Periksa antrean aktif');
      await waitFor(() => assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).disabled, false));
      assert.equal(posts, 0);
      view.unmount();
    }
  } finally {
    cleanup(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = oldFetch; globalThis.confirm = oldConfirm;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});
