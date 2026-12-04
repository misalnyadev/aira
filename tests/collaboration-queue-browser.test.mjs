import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import pg from 'pg';

// Destructive, explicit opt-in: only a disposable, empty local database and local server.
const enabled = process.env.COLLABORATION_QUEUE_BROWSER_TEST === '1';
const dbUrl = process.env.LOCAL_QUEUE_HTTP_DATABASE_URL;
const origin = process.env.LOCAL_QUEUE_HTTP_ORIGIN;
const executablePath = process.env.QUEUE_BROWSER_EXECUTABLE;
if (enabled) {
  const db = new URL(dbUrl ?? ''), web = new URL(origin ?? '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) || db.pathname !== '/queue_http_test' || db.search || db.hash ||
      !['postgres:', 'postgresql:'].includes(db.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(web.hostname) || web.protocol !== 'http:' || web.pathname !== '/' || web.search || web.hash || !executablePath) {
    throw new Error('Requires an isolated local queue_http_test database, local HTTP server and browser executable');
  }
}

test('local panel in Chromium: gate recovery, upload, lost create response, serial replies and image compression', { skip: !enabled, timeout: 120000 }, async () => {
  const { chromium } = await import('playwright-core');
  const db = new pg.Client({ connectionString: dbUrl });
  const userId = randomUUID(), roomId = randomUUID(), providerId = randomUUID(), ids = [randomUUID(), randomUUID()];
  const token = randomBytes(32).toString('hex');
  let browser, schemaCreated = false, providerCalls = 0;
  const bodies = [];
  const mock = createServer(async (req, res) => {
    let text = '';
    for await (const chunk of req) text += chunk;
    bodies.push(JSON.parse(text));
    providerCalls++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: `Jawaban browser ${providerCalls}.` } }] }));
  });
  try {
    await db.connect();
    await fetch(`${origin}/api/brainstorm/${roomId}/queue`, { headers: { cookie: 'aisherly_session=invalid' }, signal: AbortSignal.timeout(30000) });
    const empty = (await db.query("SELECT (SELECT count(*) FROM users)::int AS users, to_regclass('public.collaboration_jobs') AS jobs")).rows[0];
    if (empty.users !== 0 || empty.jobs !== null) throw new Error('Refusing nonempty or previously prepared database');
    await db.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    schemaCreated = true;
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    await db.query("INSERT INTO users(id,email,password_hash) VALUES($1,'browser-test@example.invalid','local-test-only')", [userId]);
    await db.query("INSERT INTO sessions(id,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [createHash('sha256').update(token).digest('hex'), userId]);
    await db.query("INSERT INTO api_providers(id,user_id,type,label,model,base_url,is_default) VALUES($1,$2,'custom','mock','mock-model',$3,true)", [providerId, userId, `http://127.0.0.1:${mock.address().port}/v1`]);
    await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode,title) VALUES($1,$2,'scene','Ruang browser dummy')", [roomId, userId]);
    for (const [index, id] of ids.entries()) {
      await db.query('INSERT INTO characters(id,user_id,name,provider_id) VALUES($1,$2,$3,$4)', [id, userId, ['Talent Satu', 'Talent Dua'][index], providerId]);
      await db.query("INSERT INTO brainstorm_room_members(id,room_id,character_id,created_at) VALUES($1,$2,$3,now()+($4 * interval '1 second'))", [randomUUID(), roomId, id, index]);
    }
    browser = await chromium.launch({ executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] });
    const context = await browser.newContext();
    await context.addCookies([{ name: 'aisherly_session', value: token, url: origin }]);
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(`${origin}/dev/collaboration-queue`);
    const button = (name) => page.getByRole('button', { name, exact: true });
    const chooseRoom = async () => {
      await page.waitForFunction(() => [...document.querySelectorAll('button')].some((button) => button.textContent === 'Muat ruangan uji' && Object.keys(button).some((key) => key.startsWith('__reactProps$'))));
      await button('Muat ruangan uji').click();
      await page.getByRole('option', { name: 'Ruang browser dummy' }).waitFor({ state: 'attached' });
      await page.getByRole('combobox', { name: 'Ruangan' }).selectOption(roomId);
    };
    await chooseRoom();
    // Exercise the gate panel against the real local API and PostgreSQL.
    const firstGate = randomUUID();
    await db.query('INSERT INTO collaboration_legacy_writers(room_id,gate_id,token) VALUES($1,$2,$3)', [roomId, firstGate, randomUUID()]);
    await button('Periksa gate penulis lama').click();
    await page.getByText(/Gate dibuat:/).waitFor();
    assert.equal(await button('Cabut gate yang diperiksa').isDisabled(), true);
    await page.getByRole('checkbox', { name: /Saya memahami provider/ }).check();
    let gatePosts = 0, droppedGate = false;
    await page.route(`**/api/brainstorm/${roomId}/legacy-writer`, async (route) => {
      if (route.request().method() === 'POST') {
        gatePosts++;
        if (!droppedGate) {
          const response = await route.fetch();
          assert.equal(response.status(), 200);
          droppedGate = true;
          await route.abort('failed');
          return;
        }
      }
      await route.continue();
    });
    await button('Cabut gate yang diperiksa').click();
    await page.getByText(/Hasil pencabutan belum pasti/).waitFor();
    assert.equal(gatePosts, 1);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_legacy_writers WHERE room_id=$1', [roomId])).rows[0].n, 0);
    await button('Periksa gate penulis lama').click();
    await page.getByText(/Tidak ada gate saat pemeriksaan/).waitFor();
    const oldGate = randomUUID(), newGate = randomUUID();
    await db.query('INSERT INTO collaboration_legacy_writers(room_id,gate_id,token) VALUES($1,$2,$3)', [roomId, oldGate, randomUUID()]);
    await button('Periksa gate penulis lama').click();
    await page.getByText(/Gate dibuat:/).waitFor();
    await page.getByRole('checkbox', { name: /Saya memahami provider/ }).check();
    await db.query('UPDATE collaboration_legacy_writers SET gate_id=$2,token=$3 WHERE room_id=$1', [roomId, newGate, randomUUID()]);
    await button('Cabut gate yang diperiksa').click();
    await page.getByText(/Gate sudah berubah/).waitFor();
    assert.equal(gatePosts, 2);
    assert.equal((await db.query('SELECT gate_id FROM collaboration_legacy_writers WHERE room_id=$1', [roomId])).rows[0].gate_id, newGate);
    await button('Periksa gate penulis lama').click();
    await page.getByText(/Gate dibuat:/).waitFor();
    assert.equal(await button('Cabut gate yang diperiksa').isDisabled(), true);
    await page.getByRole('checkbox', { name: /Saya memahami provider/ }).check();
    await button('Cabut gate yang diperiksa').click();
    await page.getByText(/Gate dicabut/).waitFor();
    assert.equal(gatePosts, 3);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_legacy_writers WHERE room_id=$1', [roomId])).rows[0].n, 0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 0);
    assert.equal(providerCalls, 0);
    await button('Periksa antrean aktif').click();
    await page.getByText(/Tidak ada antrean aktif/).waitFor();
    await page.getByLabel('Pesan uji', { exact: true }).fill('@all dokumen browser');
    await page.getByLabel('Lampiran uji (gambar, PDF, TXT, MD, CSV, JSON)').setInputFiles({ name: 'dummy.txt', mimeType: 'text/plain', buffer: Buffer.from('dokumen browser uji') });
    let dropped = false;
    await page.route(`**/api/brainstorm/${roomId}/queue`, async (route) => {
      const request = route.request();
      const data = request.method() === 'POST' ? request.postDataJSON() : null;
      if (!dropped && data?.action === 'create') {
        const response = await route.fetch();
        assert.equal(response.status(), 200);
        dropped = true;
        await route.abort('failed');
      } else await route.continue();
    });
    await button('Simpan pesan uji').click();
    await page.getByText(/Koneksi atau permintaan gagal/).waitFor();
    assert.equal(dropped, true);
    assert.equal(providerCalls, 0);
    await page.reload();
    await chooseRoom();
    await button('Periksa ID terakhir').click();
    await page.getByText(/Lampiran: dummy.txt/).waitFor();
    assert.equal(providerCalls, 0);
    await button('Jalankan hingga berhenti').click();
    await page.getByText(/Giliran selesai. Selesaikan kesinambungan secara manual/).waitFor();
    assert.equal(providerCalls, 2);
    assert.match(JSON.stringify(bodies[1].messages), /Jawaban browser 1/);
    assert.match(JSON.stringify(bodies[1].messages), /dokumen browser uji/);
    await button('Selesaikan kesinambungan').click();
    await page.getByText(/Kesinambungan diproses/).waitFor();

    // Produce an incompressible PNG in the actual browser, larger than the compression threshold.
    const png = await page.evaluate(async () => {
      const canvas = document.createElement('canvas'); canvas.width = 600; canvas.height = 600;
      const ctx = canvas.getContext('2d'); const image = ctx.createImageData(600, 600);
      crypto.getRandomValues(image.data.subarray(0, 65536));
      for (let start = 65536; start < image.data.length; start += 65536) crypto.getRandomValues(image.data.subarray(start, Math.min(start + 65536, image.data.length)));
      for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
      ctx.putImageData(image, 0, 0);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
      return Array.from(new Uint8Array(await blob.arrayBuffer()));
    });
    assert.ok(png.length > 180 * 1024);
    await page.getByLabel('Pesan uji', { exact: true }).fill('@Talent Satu gambar');
    await page.getByLabel('Lampiran uji (gambar, PDF, TXT, MD, CSV, JSON)').setInputFiles({ name: 'dummy.png', mimeType: 'image/png', buffer: Buffer.from(png) });
    await button('Simpan pesan uji').click();
    await page.getByText(/Pesan tersimpan/).waitFor();
    await button('Jalankan hingga berhenti').click();
    await page.getByText(/Giliran selesai. Selesaikan kesinambungan secara manual/).waitFor();
    assert.equal(providerCalls, 3);
    assert.match(JSON.stringify(bodies[2].messages), /data:image\/jpeg;base64,/);
    await button('Selesaikan kesinambungan').click();
    await page.getByText(/Kesinambungan diproses/).waitFor();
    const counts = (await db.query("SELECT count(*) FILTER (WHERE role='user')::int AS users, count(*) FILTER (WHERE role='assistant')::int AS assistants FROM brainstorm_messages WHERE room_id=$1", [roomId])).rows[0];
    assert.deepEqual(counts, { users: 2, assistants: 3 });
    assert.equal((await db.query("SELECT attachment_text FROM brainstorm_messages WHERE room_id=$1 AND attachment_name='dummy.txt'", [roomId])).rows[0].attachment_text, 'dokumen browser uji');
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => mock.close(resolve));
    if (schemaCreated) {
      const images = await db.query('SELECT image_url FROM brainstorm_messages WHERE room_id=$1 AND image_url IS NOT NULL', [roomId]);
      for (const { image_url } of images.rows) if (/^\/uploads\/[0-9a-f-]+\.(jpg|jpeg|png|webp|gif)$/.test(image_url)) {
        await unlink(path.join(process.cwd(), 'public', 'uploads', path.basename(image_url))).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      }
      await db.query('DELETE FROM brainstorm_rooms WHERE id=$1', [roomId]);
      await db.query('DELETE FROM characters WHERE id=ANY($1::uuid[])', [ids]);
      await db.query('DELETE FROM api_providers WHERE id=$1', [providerId]);
      await db.query('DELETE FROM users WHERE id=$1', [userId]);
      await db.query('DROP TABLE collaboration_turn_messages, collaboration_turns, collaboration_job_participants, collaboration_legacy_bubbles, collaboration_legacy_participants, collaboration_legacy_writers, collaboration_jobs');
    }
    await db.end();
  }
});
