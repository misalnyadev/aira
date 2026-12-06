import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';

test('real room composer clears recovered queue draft and does not post without storage', async () => {
  const previousFetch = globalThis.fetch, nav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000' });
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, waitFor, cleanup } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  let queue = null, posts = 0;
  globalThis.fetch = async (path, init = {}) => {
    if (path.endsWith('/identity')) return Response.json({ userId: '11111111-1111-4111-8111-111111111111' });
    if (path === '/api/brainstorm') return Response.json({ rooms: [{ id: 'r', title: 'Uji', members: [] }] });
    if (path.endsWith('/messages')) return Response.json({ messages: [] });
    if (path.includes('/queue') && init.method !== 'POST') return Response.json({ queue });
    if (path.includes('/queue') && init.method === 'POST') {
      const body = JSON.parse(init.body); posts++;
      queue = { jobId: body.jobId, roomId: 'r', userMessageId: 'm', status: 'completed', continuityFinalized: true, turns: [] };
      throw new Error('lost after commit');
    }
    throw new Error('unexpected fetch');
  };
  const click = name => fireEvent.click(screen.getByRole('button', { name }));
  try {
    render(React.createElement(LocalQueuePanel));
    click('Muat ruangan uji'); await screen.findByRole('option', { name: 'Uji' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'r' } });
    click('Periksa antrean aktif');
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buka tampilan chat uji' }).disabled, false));
    click('Buka tampilan chat uji');
    fireEvent.change(screen.getByRole('textbox', { name: 'Tulis pesan' }), { target: { value: '@all draft' } });
    click('Kirim'); await screen.findAllByText(/Koneksi atau permintaan gagal/);
    assert.equal(posts, 1);
    assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).value, '@all draft');
    click('Periksa ID terakhir');
    await waitFor(() => assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).value, ''));
    assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).disabled, false);
    assert.equal(posts, 1);
    const originalSet = dom.window.Storage.prototype.setItem;
    dom.window.Storage.prototype.setItem = () => { throw new Error('blocked'); };
    try {
      fireEvent.change(screen.getByRole('textbox', { name: 'Tulis pesan' }), { target: { value: '@all lagi' } });
      click('Kirim'); await screen.findAllByText(/ID antrean tidak tersimpan/);
      assert.equal(posts, 1);
      assert.equal(screen.getByRole('textbox', { name: 'Tulis pesan' }).value, '@all lagi');
    } finally { dom.window.Storage.prototype.setItem = originalSet; }
  } finally {
    const { act } = await import('@testing-library/react');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    cleanup();
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    dom.window.close(); globalThis.fetch = previousFetch;
    delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (nav) Object.defineProperty(globalThis, 'navigator', nav); else delete globalThis.navigator;
  }
});
