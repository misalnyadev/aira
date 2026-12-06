import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import React from 'react';

test('local room recovery keeps IDs scoped to account and never reposts after a lost response', async () => {
  const originalFetch = globalThis.fetch, originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000/' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, screen, fireEvent, cleanup, waitFor } = await import('@testing-library/react');
  const { RoomCreatePanel } = await import('../src/app/dev/collaboration-queue/room-create-panel.tsx');
  const user = randomUUID(), other = randomUUID(), roomId = randomUUID(), first = randomUUID(), second = randomUUID();
  const calls = []; let currentUser = user, status = 'unknown', sentId;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/identity')) return Response.json({ userId: currentUser });
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.characterIds, [first, second]);
      assert.equal(body.expectedUserId, user);
      sentId = body.requestId;
      assert.deepEqual(JSON.parse(dom.window.sessionStorage.getItem('local-room-create-request')), { requestId: sentId, userId: user });
      throw new Error('response lost after commit');
    }
    assert.equal(url, `/api/brainstorm/local-create?requestId=${sentId}&expectedUserId=${user}`);
    if (currentUser !== user) return Response.json({}, { status: 409 });
    return Response.json(status === 'created' ? { status, roomId } : { status });
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  try {
    let view = render(React.createElement(RoomCreatePanel));
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, false));
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'brainstorm' } });
    fireEvent.change(screen.getByLabelText('Judul uji'), { target: { value: 'dummy title' } });
    fireEvent.change(screen.getByLabelText('UUID anggota uji (sesuai urutan)'), { target: { value: `${first}, ${second}` } });
    click('Buat ruang dummy'); await screen.findByText(/Respons hilang/);
    assert.equal(calls.filter(c => c.options.method === 'POST').length, 1);
    assert.equal(dom.window.sessionStorage.length, 1);
    view.unmount(); currentUser = other;
    view = render(React.createElement(RoomCreatePanel));
    await screen.findByText(/Akun berubah/);
    assert.equal(screen.getByRole('button', { name: 'Periksa hasil ruang' }).disabled, true);
    assert.equal(screen.getByRole('button', { name: 'Lupakan ID secara manual' }).disabled, true);
    view.unmount(); currentUser = user;
    view = render(React.createElement(RoomCreatePanel)); await screen.findByText(/Ada permintaan sebelumnya/);
    // Session can also change after initial identity check; the server rejects GET.
    currentUser = other; click('Periksa hasil ruang'); await screen.findByText(/Akun berubah/);
    currentUser = user; view.rerender(React.createElement(RoomCreatePanel, { deletionPending: true }));
    assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, true);
    assert.equal(screen.getByRole('button', { name: 'Periksa hasil ruang' }).disabled, false);
    click('Periksa hasil ruang'); await screen.findByText(/Hasil belum diketahui/);
    status = 'created'; click('Periksa hasil ruang'); await screen.findByText(new RegExp(`Ruang terkonfirmasi: ${roomId}`));
    assert.equal(calls.filter(c => c.options.method === 'POST').length, 1);
    fireEvent.click(screen.getByRole('checkbox'));
    currentUser = other; click('Lupakan ID secara manual'); await screen.findByText(/Akun berubah atau tidak dapat diperiksa/);
    assert.ok(dom.window.sessionStorage.getItem('local-room-create-request'));
    currentUser = user; click('Lupakan ID secara manual');
    await waitFor(() => assert.equal(dom.window.sessionStorage.length, 0)); view.unmount();
    // Unscoped pre-existing legacy IDs are never silently assigned to the current account.
    dom.window.sessionStorage.setItem('local-room-create-request', randomUUID());
    render(React.createElement(RoomCreatePanel)); await screen.findByText(/ID lama tidak memiliki akun/);
    assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, true);
    cleanup(); dom.window.sessionStorage.clear();
    const storage = dom.window.Storage.prototype, originalSet = storage.setItem;
    storage.setItem = () => { throw new Error('storage unavailable'); };
    try {
      render(React.createElement(RoomCreatePanel));
      await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, false));
      fireEvent.change(screen.getByLabelText('UUID anggota uji (sesuai urutan)'), { target: { value: first } });
      click('Buat ruang dummy'); await screen.findByText(/ID tidak tersimpan/);
      assert.equal(calls.filter(c => c.options.method === 'POST').length, 1);
    } finally { storage.setItem = originalSet; }
  } finally {
    cleanup(); dom.window.close(); globalThis.fetch = originalFetch;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
  }
});
