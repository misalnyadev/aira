import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

// jsdom + mocked HTTP, not a browser or production test.
test('local mode selection fences ambiguous legacy sends across reload and accounts', async () => {
  const oldFetch = globalThis.fetch;
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000/' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  const user = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222';
  let identity = user, legacyCalls = 0, activeGate = false, allowConfirm = false;
  dom.window.confirm = () => allowConfirm;
  globalThis.fetch = async (path, init = {}) => {
    if (path.endsWith('/identity')) return Response.json({ userId: identity });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'room-1', title: 'Ruang uji', members: [] }] });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    if (path.endsWith('/queue')) return Response.json({ queue: null });
    if (path.endsWith('/legacy-writer')) return Response.json({ userId: identity, gate: activeGate ? { gateId: 'gate' } : null });
    if (path.endsWith('/local-legacy-chat')) {
      legacyCalls++;
      assert.equal(JSON.parse(init.body).expectedUserId, user);
      throw new Error('response lost after commit');
    }
    throw new Error(`unexpected ${path}`);
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  const selectRoom = async () => {
    click('Muat ruangan uji');
    await screen.findByRole('option', { name: 'Ruang uji' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
  };
  try {
    let view = render(React.createElement(LocalQueuePanel));
    await selectRoom(); click('Periksa antrean aktif');
    await waitFor(() => assert.equal(screen.getByRole('combobox', { name: 'Mode uji' }).disabled, false));
    assert.match(screen.getByLabelText('Konteks mode antrean').textContent, /tidak mengirim blok Memori Tim 1/);
    assert.match(screen.getByLabelText('Konteks mode antrean').textContent, /pesan atau Bible tidak otomatis disaring/);
    assert.equal(screen.queryByLabelText('Konteks mode lama'), null);
    fireEvent.change(screen.getByRole('combobox', { name: 'Mode uji' }), { target: { value: 'legacy' } });
    assert.equal(screen.queryByLabelText('Konteks mode antrean'), null);
    assert.match(screen.getByLabelText('Konteks mode lama').textContent, /termasuk saat Ingatan Jangka Panjang mati/);
    assert.match(screen.getByLabelText('Konteks mode lama').textContent, /hanya berlaku pada antrean uji/);
    fireEvent.change(screen.getByRole('combobox', { name: 'Mode uji' }), { target: { value: 'queue' } });
    assert.ok(screen.getByLabelText('Konteks mode antrean'));
    fireEvent.change(screen.getByRole('combobox', { name: 'Mode uji' }), { target: { value: 'legacy' } });
    click('Buka tampilan chat uji');
    assert.ok(screen.getByLabelText('Konteks mode lama'), 'notice stays visible in the chat view');
    fireEvent.change(screen.getByRole('textbox', { name: 'Tulis pesan' }), { target: { value: '@all ayo' } });
    click('Kirim');
    await screen.findAllByText(/Koneksi atau permintaan gagal/);
    assert.equal(legacyCalls, 1);
    assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).value, '@all ayo');
    assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).disabled, true);
    assert.equal(JSON.parse(dom.window.sessionStorage.getItem('local-legacy-pending:room-1')).userId, user);
    view.unmount();
    view = render(React.createElement(LocalQueuePanel));
    await selectRoom(); click('Periksa antrean aktif');
    await screen.findByText(/Hasil mode lama belum pasti\. Periksa gate dan riwayat; jangan kirim ulang otomatis/);
    assert.equal(screen.getByRole('textbox', { name: 'Pesan uji' }).disabled, true);
    identity = other;
    click('Periksa dan hapus penanda mode lama');
    await screen.findByText(/Akun berubah atau ID tidak dapat dibaca/);
    assert.ok(dom.window.sessionStorage.getItem('local-legacy-pending:room-1'));
    identity = user; activeGate = true;
    click('Periksa dan hapus penanda mode lama');
    await screen.findByText(/Gate masih aktif atau belum dapat diperiksa/);
    activeGate = false;
    click('Periksa dan hapus penanda mode lama');
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Periksa dan hapus penanda mode lama' }).disabled, false));
    assert.ok(dom.window.sessionStorage.getItem('local-legacy-pending:room-1'));
    allowConfirm = true;
    click('Periksa dan hapus penanda mode lama');
    await screen.findByText(/Penanda mode lama dihapus/);
    assert.equal(dom.window.sessionStorage.getItem('local-legacy-pending:room-1'), null);
    assert.equal(legacyCalls, 1);
    fireEvent.change(screen.getByRole('combobox', { name: 'Mode uji' }), { target: { value: 'legacy' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Pesan uji' }), { target: { value: '@all lagi' } });
    const setItem = dom.window.Storage.prototype.setItem;
    dom.window.Storage.prototype.setItem = () => { throw new Error('storage unavailable'); };
    try {
      click('Simpan pesan uji');
      await screen.findByText(/Penyimpanan tab tidak tersedia. Pesan mode lama tidak dikirim/);
      assert.equal(legacyCalls, 1);
    } finally { dom.window.Storage.prototype.setItem = setItem; }
  } finally {
    cleanup(); dom.window.close(); globalThis.fetch = oldFetch;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator); else delete globalThis.navigator;
  }
});
