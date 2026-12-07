import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';
import { collaborationResponseMayHaveCommitted, COLLABORATION_SEND_UNCERTAIN } from '../src/lib/collaborationSendSafety.ts';

test('legacy response warning does not assume ambiguous outcomes failed', () => {
  for (const status of [408, 409, 425, 429, 500, 502, 503, 504]) {
    assert.equal(collaborationResponseMayHaveCommitted(status, false, false), true, `${status} is ambiguous`);
  }
  for (const status of [400, 401, 403, 404, 405, 410, 413, 415, 422]) {
    assert.equal(collaborationResponseMayHaveCommitted(status, false, false), false, `${status} is a definite request rejection`);
  }
  assert.equal(collaborationResponseMayHaveCommitted(200, true, false), true);
  assert.equal(collaborationResponseMayHaveCommitted(200, true, true), false);
  assert.match(COLLABORATION_SEND_UNCERTAIN, /Periksa riwayat sebelum mengirim ulang/);
  assert.match(COLLABORATION_SEND_UNCERTAIN, /menambah biaya/);
});

test('collaboration composer preserves draft and warns when send throws without retry', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000/' });
  const oldNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  globalThis.window = dom.window; globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  const { render, fireEvent, screen, cleanup, waitFor } = await import('@testing-library/react');
  const { BrainstormRoomView } = await import('../src/components/BrainstormRoomView.tsx');
  let calls = 0;
  const noop = () => {};
  try {
    render(React.createElement(BrainstormRoomView, { roomTitle: 'Uji', mode: 'brainstorm', sceneCanonical: false,
      members: [], messages: [], hasOlder: false, isTyping: false, characters: [], canSpeak: false,
      onLoadOlder: noop, onBack: noop, onClear: noop, onDeleteRoom: noop, onImageClick: noop, onCopy: noop, onSpeak: noop, onStopSpeaking: noop,
      onSend: async () => { calls++; throw new Error('lost response'); } }));
    const draft = screen.getByRole('textbox', { name: 'Tulis pesan' });
    fireEvent.change(draft, { target: { value: '@all halo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Kirim' }));
    assert.equal((await screen.findByRole('alert')).textContent, COLLABORATION_SEND_UNCERTAIN);
    assert.equal(draft.value, '@all halo');
    assert.equal(calls, 1);
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Kirim' }).disabled, false));
  } finally {
    cleanup();
    await new Promise((resolve) => setTimeout(resolve, 30));
    dom.window.close(); delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    if (oldNavigator) Object.defineProperty(globalThis, 'navigator', oldNavigator); else delete globalThis.navigator;
  }
});
