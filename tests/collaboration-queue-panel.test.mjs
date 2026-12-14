import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import React from 'react';
import { randomUUID } from 'node:crypto';

// Simulated browser only: this does not replace testing in Safari or on a phone.
test('local panel recovers after disconnected create/step without automatic provider calls', async () => {
  const originalFetch = globalThis.fetch;
  const originalFormData = globalThis.FormData;
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3000/' });
  globalThis.window = dom.window;
  globalThis.FormData = dom.window.FormData;
  globalThis.document = dom.window.document;
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  if (!globalThis.crypto?.randomUUID) Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { randomUUID } });
  const { render, fireEvent, screen, waitFor, cleanup, within } = await import('@testing-library/react');
  const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
  let queue = null;
  let createCalls = 0, stepCalls = 0, resolveCalls = 0, uploadCalls = 0, lastCreate;
  let uploadFailure = false, integrityFailure = true, finalizeCalls = 0, statusCalls = 0;
  let failCreate = true, failStep = true, hideQueue = false, raceNextCreate = false, malformedStatus = false;
  const messages = [];
  const rooms = [{ id: 'room-1', title: 'Ruang contoh', members: [{ characterId: 'one', name: 'Sherly' }, { characterId: 'two', name: 'Arka' }] }];
  globalThis.fetch = async (path, init = {}) => {
    if (path === '/api/upload') {
      uploadCalls++;
      assert.equal(init.body.get('file').name, 'catatan.txt');
      return uploadFailure ? Response.json({ error: 'invalid' }, { status: 400 }) : Response.json({ fileName: 'catatan.txt', documentText: 'isi dokumen dummy' });
    }
    if (path === '/api/brainstorm') return Response.json({ rooms });
    if (path.endsWith('/messages')) return Response.json({ messages });
    if (init.method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.action === 'create') {
        createCalls++;
        lastCreate = body;
        if (raceNextCreate) {
          raceNextCreate = false;
          queue = { jobId: 'another-job', roomId: 'room-1', userMessageId: 'external', status: 'active', continuityFinalized: false, contextIntegrity: null, turns: [
            { ordinal: 0, characterId: 'one', status: 'waiting', failureReason: null, uncertaintyReason: null, uncertaintyVersion: 0 },
          ] };
          return Response.json({ error: 'queue active' }, { status: 409 });
        }
        queue = { jobId: body.jobId, roomId: 'room-1', userMessageId: 'msg-1', status: 'active', continuityFinalized: false, contextIntegrity: null, turns: [
          { ordinal: 0, characterId: 'one', status: 'waiting', failureReason: null, uncertaintyReason: null, uncertaintyVersion: 0 },
          { ordinal: 1, characterId: 'two', status: 'waiting', failureReason: null, uncertaintyReason: null, uncertaintyVersion: 0 },
        ] };
        messages.push({ id: `msg-${createCalls}`, role: 'user', content: body.content, attachmentName: body.attachmentName });
        if (failCreate) { failCreate = false; throw new Error('lost after commit'); }
        return Response.json({ created: { jobId: body.jobId } });
      }
      if (body.action === 'step') {
        stepCalls++;
        const turn = queue.turns.find((t) => t.status === 'waiting');
        assert.equal(body.ordinal, turn.ordinal);
        assert.equal(body.uncertaintyVersion, turn.uncertaintyVersion);
        turn.status = 'succeeded';
        messages.push({ id: `reply-${stepCalls}`, role: 'assistant', characterName: turn.ordinal ? 'Arka' : 'Sherly', content: 'Jawaban uji' });
        if (queue.turns.every((t) => t.status === 'succeeded' || t.status === 'skipped')) { queue.status = 'completed'; queue.contextIntegrity = 'consistent'; }
        if (failStep) { failStep = false; throw new Error('lost after saving reply'); }
        return Response.json({ result: { kind: 'succeeded' } });
      }
      if (body.action === 'finalize') { finalizeCalls++; if (integrityFailure) { integrityFailure = false; queue.contextIntegrity = 'inconsistent'; return Response.json({ code: 'QUEUE_CONTEXT_INTEGRITY', error: 'private test error' }, { status: 409 }); } queue.continuityFinalized = true; queue.contextIntegrity = null; return Response.json({ result: { kind: 'finalized' } }); }
      if (body.action === 'resolve') {
        resolveCalls++;
        if (body.choice === 'retry') assert.equal(body.confirmProviderMayStillRun, true);
        else assert.equal('confirmProviderMayStillRun' in body, false);
        const turn = queue.turns[body.ordinal];
        const changed = turn.status === 'uncertain' && turn.uncertaintyVersion === body.uncertaintyVersion;
        if (changed) turn.status = body.choice === 'skip' ? 'skipped' : 'waiting';
        return Response.json({ changed });
      }
      throw new Error('unexpected action');
    }
    if (path.includes('/queue')) {
      statusCalls++;
      const query = new URL(path, 'http://localhost:3000').searchParams.get('jobId');
      if (malformedStatus) return Response.json({});
      if (hideQueue && !query) return Response.json({ queue: null });
      return query && query !== queue?.jobId ? new Response('{}', { status: 404 }) : Response.json({ queue });
    }
    throw new Error(`unexpected URL: ${path}`);
  };
  const click = (name) => fireEvent.click(screen.getByRole('button', { name }));
  const chooseRoom = async () => {
    click('Muat ruangan uji');
    await screen.findByRole('option', { name: 'Ruang contoh' });
    fireEvent.change(screen.getByRole('combobox', { name: 'Ruangan' }), { target: { value: 'room-1' } });
  };
  try {
    const firstRender = render(React.createElement(LocalQueuePanel));
    await chooseRoom();
    click('Periksa antrean aktif');
    await waitFor(() => assert.equal(screen.getByRole('textbox', { name: 'Pesan uji' }).disabled, false));
    fireEvent.change(screen.getByRole('textbox', { name: 'Pesan uji' }), { target: { value: '@all halo' } });
    click('Simpan pesan uji');
    await screen.findByText(/Koneksi atau permintaan gagal/);
    assert.equal(createCalls, 1);
    assert.equal(stepCalls, 0);
    assert.equal(screen.getByRole('button', { name: 'Simpan pesan uji' }).disabled, true);
    assert.equal(dom.window.sessionStorage.getItem('local-queue-job:room-1'), queue.jobId);
    malformedStatus = true;
    const beforeMalformed = statusCalls;
    click('Periksa antrean aktif');
    await waitFor(() => assert.equal(statusCalls, beforeMalformed + 1));
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Periksa antrean aktif' }).disabled, false));
    await screen.findByText(/Koneksi atau permintaan gagal/);
    assert.equal(screen.getByRole('button', { name: 'Simpan pesan uji' }).disabled, true);
    assert.equal(createCalls, 1);
    assert.equal(stepCalls, 0);
    malformedStatus = false;
    hideQueue = true;
    click('Periksa antrean aktif');
    await screen.findByText(/ID terakhir belum terkonfirmasi/);
    assert.equal(screen.getByRole('button', { name: 'Simpan pesan uji' }).disabled, true);
    assert.equal(createCalls, 1);
    assert.equal(stepCalls, 0);
    hideQueue = false;

    firstRender.unmount();
    render(React.createElement(LocalQueuePanel));
    await chooseRoom();
    assert.ok(screen.getByRole('button', { name: 'Periksa ID terakhir' }));
    queue.contextIntegrity = 'inconsistent';
    click('Periksa ID terakhir');
    await screen.findByText(/Antrean tertahan: pesan, lampiran, riwayat, giliran, atau jawaban tidak sesuai/);
    assert.equal(screen.getByRole('button', { name: 'Jalankan satu giliran' }).disabled, true);
    assert.equal(screen.getByRole('button', { name: 'Jalankan hingga berhenti' }).disabled, true);
    assert.equal(screen.getByRole('textbox', { name: 'Pesan uji' }).disabled, true);
    assert.equal(stepCalls, 0);
    queue.contextIntegrity = null; // Simulated restoration of fixture, not an application repair.
    click('Periksa ID terakhir');
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Jalankan satu giliran' }).disabled, false));
    assert.equal(stepCalls, 0);
    click('Buka tampilan chat uji');
    const chat = screen.getByLabelText('Tampilan ruang chat uji lokal');
    assert.ok(within(chat).getByRole('region', { name: 'Status antrean' }));
    assert.equal(screen.getAllByRole('region', { name: 'Status antrean' }).length, 1);
    assert.equal(within(chat).getByRole('textbox', { name: 'Tulis pesan' }).disabled, true);
    click('Jalankan satu giliran');
    await screen.findAllByText(/Koneksi atau permintaan gagal/);
    assert.equal(stepCalls, 1);
    assert.equal(screen.getByRole('button', { name: 'Jalankan satu giliran' }).disabled, true);
    click('Periksa ID terakhir');
    await screen.findByText(/Sherly: Berhasil/);
    assert.equal(stepCalls, 1);
    click('Jalankan hingga berhenti');
    await screen.findAllByText(/Giliran selesai. Selesaikan kesinambungan secara manual/);
    assert.equal(stepCalls, 2);
    assert.equal(createCalls, 1);
    click('Selesaikan kesinambungan');
    await screen.findAllByText(/Finalisasi tertahan karena pesan, lampiran, riwayat, giliran, atau jawaban tidak lengkap/);
    assert.equal(finalizeCalls, 1);
    assert.equal(stepCalls, 2);
    assert.equal(createCalls, 1);
    assert.equal(queue.continuityFinalized, false);
    assert.equal(screen.getByRole('button', { name: 'Selesaikan kesinambungan' }).disabled, true);
    assert.equal(within(chat).getByRole('textbox', { name: 'Tulis pesan' }).disabled, true);
    assert.equal(screen.queryByText(/private test error/), null);
    click('Periksa ID terakhir');
    await screen.findAllByText(/Finalisasi tertahan: pesan, lampiran, riwayat, giliran, atau jawaban belum dapat dipastikan/);
    assert.equal(screen.getByRole('button', { name: 'Selesaikan kesinambungan' }).disabled, true);
    assert.equal(within(chat).getByRole('textbox', { name: 'Tulis pesan' }).disabled, true);
    assert.equal(finalizeCalls, 1);
    queue.contextIntegrity = 'consistent'; // Simulated fixture repair, not an application repair feature.
    click('Periksa ID terakhir');
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Selesaikan kesinambungan' }).disabled, false));
    assert.equal(finalizeCalls, 1);
    click('Selesaikan kesinambungan');
    await screen.findAllByText(/Kesinambungan diproses/);
    assert.equal(finalizeCalls, 2);
    click('Tutup tampilan chat uji');

    fireEvent.change(screen.getByRole('textbox', { name: 'Pesan uji' }), { target: { value: '@all tes lagi' } });
    click('Simpan pesan uji');
    await screen.findByText(/Pesan tersimpan/);
    queue.turns[0].status = 'uncertain';
    queue.turns[0].uncertaintyVersion = 1;
    click('Periksa ID terakhir');
    await screen.findByText(/Panggilan lama mungkin masih berjalan atau sudah dikenakan biaya/);
    assert.ok(screen.getByText(/Melewati giliran tidak membatalkan panggilan lama/));
    queue.contextIntegrity = 'inconsistent';
    click('Periksa ID terakhir');
    await screen.findByText(/Antrean tertahan: pesan, lampiran, riwayat, giliran, atau jawaban tidak sesuai/);
    assert.equal(screen.getByRole('button', { name: 'Izinkan coba lagi' }).disabled, true);
    assert.equal(screen.getByRole('button', { name: 'Lewati giliran' }).disabled, true);
    assert.equal(resolveCalls, 0);
    queue.contextIntegrity = null;
    click('Periksa ID terakhir');
    await waitFor(() => assert.equal(screen.getByRole('button', { name: 'Izinkan coba lagi' }).disabled, false));
    click('Buka tampilan chat uji');
    const uncertainChat = screen.getByLabelText('Tampilan ruang chat uji lokal');
    assert.ok(within(uncertainChat).getByRole('button', { name: 'Izinkan coba lagi' }));
    assert.ok(within(uncertainChat).getByText(/Melewati giliran tidak membatalkan panggilan lama/));
    assert.equal(within(uncertainChat).getByRole('textbox', { name: 'Tulis pesan' }).disabled, true);
    let confirmations = 0;
    dom.window.confirm = (message) => {
      confirmations++;
      assert.match(message, /masih berjalan/);
      assert.match(message, /biaya ganda/);
      return confirmations > 1;
    };
    click('Izinkan coba lagi');
    assert.equal(confirmations, 1);
    assert.equal(resolveCalls, 0);
    assert.equal(stepCalls, 2);
    click('Izinkan coba lagi');
    await screen.findAllByText(/Pilihan dicatat/);
    assert.equal(confirmations, 2);
    assert.equal(resolveCalls, 1);
    assert.equal(stepCalls, 2);
    queue.turns[0].status = 'uncertain';
    queue.turns[0].uncertaintyVersion = 2;
    queue.turns[0].uncertaintyReason = 'context_invalid';
    click('Periksa ID terakhir');
    await screen.findByText(/Panggilan lama mungkin masih berjalan atau sudah dikenakan biaya/);
    assert.ok(screen.getByText(/Retry atau melewati giliran tidak memperbaiki riwayat/));
    click('Lewati giliran');
    await screen.findAllByText(/Pilihan dicatat/);
    assert.equal(resolveCalls, 2);
    assert.equal(confirmations, 2);
    assert.equal(stepCalls, 2);
    assert.ok(screen.getByRole('button', { name: 'Jalankan satu giliran' }));
    click('Jalankan satu giliran');
    await screen.findByText(/Antrean: selesai/);
    click('Selesaikan kesinambungan');
    await screen.findAllByText(/Kesinambungan diproses/);
    click('Tutup tampilan chat uji');
    raceNextCreate = true;
    fireEvent.change(screen.getByRole('textbox', { name: 'Pesan uji' }), { target: { value: '@all bentrok' } });
    click('Simpan pesan uji');
    await screen.findByText(/Koneksi atau permintaan gagal/);
    assert.equal(dom.window.sessionStorage.getItem('local-queue-job:room-1'), null);
    assert.equal(stepCalls, 3);
    click('Periksa antrean aktif');
    await screen.findByText(/Sherly: Menunggu/);
    assert.equal(screen.getByRole('button', { name: 'Jalankan satu giliran' }).disabled, false);
    assert.equal(stepCalls, 3);
    click('Jalankan satu giliran');
    await screen.findByText(/Antrean: selesai/);
    click('Selesaikan kesinambungan');
    await screen.findByText(/Kesinambungan diproses/);

    const file = new dom.window.File(['dokumen dummy'], 'catatan.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText('Lampiran uji (gambar, PDF, TXT, MD, CSV, JSON)'), { target: { files: [file] } });
    await screen.findByText('File dipilih: catatan.txt');
    uploadFailure = true;
    const createsBeforeUpload = createCalls;
    click('Simpan pesan uji');
    await screen.findByText(/Lampiran gagal dibaca atau diunggah/);
    assert.equal(createCalls, createsBeforeUpload);
    assert.equal(screen.getByRole('button', { name: 'Simpan pesan uji' }).disabled, false);
    uploadFailure = false;
    failCreate = true;
    click('Simpan pesan uji');
    await screen.findByText(/Koneksi atau permintaan gagal/);
    assert.equal(uploadCalls, 2);
    assert.equal(createCalls, createsBeforeUpload + 1);
    assert.equal(lastCreate.attachmentName, 'catatan.txt');
    assert.equal(lastCreate.attachmentText, 'isi dokumen dummy');
    click('Periksa ID terakhir');
    await screen.findByText(/Lampiran: catatan.txt/);
    assert.equal(uploadCalls, 2);
    assert.equal(createCalls, createsBeforeUpload + 1);
    assert.equal(screen.queryByText('File dipilih: catatan.txt'), null);
    assert.equal(screen.getByRole('textbox', { name: 'Pesan uji' }).value, '');
  } finally {
    cleanup();
    dom.window.close();
    delete globalThis.window;
    delete globalThis.document;
    delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    globalThis.fetch = originalFetch;
    globalThis.FormData = originalFormData;
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
  }
});
