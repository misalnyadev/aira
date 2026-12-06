import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('saved room creation ID fences deletion after lost response and reload', async () => {
  const oldFetch = globalThis.fetch, oldConfirm = globalThis.confirm, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup, act } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  const user = '11111111-1111-4111-8111-111111111111', character = '22222222-2222-4222-8222-222222222222';
  let currentUser = user, creates = 0, deletes = 0;
  globalThis.confirm = dom.window.confirm = () => true;
  globalThis.fetch = async (path, init = {}) => {
    if (path.endsWith('/identity')) return Response.json({ userId: currentUser });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'room-1', title: 'Ruang dummy', members: [{ characterId: character, name: 'Dummy' }] }] });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    if (path.endsWith('/queue')) return Response.json({ queue: null });
    if (path === '/api/brainstorm/local-create' && init.method === 'POST') { creates++; throw new Error('lost'); }
    if (path.startsWith('/api/brainstorm/local-create?')) return Response.json({ status: 'unknown' });
    if (path.endsWith('/idle-mutations')) { deletes++; return Response.json({ completed: true }); }
    throw new Error(`unexpected ${path}`);
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  async function chooseRoom() {
    click('Muat ruangan uji'); await screen.findByRole('option', { name: 'Ruang dummy' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
    click('Periksa antrean aktif'); await screen.findByText(/Tidak ada antrean aktif/);
    click('Buka tampilan chat uji');
  }
  try {
    let view = render(React.createElement(LocalQueuePanel));
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, false));
    await chooseRoom();
    fireEvent.change(screen.getByLabelText('UUID anggota uji (sesuai urutan)'), { target: { value: character } });
    click('Buat ruang dummy'); await screen.findByText(/Respons hilang/);
    click('Bersihkan'); assert.equal(deletes, 0);
    assert.equal(screen.getByRole('combobox', { name: 'Karakter dummy' }).disabled, true);
    view.unmount(); view = render(React.createElement(LocalQueuePanel));
    await screen.findByText(/Ada permintaan sebelumnya/); await chooseRoom();
    click('Periksa hasil ruang'); await screen.findByText(/Hasil belum diketahui/);
    click('Hapus meja'); assert.equal(deletes, 0);
    fireEvent.click(screen.getByRole('checkbox', { name: /Saya paham melupakan ID/ }));
    currentUser = '33333333-3333-4333-8333-333333333333'; click('Lupakan ID secara manual');
    await screen.findByText(/Akun berubah atau tidak dapat diperiksa/);
    click('Bersihkan'); assert.equal(deletes, 0);
    currentUser = user; click('Lupakan ID secara manual');
    await waitFor(() => assert.equal(dom.window.sessionStorage.getItem('local-room-create-request'), null));
    click('Bersihkan'); await screen.findAllByText(/Riwayat ruang uji dibersihkan/);
    assert.equal(creates, 1); assert.equal(deletes, 1);
    view.unmount();
    // Even an empty/corrupt stored marker must fail closed.
    dom.window.sessionStorage.setItem('local-room-create-request', '');
    view = render(React.createElement(LocalQueuePanel)); await chooseRoom();
    click('Bersihkan'); assert.equal(deletes, 1);
    assert.equal(screen.getByRole('combobox', { name: 'Karakter dummy' }).disabled, true);
  } finally {
    cleanup(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = oldFetch; globalThis.confirm = oldConfirm;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});
