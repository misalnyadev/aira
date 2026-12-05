import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { JSDOM } from 'jsdom';
import React from 'react';

test('local room creation keeps only the request ID, checks explicitly after lost response and reload', async () => {
  const originalFetch = globalThis.fetch;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000/' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, screen, fireEvent, cleanup, waitFor } = await import('@testing-library/react');
  const { RoomCreatePanel } = await import('../src/app/dev/collaboration-queue/room-create-panel.tsx');
  const calls = [], roomId = randomUUID(), first = randomUUID(), second = randomUUID();
  let status = 'unknown', sentId;
  globalThis.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (options.method === 'POST') {
      const body = JSON.parse(options.body);
      assert.deepEqual(body.characterIds, [first, second]);
      sentId = body.requestId;
      assert.equal(dom.window.sessionStorage.getItem('local-room-create-request'), sentId);
      throw new Error('response lost after commit');
    }
    assert.equal(url, `/api/brainstorm/local-create?requestId=${sentId}`);
    return Response.json(status === 'created' ? { status, roomId } : { status });
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  try {
    let view = render(React.createElement(RoomCreatePanel));
    fireEvent.change(screen.getByLabelText('Mode'), { target: { value: 'brainstorm' } });
    fireEvent.change(screen.getByLabelText('Judul uji'), { target: { value: 'dummy title' } });
    fireEvent.change(screen.getByLabelText('UUID anggota uji (sesuai urutan)'), { target: { value: `${first}, ${second}` } });
    click('Buat ruang dummy');
    await screen.findByText(/Respons hilang/);
    assert.equal(calls.length, 1);
    assert.equal(dom.window.sessionStorage.length, 1);
    assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, true);
    view.unmount();
    view = render(React.createElement(RoomCreatePanel));
    await screen.findByText(/Ada permintaan sebelumnya/);
    assert.equal(calls.length, 1);
    click('Periksa hasil ruang');
    await screen.findByText(/Hasil belum diketahui/);
    assert.equal(calls.length, 2);
    status = 'created'; click('Periksa hasil ruang');
    await screen.findByText(new RegExp(`Ruang terkonfirmasi: ${roomId}`));
    assert.equal(calls.length, 3);
    assert.equal(screen.getByRole('button', { name: 'Lupakan ID secara manual' }).disabled, true);
    fireEvent.click(screen.getByRole('checkbox'));
    click('Lupakan ID secara manual');
    await waitFor(() => assert.equal(dom.window.sessionStorage.length, 0));
    assert.equal(calls.length, 3);
    view.unmount();

    // Storage failure must prevent POST, including before the first render loads state.
    const storage = dom.window.Storage.prototype;
    const oldSet = storage.setItem;
    storage.setItem = () => { throw new Error('storage unavailable'); };
    try {
      render(React.createElement(RoomCreatePanel));
      fireEvent.change(screen.getByLabelText('UUID anggota uji (sesuai urutan)'), { target: { value: first } });
      click('Buat ruang dummy');
      await screen.findByText(/ID tidak tersimpan/);
      assert.equal(calls.length, 3);
      assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, true);
    } finally { storage.setItem = oldSet; }
  } finally {
    cleanup(); dom.window.close(); globalThis.fetch = originalFetch;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
  }
});
