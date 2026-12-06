import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('local room creation and deletion do not start concurrently within the panel', async () => {
  const oldFetch = globalThis.fetch, oldConfirm = globalThis.confirm, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup, act } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  const user = '11111111-1111-4111-8111-111111111111', character = '22222222-2222-4222-8222-222222222222';
  let creates = 0, deletes = 0, finishCreate, finishDelete;
  const createResponse = new Promise(resolve => { finishCreate = resolve; });
  const deleteResponse = new Promise(resolve => { finishDelete = resolve; });
  dom.window.confirm = globalThis.confirm = () => true;
  globalThis.fetch = async (path, init = {}) => {
    if (path.endsWith('/identity')) return Response.json({ userId: user });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'room-1', title: 'Ruang dummy', members: [{ characterId: character, name: 'Dummy' }] }] });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    if (path.endsWith('/queue')) return Response.json({ queue: null });
    if (path === '/api/brainstorm/local-create' && init.method === 'POST') { creates++; return createResponse; }
    if (path.endsWith('/idle-mutations')) { deletes++; return deleteResponse; }
    throw new Error(`unexpected ${path}`);
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  try {
    const view = render(React.createElement(LocalQueuePanel));
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, false));
    click('Muat ruangan uji'); await screen.findByRole('option', { name: 'Ruang dummy' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
    click('Periksa antrean aktif'); await screen.findByText(/Tidak ada antrean aktif/);
    click('Buka tampilan chat uji');
    fireEvent.change(screen.getByRole('combobox', { name: 'Karakter dummy' }), { target: { value: character } });
    fireEvent.change(screen.getByLabelText('UUID anggota uji (sesuai urutan)'), { target: { value: character } });
    click('Buat ruang dummy'); await waitFor(() => assert.equal(creates, 1));
    click('Bersihkan'); assert.equal(deletes, 0);
    assert.equal(screen.getByRole('combobox', { name: 'Karakter dummy' }).disabled, true);
    assert.equal(screen.getByRole('button', { name: 'Hapus karakter dummy' }).disabled, true);
    click('Hapus karakter dummy'); assert.equal(deletes, 0);
    await act(async () => finishCreate(Response.json({ roomId: 'new-room' })));
    await screen.findByText(/Ruang terkonfirmasi/);
    // Remove the resolved room creation ID using its normal explicit flow.
    fireEvent.click(screen.getByRole('checkbox', { name: /Saya paham melupakan ID/ }));
    click('Lupakan ID secara manual'); await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, false));
    click('Bersihkan'); await waitFor(() => assert.equal(deletes, 1));
    assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, true);
    click('Buat ruang dummy'); assert.equal(creates, 1);
    await act(async () => finishDelete(Response.json({ completed: true })));
    await screen.findAllByText(/Riwayat ruang uji dibersihkan/);
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, false));
    view.unmount();
  } finally {
    cleanup(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = oldFetch; globalThis.confirm = oldConfirm;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});
