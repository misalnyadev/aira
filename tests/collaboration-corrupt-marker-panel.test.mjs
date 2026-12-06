import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('empty and corrupt local markers fail closed after reload without sending or deleting them', async () => {
  const oldFetch = globalThis.fetch, oldConfirm = globalThis.confirm, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup, act } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  const user = '11111111-1111-4111-8111-111111111111';
  let posts = 0;
  dom.window.confirm = globalThis.confirm = () => true;
  globalThis.fetch = async (path, init = {}) => {
    if (init.method === 'POST') { posts++; throw new Error('unexpected POST'); }
    if (path.endsWith('/identity')) return Response.json({ userId: user });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'room-1', title: 'Ruang dummy', members: [] }] });
    if (path.endsWith('/queue')) return Response.json({ queue: null });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    throw new Error(`unexpected ${path}`);
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  try {
    for (const key of ['local-character-delete-pending', 'local-room-mutation-pending', 'local-legacy-pending:room-1', 'local-room-create-request']) {
      for (const value of ['', '{invalid']) {
        dom.window.sessionStorage.clear(); dom.window.sessionStorage.setItem(key, value);
        const view = render(React.createElement(LocalQueuePanel));
        click('Muat ruangan uji'); await screen.findByRole('option', { name: 'Ruang dummy' });
        fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
        click('Periksa antrean aktif');
        await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Periksa antrean aktif' }).disabled, false));
        if (key === 'local-room-create-request') {
          await screen.findByText(/ID lama tidak memiliki akun/);
          assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, true);
          click('Buka tampilan chat uji'); click('Bersihkan');
        } else {
          assert.equal(screen.getByRole('textbox', { name: 'Pesan uji' }).disabled, true);
          const button = key === 'local-character-delete-pending' ? 'Periksa dan hapus penanda karakter' : key === 'local-room-mutation-pending' ? 'Periksa dan hapus penanda ruang' : 'Periksa dan hapus penanda mode lama';
          click(button);
          await waitFor(() => assert.equal(screen.getByRole('button', { name: button }).disabled, false));
        }
        assert.equal(dom.window.sessionStorage.getItem(key), value);
        assert.equal(posts, 0);
        view.unmount();
      }
    }
  } finally {
    cleanup(); await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = oldFetch; globalThis.confirm = oldConfirm;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});
