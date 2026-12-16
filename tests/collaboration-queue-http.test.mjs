import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID, randomBytes } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import pg from 'pg';
import { localQueueClient } from '../src/lib/collaborationQueue/localClient.ts';
import { runLocalQueue } from '../src/lib/collaborationQueue/localRunner.ts';
import { recoverLocalMissingMemoryRevision } from '../src/lib/collaborationQueue/localMemoryRevisionRecovery.ts';

// This destructive fixture is ONLY for a freshly created, isolated local DB.
const enabled = process.env.COLLABORATION_QUEUE_HTTP_TEST === '1';
const revisionTest = process.env.LOCAL_QUEUE_HTTP_REVISION_TEST === '1';
const routeTest = process.env.LOCAL_QUEUE_HTTP_DELETE_ROUTE_TEST === '1';
const dbUrl = process.env.LOCAL_QUEUE_HTTP_DATABASE_URL;
const origin = process.env.LOCAL_QUEUE_HTTP_ORIGIN;
if (enabled) {
  const db = new URL(dbUrl ?? '');
  const web = new URL(origin ?? '');
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(db.hostname) || db.pathname !== '/queue_http_test' || db.search || db.hash ||
      !['postgres:', 'postgresql:'].includes(db.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(web.hostname) || web.protocol !== 'http:' || web.pathname !== '/' || web.search || web.hash) {
    throw new Error('This test requires a dedicated local queue_http_test database and local HTTP server');
  }
}

test('experimental HTTP API exercises authentication, idempotency, serial turns and recovery', { skip: !enabled, timeout: 120000 }, async () => {
  const db = new pg.Client({ connectionString: dbUrl });
  const userId = randomUUID(), otherUserId = randomUUID(), roomId = randomUUID(), otherRoomId = randomUUID(), providerId = randomUUID();
  const ids = [randomUUID(), randomUUID()];
  const extraIds = [randomUUID(), randomUUID(), randomUUID()];
  const uiCharacterId = randomUUID();
  const token = randomBytes(32).toString('hex'), otherToken = randomBytes(32).toString('hex');
  const sessionHash = (s) => createHash('sha256').update(s).digest('hex');
  let heldResponse, markCalled, holdNext = false, holdCall = null;
  let providerCalls = 0, failProviderCall = null, failProviderStatus = 400;
  let replyOverrideCall = null, replyOverrideText = '', secondQuotaCall = null;
  let holdModelList = false, releaseModelList, modelListStarted;
  let modelListCalls = 0, quotaModelListCall = null;
  const modelListKeys = [];
  const providerBodies = [];
  const mock = createServer(async (req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      const modelCallNumber = ++modelListCalls;
      modelListKeys.push(req.headers.authorization);
      if (holdModelList) {
        holdModelList = false;
        await new Promise((resolve) => { releaseModelList = resolve; modelListStarted(); });
      }
      if (modelCallNumber === quotaModelListCall) {
        res.writeHead(429, { 'Content-Type': 'application/json' }); res.end('{}'); return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'new-mock-model' }] }));
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    providerBodies.push(JSON.parse(body));
    const callNumber = ++providerCalls;
    if (holdNext || callNumber === holdCall) {
      holdNext = false; holdCall = null;
      await new Promise((resolve) => { heldResponse = resolve; markCalled(); });
    }
    if (callNumber === secondQuotaCall) { res.writeHead(429, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
    if (callNumber === failProviderCall) {
      if (failProviderStatus === 'disconnect') { res.destroy(); return; }
      if (failProviderStatus === 'invalid-json') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{invalid'); return; }
      if (failProviderStatus === 'empty-json') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{}'); return; }
      res.writeHead(failProviderStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'mock failure' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    const content = callNumber === replyOverrideCall ? replyOverrideText : `Jawaban contoh nomor ${callNumber}.`;
    res.end(JSON.stringify({ choices: [{ message: { content } }] }));
  });
  const base = `${origin}/api/brainstorm/${roomId}/queue`;
  const auth = `aisherly_session=${token}`;
  const http = async (method, body, cookie = auth, target = base, suppliedOrigin = origin) => {
    const response = await fetch(target, { method, headers: { ...(cookie ? { cookie } : {}), ...(suppliedOrigin ? { origin: suppliedOrigin } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000) });
    return { status: response.status, json: await response.json() };
  };
  let schemaCreated = false, revisionSchemaCreated = false, uploadedFilePath = null;
  try {
    await db.connect();
    const testPage = await fetch(`${origin}/dev/collaboration-queue`, { signal: AbortSignal.timeout(30000) });
    assert.equal(testPage.status, 200);
    assert.match(await testPage.text(), /Uji lokal antrean kolaborasi/);
    // Trigger regular test DB initialization with an invalid test-only cookie.
    await http('GET', null, 'aisherly_session=invalid');
    const count = await db.query("SELECT (SELECT count(*) FROM users)::int AS users, to_regclass('public.collaboration_jobs') AS jobs, to_regclass('public.collaboration_room_creation_requests') AS room_requests, to_regclass('public.collaboration_legacy_resolutions') AS resolutions");
    if (count.rows[0].users !== 0 || count.rows[0].jobs !== null || count.rows[0].room_requests !== null || count.rows[0].resolutions !== null) throw new Error('Refusing to use a nonempty or previously prepared database');
    await db.query(await readFile(new URL('../src/lib/collaborationQueue/schema.sql', import.meta.url), 'utf8'));
    schemaCreated = true;
    if (revisionTest) {
      await db.query(await readFile(new URL('./fixtures/memory-toggle-version.sql', import.meta.url), 'utf8'));
      revisionSchemaCreated = true;
    }
    await new Promise((resolve) => mock.listen(0, '127.0.0.1', resolve));
    const mockUrl = `http://127.0.0.1:${mock.address().port}/v1`;
    for (const [id, email, session] of [[userId, 'queue-test-one@example.invalid', token], [otherUserId, 'queue-test-two@example.invalid', otherToken]]) {
      await db.query("INSERT INTO users(id,email,password_hash) VALUES($1,$2,'local-test-only')", [id, email]);
      await db.query("INSERT INTO sessions(id,user_id,expires_at) VALUES($1,$2,now()+interval '1 hour')", [sessionHash(session), id]);
    }
    await db.query("INSERT INTO api_providers(id,user_id,type,label,model,base_url,is_default) VALUES($1,$2,'custom','mock','mock-model',$3,true)", [providerId, userId, mockUrl]);
    for (const [index, id] of ids.entries()) {
      await db.query('INSERT INTO characters(id,user_id,name,provider_id) VALUES($1,$2,$3,$4)', [id, userId, ['Sherly', 'Arka'][index], providerId]);
    }
    await db.query('UPDATE characters SET memory_enabled=true WHERE id=$1', [ids[0]]);
    for (const room of [roomId, otherRoomId]) await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [room, userId]);
    for (const id of ids) await db.query('INSERT INTO brainstorm_room_members(id,room_id,character_id,created_at) VALUES($1,$2,$3,clock_timestamp())', [randomUUID(), roomId, id]);
    assert.equal((await http('GET', null, null)).status, 404);
    assert.equal((await http('GET', null, `aisherly_session=${otherToken}`)).status, 404);
    assert.equal((await http('POST', { action: 'create', jobId: randomUUID(), content: '@all test' }, auth, base, 'http://evil.example')).status, 403);

    // Old membership-changing endpoints are disabled only in the isolated test mode.
    assert.equal((await http('POST', { mode: 'scene', title: 'blocked', characterIds: ids }, auth, `${origin}/api/brainstorm`)).status, 409);
    assert.equal((await http('DELETE', null, auth, `${origin}/api/characters/${ids[0]}`)).status, 409);
    const charUrl = `${origin}/api/characters/${uiCharacterId}/local-idle-delete`;
    assert.equal((await http('POST', { expectedUserId: userId, confirm: true }, null, charUrl)).status, 404);
    assert.equal((await http('POST', { expectedUserId: userId, confirm: true }, auth, charUrl, 'http://evil.example')).status, 403);
    assert.equal((await http('POST', { expectedUserId: userId }, auth, charUrl)).status, 400);
    assert.equal((await http('POST', { expectedUserId: otherUserId, confirm: true }, auth, charUrl)).status, 409);
    assert.equal((await http('POST', { expectedUserId: otherUserId, confirm: true }, `aisherly_session=${otherToken}`, charUrl)).status, 404);

    // The separate local creation adapter validates owner, origin, ordering and lock contention.
    const createRoomUrl = `${origin}/api/brainstorm/local-create`;
    const createBody = { expectedUserId: userId, requestId: randomUUID(), mode: 'brainstorm', title: '  Ruang dummy  ', characterIds: [ids[1], ids[0]], sceneCanonical: true };
    const recoveryUrl = `${createRoomUrl}?requestId=${createBody.requestId}&expectedUserId=${userId}`;
    assert.equal((await http('GET', null, null, recoveryUrl)).status, 404);
    assert.equal((await http('GET', null, auth, createRoomUrl)).status, 400);
    assert.equal((await http('GET', null, auth, `${recoveryUrl}&requestId=${createBody.requestId}`)).status, 400);
    assert.deepEqual((await http('GET', null, auth, recoveryUrl)).json, { status: 'unknown' });
    assert.equal((await http('POST', createBody, null, createRoomUrl)).status, 404);
    assert.equal((await http('POST', { ...createBody, requestId: undefined }, auth, createRoomUrl)).status, 400);
    assert.equal((await http('POST', createBody, auth, createRoomUrl, 'http://evil.example')).status, 403);
    assert.equal((await http('POST', createBody, `aisherly_session=${otherToken}`, createRoomUrl)).status, 409);
    assert.equal((await http('POST', { ...createBody, expectedUserId: otherUserId }, `aisherly_session=${otherToken}`, createRoomUrl)).status, 404);
    assert.equal((await http('POST', { ...createBody, characterIds: [ids[0]] }, auth, createRoomUrl)).status, 400);
    assert.equal((await http('POST', { ...createBody, characterIds: [ids[0], ids[0].toUpperCase()] }, auth, createRoomUrl)).status, 400);
    assert.equal((await http('POST', { ...createBody, mode: 'meetup' }, auth, createRoomUrl)).status, 400);
    assert.equal((await http('POST', { ...createBody, characterIds: ['bad', ids[0]] }, auth, createRoomUrl)).status, 400);
    const roomsBeforeBusy = (await db.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE user_id=$1', [userId])).rows[0].n;
    await db.query('BEGIN');
    try {
      await db.query('SELECT pg_advisory_xact_lock(1095320138, hashtext($1))', [userId]);
      assert.equal((await http('POST', createBody, auth, createRoomUrl)).status, 409);
    } finally { await db.query('ROLLBACK'); }
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE user_id=$1', [userId])).rows[0].n, roomsBeforeBusy);
    // A not-yet-committed request is not visible and must remain unknown.
    const inFlightId = randomUUID(), inFlightRoom = randomUUID();
    await db.query('BEGIN');
    try {
      await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [inFlightRoom, userId]);
      await db.query("INSERT INTO collaboration_room_creation_requests(user_id,request_id,payload_hash,room_id) VALUES($1,$2,'dummy',$3)", [userId, inFlightId, inFlightRoom]);
      assert.deepEqual((await http('GET', null, auth, `${createRoomUrl}?requestId=${inFlightId}&expectedUserId=${userId}`)).json, { status: 'unknown' });
    } finally { await db.query('ROLLBACK'); }
    const createdLocalRoom = await http('POST', createBody, auth, createRoomUrl);
    assert.equal(createdLocalRoom.status, 201);
    const createdRoom = createdLocalRoom.json.roomId;
    // Simulate losing the response: GET recovers only the result, never the payload.
    const recovery = await http('GET', null, auth, recoveryUrl);
    assert.deepEqual(recovery.json, { status: 'created', roomId: createdRoom });
    assert.equal((await http('GET', null, `aisherly_session=${otherToken}`, recoveryUrl)).status, 409);
    assert.deepEqual((await http('GET', null, `aisherly_session=${otherToken}`, `${createRoomUrl}?requestId=${createBody.requestId}&expectedUserId=${otherUserId}`)).json, { status: 'unknown' });
    const recoveryResponse = await fetch(recoveryUrl, { headers: { cookie: auth } });
    assert.equal(recoveryResponse.headers.get('cache-control'), 'no-store');
    const replay = await http('POST', createBody, auth, createRoomUrl);
    assert.deepEqual(replay.json, { roomId: createdRoom, existing: true });
    assert.equal(replay.status, 200);
    assert.equal((await http('POST', { ...createBody, title: 'Berbeda' }, auth, createRoomUrl)).status, 409);
    assert.equal((await http('POST', { ...createBody, characterIds: [...createBody.characterIds].reverse() }, auth, createRoomUrl)).status, 409);
    const createdRow = (await db.query('SELECT user_id,mode,title,scene_canonical FROM brainstorm_rooms WHERE id=$1', [createdRoom])).rows[0];
    assert.deepEqual(createdRow, { user_id: userId, mode: 'brainstorm', title: 'Ruang dummy', scene_canonical: false });
    assert.deepEqual((await db.query('SELECT character_id FROM brainstorm_room_members WHERE room_id=$1 ORDER BY created_at', [createdRoom])).rows.map(row => row.character_id), [ids[1], ids[0]]);
    await db.query('DELETE FROM brainstorm_rooms WHERE id=$1', [createdRoom]);
    assert.deepEqual((await http('GET', null, auth, recoveryUrl)).json, { status: 'unavailable' });
    assert.equal((await http('POST', createBody, auth, createRoomUrl)).status, 410);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=$1', [createdRoom])).rows[0].n, 0);
    const createdScene = await http('POST', { expectedUserId: userId, requestId: randomUUID(), mode: 'scene', sceneCanonical: true, characterIds: [ids[0]] }, auth, createRoomUrl);
    assert.equal(createdScene.status, 201);
    assert.deepEqual((await db.query('SELECT title,scene_canonical FROM brainstorm_rooms WHERE id=$1', [createdScene.json.roomId])).rows[0], { title: 'Adegan Baru', scene_canonical: true });
    await db.query('DELETE FROM brainstorm_rooms WHERE id=$1', [createdScene.json.roomId]);

    // Reject unsupported documents and images owned by another account before saving anything.
    const foreignImageId = randomUUID(), ownedImageId = randomUUID();
    const imageData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/6ioAAAAASUVORK5CYII=';
    for (const [attachmentId, owner] of [[foreignImageId, otherUserId], [ownedImageId, userId]]) {
      await db.query("INSERT INTO attachments(id,user_id,mime_type,data,bytes) VALUES($1,$2,'image/png',$3,$4)", [attachmentId, owner, imageData, Buffer.from(imageData, 'base64').length]);
    }
    assert.equal((await http('POST', { action: 'create', jobId: randomUUID(), content: '@all', attachmentName: 'bad.docx', attachmentText: 'tidak didukung' })).status, 400);
    assert.equal((await http('POST', { action: 'create', jobId: randomUUID(), content: '@all', imageUrl: `/api/attachments/${foreignImageId}` })).status, 400);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 0);

    // Once committed, a replay survives removal of the source image, while
    // changed payloads and new requests never bypass the image ownership check.
    const imageRoom = randomUUID(), replayImageJob = randomUUID(), replayImageId = randomUUID(), replayImage = `/api/attachments/${replayImageId}`;
    await db.query("INSERT INTO attachments(id,user_id,mime_type,data,bytes) VALUES($1,$2,'image/png',$3,$4)", [replayImageId, userId, imageData, Buffer.from(imageData, 'base64').length]);
    await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [imageRoom, userId]);
    await db.query('INSERT INTO brainstorm_room_members(id,room_id,character_id) VALUES($1,$2,$3)', [randomUUID(), imageRoom, ids[0]]);
    const imageBase = `${origin}/api/brainstorm/${imageRoom}/queue`;
    const imageBody = { action: 'create', jobId: replayImageJob, content: '@Sherly lihat', imageUrl: replayImage };
    const imageCreated = await http('POST', imageBody, auth, imageBase);
    assert.equal(imageCreated.status, 200);
    assert.equal(imageCreated.json.created.existing, false);
    await db.query('DELETE FROM attachments WHERE id=$1', [replayImageId]);
    const imageReplay = await http('POST', imageBody, auth, imageBase);
    assert.equal(imageReplay.status, 200);
    assert.equal(imageReplay.json.created.existing, true);
    assert.equal(imageReplay.json.created.userMessageId, imageCreated.json.created.userMessageId);
    assert.equal((await http('POST', { ...imageBody, content: 'berbeda' }, auth, imageBase)).status, 409);
    assert.equal((await http('POST', { ...imageBody, jobId: randomUUID() }, auth, imageBase)).status, 400);
    assert.equal((await http('POST', imageBody, `aisherly_session=${otherToken}`, imageBase)).status, 404);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [imageRoom])).rows[0].n, 1);
    assert.equal(providerCalls, 0);
    await db.query('DELETE FROM brainstorm_rooms WHERE id=$1', [imageRoom]);

    // Replaying the same HTTP request after a rename must retain its original
    // mention snapshot instead of resolving a different set or creating again.
    const mentionRoom = randomUUID(), mentionJob = randomUUID();
    await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [mentionRoom, userId]);
    await db.query('INSERT INTO brainstorm_room_members(id,room_id,character_id) VALUES($1,$2,$3)', [randomUUID(), mentionRoom, ids[0]]);
    const mentionBase = `${origin}/api/brainstorm/${mentionRoom}/queue`;
    const mentionBody = { action: 'create', jobId: mentionJob, content: '@Sherly halo' };
    assert.equal((await http('POST', mentionBody, auth, mentionBase)).json.created.existing, false);
    await db.query("UPDATE characters SET name='Renamed dummy' WHERE id=$1", [ids[0]]);
    try {
      assert.equal((await http('POST', mentionBody, auth, mentionBase)).json.created.existing, true);
      assert.deepEqual((await http('GET', null, auth, `${mentionBase}?jobId=${mentionJob}`)).json.queue.turns.map(turn => turn.characterId), [ids[0]]);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [mentionRoom])).rows[0].n, 1);
    } finally {
      await db.query("UPDATE characters SET name='Sherly' WHERE id=$1", [ids[0]]);
      await db.query('DELETE FROM brainstorm_rooms WHERE id=$1', [mentionRoom]);
    }

    // Exercise the actual DELETE routes only with the extra local-only flag.
    // The normal app never sends this experimental expected-account header.
    const routeDelete = async (target, cookie = auth, expected = userId, requestOrigin = origin) => {
      const response = await fetch(target, { method: 'DELETE', headers: { ...(cookie ? { cookie } : {}), ...(requestOrigin ? { origin: requestOrigin } : {}), ...(expected ? { 'x-local-expected-user-id': expected } : {}) }, signal: AbortSignal.timeout(30000) });
      return { status: response.status, json: await response.json() };
    };
    if (!routeTest) {
      assert.equal((await routeDelete(`${origin}/api/characters/${ids[0]}`)).status, 409, 'missing route flag keeps the original local fence');
      assert.equal((await db.query('SELECT count(*)::int AS n FROM characters WHERE id=$1', [ids[0]])).rows[0].n, 1);
    }
    if (routeTest) {
      const idleRoom = randomUUID(), idleMessage = randomUUID();
      await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [idleRoom, userId]);
      await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','dummy delete')", [idleMessage, idleRoom]);
      const history = `${origin}/api/brainstorm/${idleRoom}/messages`, room = `${origin}/api/brainstorm/${idleRoom}`;
      assert.equal((await routeDelete(history, auth, userId, 'http://evil.example')).status, 403);
      assert.equal((await routeDelete(history, null)).status, 404);
      assert.equal((await routeDelete(history, auth, null)).status, 409);
      assert.equal((await routeDelete(history, auth, otherUserId)).status, 409);
      assert.equal((await routeDelete(history, `aisherly_session=${otherToken}`, otherUserId)).status, 404);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [idleRoom])).rows[0].n, 1);
      assert.deepEqual(await routeDelete(history), { status: 200, json: { ok: true } });
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [idleRoom])).rows[0].n, 0);
      assert.deepEqual(await routeDelete(room), { status: 200, json: { ok: true } });
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=$1', [idleRoom])).rows[0].n, 0);
    }

    const deleteRouteCharacter = randomUUID();
    if (routeTest) {
      await db.query("INSERT INTO characters(id,user_id,name) VALUES($1,$2,'Route deletion dummy')", [deleteRouteCharacter, userId]);
      for (const room of [roomId, otherRoomId]) await db.query('INSERT INTO brainstorm_room_members(id,room_id,character_id) VALUES($1,$2,$3)', [randomUUID(), room, deleteRouteCharacter]);
      const characterRoute = `${origin}/api/characters/${deleteRouteCharacter}`;
      assert.equal((await routeDelete(characterRoute, auth, userId, 'http://evil.example')).status, 403);
      assert.equal((await routeDelete(characterRoute, null)).status, 404);
      assert.equal((await routeDelete(characterRoute, auth, null)).status, 409);
      assert.equal((await routeDelete(characterRoute, auth, otherUserId)).status, 409);
      assert.equal((await routeDelete(characterRoute, `aisherly_session=${otherToken}`, otherUserId)).status, 404);
      // Owner membership change in progress must block deletion, even when all
      // currently visible rooms are idle.
      await db.query('BEGIN');
      try {
        await db.query('SELECT pg_advisory_xact_lock(1095320138, hashtext($1))', [userId]);
        assert.equal((await routeDelete(characterRoute)).status, 409);
      } finally { await db.query('ROLLBACK'); }
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE character_id=$1', [deleteRouteCharacter])).rows[0].n, 2);
    }

    // Simulated fenced legacy operation blocks a new queued message at the API.
    const gateId = randomUUID(), secret = randomUUID();
    const mutationUrl = `${origin}/api/brainstorm/${roomId}/idle-mutations`;
    const gateUrl = `${origin}/api/brainstorm/${roomId}/legacy-writer`;
    await db.query('INSERT INTO collaboration_legacy_writers(room_id,gate_id,token) VALUES($1,$2,$3)', [roomId, gateId, secret]);
    if (routeTest) {
      assert.equal((await routeDelete(`${origin}/api/brainstorm/${roomId}/messages`)).status, 409);
      assert.equal((await routeDelete(`${origin}/api/brainstorm/${roomId}`)).status, 409);
      assert.equal((await routeDelete(`${origin}/api/characters/${deleteRouteCharacter}`)).status, 409);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE character_id=$1', [deleteRouteCharacter])).rows[0].n, 2);
    }
    assert.equal((await http('POST', { action: 'create', jobId: randomUUID(), content: '@all bentrok' })).status, 409);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 0);
    assert.equal((await http('POST', { action: 'clear_history', confirm: true }, auth, mutationUrl)).status, 409);
    assert.equal((await http('POST', { action: 'delete_room', confirm: true }, auth, mutationUrl)).status, 409);
    assert.equal((await http('POST', { action: 'clear_history', confirm: true }, `aisherly_session=${otherToken}`, mutationUrl)).status, 404);
    assert.equal((await http('POST', { action: 'delete_room', confirm: true }, auth, mutationUrl, 'http://evil.example')).status, 403);
    assert.equal((await http('POST', { action: 'clear_history' }, auth, mutationUrl)).status, 400);
    assert.equal((await http('POST', { action: 'clear_history', confirm: true, expectedUserId: otherUserId }, auth, mutationUrl)).status, 409);
    assert.equal((await http('POST', { action: 'unexpected', confirm: true }, auth, mutationUrl)).status, 400);
    assert.equal((await http('GET', null, null, gateUrl)).status, 404);
    assert.equal((await http('GET', null, `aisherly_session=${otherToken}`, gateUrl)).status, 404);
    assert.equal((await http('POST', { gateId, confirmProviderMayStillRun: true }, `aisherly_session=${otherToken}`, gateUrl)).status, 404);
    assert.equal((await http('POST', { gateId, confirmProviderMayStillRun: true }, auth, gateUrl, 'http://evil.example')).status, 403);
    assert.equal((await http('GET', null, auth, `${gateUrl}?gateId=bad`)).status, 400);
    assert.equal((await http('GET', null, auth, `${gateUrl}?gateId=${gateId}`)).json.resolution, 'active');
    assert.equal((await http('GET', null, auth, `${gateUrl}?gateId=${gateId}&expectedUserId=${randomUUID()}`)).status, 409);
    assert.equal((await http('POST', { gateId, expectedUserId: randomUUID(), confirmProviderMayStillRun: true }, auth, gateUrl)).status, 409);
    assert.equal((await http('GET', null, auth, `${gateUrl}?gateId=${gateId}`)).json.resolution, 'active');
    assert.equal((await http('GET', null, `aisherly_session=${otherToken}`, `${gateUrl}?gateId=${gateId}`)).status, 404);
    assert.equal((await http('GET', null, auth, `${gateUrl}?gateId=${randomUUID()}`)).json.resolution, 'unknown');
    const gateStatus = await http('GET', null, auth, gateUrl);
    assert.equal(gateStatus.json.gate.gateId, gateId);
    assert.match(gateStatus.json.warning, /provider.*masih berjalan/i);
    assert.equal(JSON.stringify(gateStatus.json).includes(secret), false);
    assert.equal((await http('POST', { gateId }, auth, gateUrl)).status, 400);
    assert.equal((await http('POST', { gateId: 'bad', confirmProviderMayStillRun: true }, auth, gateUrl)).status, 400);
    assert.equal((await http('POST', { gateId: randomUUID(), confirmProviderMayStillRun: true }, auth, gateUrl)).status, 409);
    assert.equal((await http('GET', null, auth, gateUrl)).json.gate.gateId, gateId);
    assert.equal((await http('POST', { gateId, confirmProviderMayStillRun: true }, auth, gateUrl)).json.revoked, true);
    const receipt = await http('GET', null, auth, `${gateUrl}?gateId=${gateId}`);
    assert.equal(receipt.json.resolution, 'revoked');
    assert.match(receipt.json.warning, /provider.*masih berjalan/i);
    assert.equal(JSON.stringify(receipt.json).includes(secret), false);
    assert.equal((await http('POST', { gateId, confirmProviderMayStillRun: true }, auth, gateUrl)).status, 409);
    assert.equal((await http('GET', null, auth, gateUrl)).json.gate, null);
    if (routeTest) {
      assert.deepEqual(await routeDelete(`${origin}/api/characters/${deleteRouteCharacter}`), { status: 200, json: { ok: true } });
      assert.equal((await db.query('SELECT count(*)::int AS n FROM characters WHERE id=$1', [deleteRouteCharacter])).rows[0].n, 0);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE character_id=$1', [deleteRouteCharacter])).rows[0].n, 0);
    }
    assert.equal(providerCalls, 0);

    // Real local HTTP and PostgreSQL behind a React/jsdom panel (not a real browser).
    const { JSDOM } = await import('jsdom');
    const React = (await import('react')).default;
    const originalFetch = globalThis.fetch;
    const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: origin });
    globalThis.window = dom.window; globalThis.document = dom.window.document;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: dom.window.navigator });
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const { render, screen, fireEvent, cleanup } = await import('@testing-library/react');
    const { LegacyGatePanel } = await import('../src/app/dev/collaboration-queue/legacy-gate-panel.tsx');
    let postCount = 0, loseResponse = true;
    globalThis.fetch = async (url, init = {}) => {
      const response = await originalFetch(new URL(url, origin), { ...init, headers: { ...init.headers, cookie: auth, origin }, signal: AbortSignal.timeout(30000) });
      if (init.method === 'POST') {
        postCount++;
        if (loseResponse) { loseResponse = false; assert.equal(response.status, 200); throw new Error('response lost after commit'); }
      }
      return response;
    };
    const clickGate = (name) => fireEvent.click(screen.getByRole('button', { name }));
    const inspectGate = async () => { clickGate('Periksa gate penulis lama'); await screen.findByText(/Gate dibuat:/); };
    const confirmGate = () => fireEvent.click(screen.getByRole('checkbox'));
    try {
      // Simulate a committed room creation with its HTTP response lost,
      // unmount/remount the panel and recover using only the saved request ID.
      const { RoomCreatePanel } = await import('../src/app/dev/collaboration-queue/room-create-panel.tsx');
      let roomPosts = 0;
      globalThis.fetch = async (url, init = {}) => {
        const response = await originalFetch(new URL(url, origin), { ...init, headers: { ...init.headers, cookie: auth, origin }, signal: AbortSignal.timeout(30000) });
        if (init.method === 'POST') { roomPosts++; assert.equal(response.status, 201); throw new Error('response lost after commit'); }
        return response;
      };
      const panel = render(React.createElement(RoomCreatePanel));
      await screen.findByText(/Hanya karakter dummy lokal/);
      await (await import('@testing-library/react')).waitFor(() => assert.equal(screen.getByRole('button', { name: 'Buat ruang dummy' }).disabled, false));
      fireEvent.change(screen.getByLabelText('UUID anggota uji (sesuai urutan)'), { target: { value: ids[0] } });
      fireEvent.click(screen.getByRole('button', { name: 'Buat ruang dummy' }));
      await screen.findByText(/Respons hilang/);
      const savedId = JSON.parse(dom.window.sessionStorage.getItem('local-room-create-request')).requestId;
      assert.ok(savedId);
      assert.equal(roomPosts, 1);
      panel.unmount();
      render(React.createElement(RoomCreatePanel));
      await screen.findByText(/Ada permintaan sebelumnya/);
      fireEvent.click(screen.getByRole('button', { name: 'Periksa hasil ruang' }));
      await screen.findByText(/Ruang terkonfirmasi/);
      const recoveredRoom = (await db.query('SELECT room_id FROM collaboration_room_creation_requests WHERE user_id=$1 AND request_id=$2', [userId, savedId])).rows[0].room_id;
      assert.ok(recoveredRoom);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE room_id=$1', [recoveredRoom])).rows[0].n, 1);
      assert.equal(roomPosts, 1);
      cleanup(); dom.window.sessionStorage.removeItem('local-room-create-request');
      await db.query('DELETE FROM brainstorm_rooms WHERE id=$1', [recoveredRoom]);
      globalThis.fetch = async (url, init = {}) => {
        const response = await originalFetch(new URL(url, origin), { ...init, headers: { ...init.headers, cookie: auth, origin }, signal: AbortSignal.timeout(30000) });
        if (init.method === 'POST') {
          postCount++;
          if (loseResponse) { loseResponse = false; assert.equal(response.status, 200); throw new Error('response lost after commit'); }
        }
        return response;
      };
      const firstGate = randomUUID();
      await db.query('INSERT INTO collaboration_legacy_writers(room_id,gate_id,token) VALUES($1,$2,$3)', [roomId, firstGate, randomUUID()]);
      const gatePanel = render(React.createElement(LegacyGatePanel, { roomId }));
      await inspectGate();
      assert.equal(screen.getByRole('button', { name: 'Cabut gate yang diperiksa' }).disabled, true);
      confirmGate(); clickGate('Cabut gate yang diperiksa');
      await screen.findByText(/Hasil pencabutan belum pasti/);
      assert.equal(postCount, 1);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_legacy_writers WHERE room_id=$1', [roomId])).rows[0].n, 0);
      gatePanel.unmount();
      render(React.createElement(LegacyGatePanel, { roomId }));
      clickGate('Ambil ID gate tersimpan');
      await screen.findByText(/ID gate tersimpan ditemukan/);
      clickGate('Periksa hasil gate terakhir');
      await screen.findByText(/Pencabutan gate terakhir tercatat/);
      assert.equal(postCount, 1);
      assert.match(screen.getByRole('status').textContent, /Provider mungkin masih berjalan/);
      clickGate('Periksa gate penulis lama');
      await screen.findByText(/Tidak ada gate saat pemeriksaan/);
      assert.equal(postCount, 1);

      const oldGate = randomUUID(), newGate = randomUUID();
      await db.query('INSERT INTO collaboration_legacy_writers(room_id,gate_id,token) VALUES($1,$2,$3)', [roomId, oldGate, randomUUID()]);
      await inspectGate(); confirmGate();
      await db.query('UPDATE collaboration_legacy_writers SET gate_id=$2,token=$3 WHERE room_id=$1', [roomId, newGate, randomUUID()]);
      clickGate('Cabut gate yang diperiksa');
      await screen.findByText(/Gate sudah berubah/);
      assert.equal(postCount, 2);
      assert.equal((await db.query('SELECT gate_id FROM collaboration_legacy_writers WHERE room_id=$1', [roomId])).rows[0].gate_id, newGate);
      assert.equal(screen.queryByRole('checkbox'), null);
      await inspectGate(); confirmGate(); clickGate('Cabut gate yang diperiksa');
      await screen.findByText(/Gate dicabut/);
      assert.equal(postCount, 3);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_legacy_writers WHERE room_id=$1', [roomId])).rows[0].n, 0);
      assert.equal(providerCalls, 0);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 0);
    } finally {
      cleanup(); dom.window.close(); globalThis.fetch = originalFetch;
      delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
    }

    // A separate dummy room verifies creation-time history selection, including
    // a legacy bubble timestamp in the future and a later backdated insert.
    const historyRoom = randomUUID(), futurePrior = randomUUID(), lateBackdated = randomUUID(), historyJob = randomUUID();
    await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [historyRoom, userId]);
    for (const characterId of ids) await db.query('INSERT INTO brainstorm_room_members(id,room_id,character_id,created_at) VALUES($1,$2,$3,clock_timestamp())', [randomUUID(), historyRoom, characterId]);
    await db.query("INSERT INTO brainstorm_messages(id,room_id,role,character_id,content,created_at) VALUES($1,$2,'assistant',$3,'future prior',clock_timestamp()+interval '1 second')", [futurePrior, historyRoom, ids[0]]);
    const historyBase = `${origin}/api/brainstorm/${historyRoom}/queue`;
    assert.equal((await http('POST', { action: 'create', jobId: historyJob, content: '@all history' }, auth, historyBase)).status, 200);
    await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content,created_at) VALUES($1,$2,'user','late backdated',clock_timestamp()-interval '2 minutes')", [lateBackdated, historyRoom]);
    assert.deepEqual((await db.query('SELECT history_snapshot_ids FROM collaboration_jobs WHERE id=$1', [historyJob])).rows[0].history_snapshot_ids, [futurePrior]);
    const historyStatus = await http('GET', null, auth, `${historyBase}?jobId=${historyJob}`);
    assert.equal(historyStatus.json.queue.contextIntegrity, null);
    assert.equal('history_snapshot_ids' in historyStatus.json.queue, false);
    assert.equal('history_snapshot_hash' in historyStatus.json.queue, false);
    const beforeHistoryEdit = providerCalls;
    await db.query("UPDATE brainstorm_messages SET content='edited prior' WHERE id=$1", [futurePrior]);
    assert.equal((await http('GET', null, auth, `${historyBase}?jobId=${historyJob}`)).json.queue.contextIntegrity, 'inconsistent');
    assert.equal((await http('POST', { action: 'step', jobId: historyJob, ordinal: 0, uncertaintyVersion: 0 }, auth, historyBase)).status, 409);
    assert.equal(providerCalls, beforeHistoryEdit);
    await db.query("UPDATE brainstorm_messages SET content='future prior' WHERE id=$1", [futurePrior]);
    assert.equal((await http('GET', null, auth, `${historyBase}?jobId=${historyJob}`)).json.queue.contextIntegrity, null);
    await db.query('DELETE FROM brainstorm_messages WHERE id=$1', [futurePrior]);
    assert.equal((await http('GET', null, auth, `${historyBase}?jobId=${historyJob}`)).json.queue.contextIntegrity, 'inconsistent');
    assert.equal((await http('POST', { action: 'step', jobId: historyJob, ordinal: 0, uncertaintyVersion: 0 }, auth, historyBase)).status, 409);
    assert.equal(providerCalls, 0);
    await db.query('DELETE FROM brainstorm_rooms WHERE id=$1', [historyRoom]);

    // Exercise the existing upload route and document extraction before queue creation.
    const docForm = new FormData();
    docForm.append('file', new File(['dokumen contoh'], 'ref.txt', { type: 'text/plain' }));
    const docUpload = await fetch(`${origin}/api/upload`, { method: 'POST', headers: { cookie: auth, origin }, body: docForm, signal: AbortSignal.timeout(30000) });
    assert.equal(docUpload.status, 200);
    const document = await docUpload.json();
    assert.equal(document.fileName, 'ref.txt');
    assert.equal(document.documentText, 'dokumen contoh');
    const jobId = randomUUID();
    const create = { action: 'create', jobId, content: '@all halo', attachmentName: document.fileName, attachmentText: document.documentText };
    const created = await http('POST', create);
    assert.equal(created.status, 200);
    assert.equal(created.json.created.existing, false);
    const repeat = await http('POST', create);
    assert.equal(repeat.json.created.existing, true);
    assert.equal(repeat.json.created.userMessageId, created.json.created.userMessageId);
    assert.equal((await http('POST', { ...create, content: '@all berubah' })).status, 409);
    assert.equal((await http('GET', null, auth, `${origin}/api/brainstorm/${otherRoomId}/queue?jobId=${jobId}`)).status, 404);
    assert.deepEqual((await http('GET')).json.queue.turns.map((t) => t.status), ['waiting', 'waiting']);
    // A modified source attachment cannot silently change the queued prompt.
    await db.query("UPDATE brainstorm_messages SET attachment_text='changed dummy text' WHERE id=$1", [created.json.created.userMessageId]);
    const changedSource = await http('GET', null, auth, `${base}?jobId=${jobId}`);
    assert.equal(changedSource.json.queue.contextIntegrity, 'inconsistent');
    assert.equal('expected_source_hash' in changedSource.json.queue, false);
    const sourceStep = await http('POST', { action: 'step', jobId, ordinal: 0, uncertaintyVersion: 0 });
    assert.equal(sourceStep.status, 409);
    assert.equal(sourceStep.json.code, 'QUEUE_CONTEXT_INTEGRITY');
    assert.equal(providerCalls, 0);
    await db.query('UPDATE brainstorm_messages SET attachment_text=$2 WHERE id=$1', [created.json.created.userMessageId, document.documentText]);
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.contextIntegrity, null);
    // Corrupt only the disposable fixture: one selected turn disappears.
    const missingTurn = (await db.query('DELETE FROM collaboration_turns WHERE job_id=$1 AND ordinal=1 RETURNING character_id', [jobId])).rows[0];
    for (let i = 0; i < 2; i++) {
      const warning = await http('GET', null, auth, `${base}?jobId=${jobId}`);
      assert.equal(warning.status, 200);
      assert.equal(warning.json.queue.contextIntegrity, 'inconsistent');
    }
    assert.equal((await http('GET', null, `aisherly_session=${otherToken}`, `${base}?jobId=${jobId}`)).status, 404);
    const blockedStep = await http('POST', { action: 'step', jobId, ordinal: 0, uncertaintyVersion: 0 });
    assert.equal(blockedStep.status, 409);
    assert.equal(blockedStep.json.code, 'QUEUE_CONTEXT_INTEGRITY');
    assert.equal(providerCalls, 0);
    assert.equal((await db.query('SELECT status FROM collaboration_turns WHERE job_id=$1 AND ordinal=0', [jobId])).rows[0].status, 'waiting');
    // Fixture restoration is not an application repair operation.
    await db.query("INSERT INTO collaboration_turns(job_id,ordinal,character_id,status) VALUES($1,1,$2,'waiting')", [jobId, missingTurn.character_id]);
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.contextIntegrity, null);
    // Same count and ordinals with a substituted identity must also fail.
    await db.query('UPDATE collaboration_turns SET character_id=$2 WHERE job_id=$1 AND ordinal=1', [jobId, randomUUID()]);
    const wrongIdentity = await http('GET', null, auth, `${base}?jobId=${jobId}`);
    assert.equal(wrongIdentity.json.queue.contextIntegrity, 'inconsistent');
    assert.equal('expected_turn_hash' in wrongIdentity.json.queue, false);
    assert.equal((await http('POST', { action: 'step', jobId, ordinal: 0, uncertaintyVersion: 0 })).status, 409);
    assert.equal(providerCalls, 0);
    await db.query('UPDATE collaboration_turns SET character_id=$2 WHERE job_id=$1 AND ordinal=1', [jobId, missingTurn.character_id]);
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.contextIntegrity, null);
    // A false completed marker must not finalize unfinished turns either.
    await db.query("UPDATE collaboration_jobs SET status='completed' WHERE id=$1", [jobId]);
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.contextIntegrity, 'inconsistent');
    const unfinishedFinalization = await http('POST', { action: 'finalize', jobId });
    assert.equal(unfinishedFinalization.status, 409);
    assert.equal(unfinishedFinalization.json.code, 'QUEUE_CONTEXT_INTEGRITY');
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [jobId])).rows[0].continuity_finalized_at, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [roomId])).rows[0].n, 0);
    await db.query("UPDATE collaboration_jobs SET status='active' WHERE id=$1", [jobId]);
    if (routeTest) {
      assert.equal((await routeDelete(`${origin}/api/brainstorm/${roomId}/messages`)).status, 409);
      assert.equal((await routeDelete(`${origin}/api/brainstorm/${roomId}`)).status, 409);
      assert.equal((await routeDelete(`${origin}/api/characters/${ids[0]}`)).status, 409);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM characters WHERE id=$1', [ids[0]])).rows[0].n, 1);
    }
    // Local opt-in disables the old writer and destructive history actions,
    // so they cannot overlap a queued job while integration is unfinished.
    assert.equal((await http('POST', { content: '@all duplicate' }, auth, `${origin}/api/brainstorm/${roomId}/chat`)).status, 409);
    assert.equal((await http('DELETE', null, auth, `${origin}/api/brainstorm/${roomId}/messages`)).status, 409);
    assert.equal((await http('DELETE', null, auth, `${origin}/api/brainstorm/${roomId}`)).status, 409);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1", [roomId])).rows[0].n, 1);
    // Different synthetic personal memories let us verify each talent's toggle
    // through the real prompt sent to the local mock provider.
    // Team notes are separate from personal memory and must not reach the
    // queued prompt regardless of either participant's memory toggle.
    await db.query("UPDATE characters SET team_role='TEAM_ROLE_SENTINEL', shared_team_memory='TEAM_NOTE_SENTINEL' WHERE id=ANY($1::uuid[])", [ids]);
    const memorySourceId = randomUUID();
    await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','sumber ingatan dummy')", [memorySourceId, otherRoomId]);
    for (const [index, characterId] of ids.entries()) {
      await db.query(`INSERT INTO character_continuity_memories
        (id,user_id,character_id,source_room_id,source_message_id,source_mode,continuity_status,title,summary,occurred_at)
        VALUES($1,$2,$3,$4,$5,'brainstorm','planning','dummy',$6,clock_timestamp())`,
        [randomUUID(), userId, characterId, otherRoomId, memorySourceId, index === 0 ? 'MEMORY_ENABLED_SENTINEL' : 'MEMORY_DISABLED_SENTINEL']);
      await db.query('UPDATE characters SET memory_summary=$2 WHERE id=$1', [characterId, index === 0 ? 'BOOK_ENABLED_SENTINEL' : 'BOOK_DISABLED_SENTINEL']);
    }
    const started = new Promise((resolve) => { markCalled = resolve; });
    holdNext = true;
    const first = http('POST', { action: 'step', jobId, ordinal: 0, uncertaintyVersion: 0 });
    let timer;
    try { await Promise.race([started, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('mock provider not reached')), 20000); })]); }
    finally { clearTimeout(timer); }
    assert.equal((await http('GET')).json.queue.turns[0].status, 'running');
    assert.equal((await http('POST', { action: 'clear_history', confirm: true }, auth, mutationUrl)).status, 409);
    assert.equal((await http('POST', { action: 'delete_room', confirm: true }, auth, mutationUrl)).status, 409);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 1);
    assert.equal((await http('POST', { action: 'step', jobId, ordinal: 0, uncertaintyVersion: 0 })).json.result.kind, 'running');
    assert.equal(providerCalls, 1);
    heldResponse(); heldResponse = undefined;
    assert.equal((await first).json.result.kind, 'succeeded');
    assert.equal((await http('POST', { action: 'step', jobId })).status, 400);
    assert.equal((await http('POST', { action: 'step', jobId, ordinal: 0, uncertaintyVersion: 0 })).json.result.kind, 'stale');
    assert.equal(providerCalls, 1);
    // A dummy prior reply becomes inconsistent. The following talent must not
    // call the provider, and the owner-scoped status explains why it stopped.
    const priorReplyId = (await db.query('SELECT message_id FROM collaboration_turn_messages WHERE job_id=$1 AND ordinal=0 AND bubble_index=0', [jobId])).rows[0].message_id;
    await db.query("UPDATE brainstorm_messages SET content='edited valid reply' WHERE id=$1", [priorReplyId]);
    const editedStatus = await http('GET', null, auth, `${base}?jobId=${jobId}`);
    assert.equal(editedStatus.json.queue.contextIntegrity, 'inconsistent');
    assert.doesNotMatch(JSON.stringify(editedStatus.json), /bubble_hash/);
    assert.equal(providerCalls, 1);
    await db.query("UPDATE brainstorm_messages SET content='Jawaban contoh nomor 1.' WHERE id=$1", [priorReplyId]);
    await db.query("UPDATE brainstorm_messages SET role='user' WHERE id=$1", [priorReplyId]);
    const blockedClaim = await http('POST', { action: 'step', jobId, ordinal: 1, uncertaintyVersion: 0 });
    assert.equal(blockedClaim.status, 409);
    assert.equal(blockedClaim.json.code, 'QUEUE_CONTEXT_INTEGRITY');
    const waitingTurn = (await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.turns[1];
    assert.equal(waitingTurn.status, 'waiting');
    assert.equal(waitingTurn.uncertaintyVersion, 0);
    // A separate dummy uncertainty simulates a context change after claim;
    // direct recovery must still reject damaged replies.
    await db.query("UPDATE collaboration_turns SET status='uncertain',uncertainty_reason='context_invalid',uncertainty_version=1 WHERE job_id=$1 AND ordinal=1", [jobId]);
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.turns[1].uncertaintyReason, 'context_invalid');
    assert.equal(providerCalls, 1);
    for (const choice of ['retry', 'skip']) {
      const blocked = await http('POST', { action: 'resolve', jobId, ordinal: 1, choice, uncertaintyVersion: 1, ...(choice === 'retry' ? { confirmProviderMayStillRun: true } : {}) });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json.code, 'QUEUE_CONTEXT_INTEGRITY');
      assert.equal(providerCalls, 1);
    }
    const stillUncertain = (await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.turns[1];
    assert.equal(stillUncertain.status, 'uncertain');
    assert.equal(stillUncertain.uncertaintyVersion, 1);
    assert.equal(stillUncertain.uncertaintyReason, 'context_invalid');
    await db.query("UPDATE brainstorm_messages SET role='assistant' WHERE id=$1", [priorReplyId]);
    assert.equal((await http('POST', { action: 'resolve', jobId, ordinal: 1, choice: 'retry', uncertaintyVersion: 1, confirmProviderMayStillRun: true })).json.changed, true);
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.turns[1].uncertaintyReason, null);
    assert.equal((await http('POST', { action: 'step', jobId, ordinal: 1, uncertaintyVersion: 1 })).json.result.kind, 'succeeded');
    assert.equal(providerCalls, 2);
    assert.match(JSON.stringify(providerBodies[1].messages), /Jawaban contoh nomor 1/);
    assert.match(JSON.stringify(providerBodies[1].messages), /dokumen contoh/);
    const firstPrompt = JSON.stringify(providerBodies[0].messages);
    const secondPrompt = JSON.stringify(providerBodies[1].messages);
    assert.match(firstPrompt, /MEMORY_ENABLED_SENTINEL/);
    assert.match(firstPrompt, /BOOK_ENABLED_SENTINEL/);
    assert.doesNotMatch(firstPrompt, /MEMORY_DISABLED_SENTINEL|BOOK_DISABLED_SENTINEL/);
    assert.doesNotMatch(secondPrompt, /MEMORY_DISABLED_SENTINEL|BOOK_DISABLED_SENTINEL|MEMORY_ENABLED_SENTINEL|BOOK_ENABLED_SENTINEL/);
    assert.doesNotMatch(firstPrompt, /TEAM_ROLE_SENTINEL|TEAM_NOTE_SENTINEL|MEMORI UTAMA TIM 1/);
    assert.doesNotMatch(secondPrompt, /TEAM_ROLE_SENTINEL|TEAM_NOTE_SENTINEL|MEMORI UTAMA TIM 1/);
    assert.match(firstPrompt, /Sherly/); assert.match(firstPrompt, /Arka/);
    assert.match(secondPrompt, /Sherly/); assert.match(secondPrompt, /Arka/);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM characters WHERE id=ANY($1::uuid[]) AND shared_team_memory='TEAM_NOTE_SENTINEL'", [ids])).rows[0].n, 2);
    await db.query("UPDATE characters SET team_role='',shared_team_memory='' WHERE id=ANY($1::uuid[])", [ids]);
    await db.query('DELETE FROM brainstorm_messages WHERE id=$1', [memorySourceId]);
    await db.query("UPDATE characters SET memory_summary='' WHERE id=ANY($1::uuid[])", [ids]);
    const done = await http('GET', null, auth, `${base}?jobId=${jobId}`);
    assert.equal(done.json.queue.status, 'completed');
    assert.deepEqual(done.json.queue.turns.map((t) => t.status), ['succeeded', 'succeeded']);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [roomId])).rows[0].n, 2);
    assert.equal((await http('GET')).json.queue.continuityFinalized, false);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [roomId])).rows[0].n, 0);
    assert.equal((await http('POST', { action: 'clear_history', confirm: true }, auth, mutationUrl)).status, 409);
    // Lose a completed turn row and its link, then restore the disposable
    // fixture so the remaining end-to-end test can continue normally.
    const completedLinks = (await db.query('SELECT bubble_index,message_id FROM collaboration_turn_messages WHERE job_id=$1 AND ordinal=1 ORDER BY bubble_index', [jobId])).rows;
    const completedTurn = (await db.query('DELETE FROM collaboration_turns WHERE job_id=$1 AND ordinal=1 RETURNING character_id,bubble_count,bubble_hash', [jobId])).rows[0];
    for (let i = 0; i < 2; i++) assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.contextIntegrity, 'inconsistent');
    const missingTurnFinalization = await http('POST', { action: 'finalize', jobId });
    assert.equal(missingTurnFinalization.status, 409);
    assert.equal(missingTurnFinalization.json.code, 'QUEUE_CONTEXT_INTEGRITY');
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [jobId])).rows[0].continuity_finalized_at, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [roomId])).rows[0].n, 0);
    assert.equal(providerCalls, 2);
    await db.query("INSERT INTO collaboration_turns(job_id,ordinal,character_id,status,bubble_count,bubble_hash) VALUES($1,1,$2,'succeeded',$3,$4)", [jobId, completedTurn.character_id, completedTurn.bubble_count, completedTurn.bubble_hash]);
    for (const link of completedLinks) await db.query('INSERT INTO collaboration_turn_messages(job_id,ordinal,bubble_index,message_id) VALUES($1,1,$2,$3)', [jobId, link.bubble_index, link.message_id]);
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.contextIntegrity, 'consistent');
    // Corrupt only a dummy role, check that finalization fails closed, then
    // restore the fixture to continue the ordinary successful test.
    const replyId = (await db.query('SELECT message_id FROM collaboration_turn_messages WHERE job_id=$1 AND ordinal=0 AND bubble_index=0', [jobId])).rows[0].message_id;
    await db.query("UPDATE brainstorm_messages SET role='user' WHERE id=$1", [replyId]);
    const blockedFinalization = await http('POST', { action: 'finalize', jobId });
    assert.equal(blockedFinalization.status, 409);
    assert.equal(blockedFinalization.json.code, 'QUEUE_CONTEXT_INTEGRITY');
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.contextIntegrity, 'inconsistent');
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.contextIntegrity, 'inconsistent');
    assert.match(blockedFinalization.json.error, /tidak lengkap atau tidak sesuai/);
    assert.equal((await db.query('SELECT continuity_finalized_at FROM collaboration_jobs WHERE id=$1', [jobId])).rows[0].continuity_finalized_at, null);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM character_continuity_memories WHERE source_room_id=$1', [roomId])).rows[0].n, 0);
    assert.equal(providerCalls, 2);
    await db.query("UPDATE brainstorm_messages SET role='assistant' WHERE id=$1", [replyId]);
    assert.equal((await http('GET', null, auth, `${base}?jobId=${jobId}`)).json.queue.contextIntegrity, 'consistent');
    assert.equal((await http('POST', { action: 'finalize', jobId })).json.result.kind, 'finalized');
    assert.deepEqual((await db.query('SELECT character_id FROM character_continuity_memories WHERE source_room_id=$1', [roomId])).rows.map((r) => r.character_id), [ids[0]]);
    assert.equal((await http('POST', { action: 'finalize', jobId })).json.result.kind, 'already_finalized');
    assert.equal((await http('GET')).json.queue, null);

    // A lease expiration detected on status refresh must not call provider again.
    const recoveryId = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: recoveryId, content: '@all ulang tes' })).status, 200);
    await db.query("UPDATE collaboration_turns SET status='running',claim_id=$2,lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [recoveryId, randomUUID()]);
    const uncertain = (await http('GET')).json.queue.turns[0];
    assert.equal(uncertain.status, 'uncertain');
    assert.equal(providerCalls, 2);
    const recoveryTurn = (await db.query('DELETE FROM collaboration_turns WHERE job_id=$1 AND ordinal=1 RETURNING character_id', [recoveryId])).rows[0];
    assert.equal((await http('GET', null, auth, `${base}?jobId=${recoveryId}`)).json.queue.contextIntegrity, 'inconsistent');
    for (const choice of ['retry', 'skip']) {
      const blocked = await http('POST', { action: 'resolve', jobId: recoveryId, ordinal: 0, choice, uncertaintyVersion: uncertain.uncertaintyVersion, ...(choice === 'retry' ? { confirmProviderMayStillRun: true } : {}) });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json.code, 'QUEUE_CONTEXT_INTEGRITY');
    }
    assert.equal((await http('GET', null, auth, `${base}?jobId=${recoveryId}`)).json.queue.turns[0].status, 'uncertain');
    assert.equal(providerCalls, 2);
    await db.query("INSERT INTO collaboration_turns(job_id,ordinal,character_id,status) VALUES($1,1,$2,'waiting')", [recoveryId, recoveryTurn.character_id]);
    assert.equal((await http('GET', null, auth, `${base}?jobId=${recoveryId}`)).json.queue.contextIntegrity, null);
    assert.equal((await http('POST', { action: 'resolve', jobId: recoveryId, ordinal: 0, choice: 'skip', uncertaintyVersion: uncertain.uncertaintyVersion })).json.changed, true);
    assert.equal((await http('POST', { action: 'resolve', jobId: recoveryId, ordinal: 0, choice: 'retry', uncertaintyVersion: uncertain.uncertaintyVersion, confirmProviderMayStillRun: true })).json.changed, false);
    assert.equal((await http('POST', { action: 'step', jobId: recoveryId, ordinal: 1, uncertaintyVersion: 0 })).json.result.kind, 'succeeded');
    assert.equal(providerCalls, 3);
    assert.match(JSON.stringify(providerBodies[2].messages), /Isi file/);
    assert.match(JSON.stringify(providerBodies[2].messages), /dokumen contoh/);
    assert.equal((await http('POST', { action: 'finalize', jobId: recoveryId })).json.result.kind, 'finalized');

    // Destructive API works only on an idle throwaway room and leaves other rooms alone.
    const disposable = randomUUID(), disposableMessage = randomUUID();
    await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [disposable, userId]);
    await db.query("INSERT INTO brainstorm_messages(id,room_id,role,content) VALUES($1,$2,'user','history dummy')", [disposableMessage, disposable]);
    const disposableUrl = `${origin}/api/brainstorm/${disposable}/idle-mutations`;
    const roomCountBefore = (await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n;
    assert.equal((await http('POST', { action: 'clear_history', confirm: true }, auth, disposableUrl)).json.completed, true);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [disposable])).rows[0].n, 0);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, roomCountBefore);
    assert.equal((await http('POST', { action: 'delete_room', confirm: true }, auth, disposableUrl)).json.completed, true);
    assert.equal((await http('POST', { action: 'delete_room', confirm: true }, auth, disposableUrl)).status, 404);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=$1', [disposable])).rows[0].n, 0);

    // All supported document extensions remain accepted; no mention means no provider call.
    for (const ext of ['pdf', 'txt', 'md', 'csv', 'json']) {
      const docId = randomUUID();
      const doc = await http('POST', { action: 'create', jobId: docId, attachmentName: `folder/example.${ext}`, attachmentText: ' isi contoh ' });
      assert.equal(doc.status, 200, ext);
      const saved = (await db.query('SELECT attachment_name,attachment_text FROM brainstorm_messages WHERE id=$1', [doc.json.created.userMessageId])).rows[0];
      assert.deepEqual(saved, { attachment_name: `example.${ext}`, attachment_text: 'isi contoh' });
      assert.equal((await http('GET', null, auth, `${base}?jobId=${docId}`)).json.queue.status, 'completed');
      assert.equal((await http('POST', { action: 'finalize', jobId: docId })).json.result.kind, 'finalized');
    }
    assert.equal(providerCalls, 3);

    // An owned DB image reaches the mock provider; if it disappears after creation,
    // the next queued turn fails safely without a second provider call.
    const imageJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: imageJob, content: '@all lihat', imageUrl: `/api/attachments/${ownedImageId}` })).status, 200);
    assert.equal((await http('POST', { action: 'step', jobId: imageJob, ordinal: 0, uncertaintyVersion: 0 })).json.result.kind, 'succeeded');
    assert.equal(providerCalls, 4);
    assert.ok(JSON.stringify(providerBodies[3].messages).includes(`data:image/png;base64,${imageData}`));
    await db.query('DELETE FROM attachments WHERE id=$1', [ownedImageId]);
    const missingImage = await http('POST', { action: 'step', jobId: imageJob, ordinal: 1, uncertaintyVersion: 0 });
    assert.equal(missingImage.json.result.kind, 'failed');
    assert.equal(missingImage.json.result.reason, 'image_unavailable');
    assert.equal(providerCalls, 4);
    assert.equal((await http('POST', { action: 'finalize', jobId: imageJob })).json.result.kind, 'finalized');

    // Drive the real local HTTP API through the same client/runner as the panel.
    // Discard one successful response after the server committed it, simulating
    // a disconnected browser without issuing a duplicate request.
    const runnerJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: runnerJob, content: '@all runner' })).status, 200);
    let dropStepResponse = true, stepRequests = 0;
    const client = localQueueClient(async (path, init = {}) => {
      const action = init.body ? JSON.parse(init.body).action : null;
      if (action === 'step') stepRequests++;
      const response = await fetch(`${origin}${path}`, { ...init, headers: { ...init.headers, cookie: auth, origin }, signal: AbortSignal.timeout(30000) });
      if (action === 'step' && dropStepResponse) {
        dropStepResponse = false;
        assert.equal(response.status, 200);
        assert.equal((await response.json()).result.kind, 'succeeded');
        throw new Error('simulated lost response after commit');
      }
      return response;
    });
    const options = { shouldContinue: () => true, onStatus: () => {} };
    await assert.rejects(runLocalQueue(client, roomId, runnerJob, options), /simulated lost response/);
    assert.equal(providerCalls, 5);
    assert.equal(stepRequests, 1);
    const recovered = await client.status(roomId, runnerJob);
    assert.deepEqual(recovered.turns.map((turn) => turn.status), ['succeeded', 'waiting']);
    assert.equal(providerCalls, 5);
    assert.equal(stepRequests, 1);
    // The user has explicitly inspected status and chosen to resume.
    assert.equal(await runLocalQueue(client, roomId, runnerJob, options), 'completed');
    assert.equal(providerCalls, 6);
    assert.equal(stepRequests, 2);
    assert.match(JSON.stringify(providerBodies[5].messages), /Jawaban contoh nomor 5/);
    const replyCount = await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [runnerJob]);
    assert.equal(replyCount.rows[0].n, 2);
    assert.equal((await client.status(roomId, runnerJob)).continuityFinalized, false);
    assert.equal((await client.finalize(roomId, runnerJob)).result.kind, 'finalized');

    // Expired running work remains uncertain and cannot be retried by the runner.
    const uncertainJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: uncertainJob, content: '@all tes tidak pasti' })).status, 200);
    await db.query("UPDATE collaboration_turns SET status='running',claim_id=$2,lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [uncertainJob, randomUUID()]);
    assert.equal(await runLocalQueue(client, roomId, uncertainJob, options), 'blocked');
    assert.equal(providerCalls, 6);
    assert.equal(stepRequests, 2);
    const uncertainStatus = await client.status(roomId, uncertainJob);
    assert.equal(uncertainStatus.turns[0].status, 'uncertain');
    assert.equal((await client.resolve(roomId, uncertainJob, 0, 'skip', uncertainStatus.turns[0].uncertaintyVersion)).changed, true);
    assert.equal(await runLocalQueue(client, roomId, uncertainJob, options), 'completed');
    assert.equal(providerCalls, 7);
    assert.equal(stepRequests, 3);
    assert.deepEqual((await client.status(roomId, uncertainJob)).turns.map((turn) => turn.status), ['skipped', 'succeeded']);
    assert.equal((await client.finalize(roomId, uncertainJob)).result.kind, 'finalized');

    // Two runners both see the same waiting turn before either sends a step.
    // Hold the provider so the loser must observe a running claim and stop.
    const raceJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: raceJob, content: '@all dua runner' })).status, 200);
    let releaseBoth, arrivals = 0;
    const barrier = new Promise((resolve) => { releaseBoth = resolve; });
    const racingClient = () => {
      let firstStatus = true;
      return {
        status: async (...args) => {
          const status = await client.status(...args);
          if (firstStatus) {
            firstStatus = false;
            assert.equal(status.turns[0].status, 'waiting');
            if (++arrivals === 2) releaseBoth();
            await barrier;
          }
          return status;
        },
        step: (...args) => client.step(...args),
      };
    };
    const providerStarted = new Promise((resolve) => { markCalled = resolve; });
    holdNext = true;
    const racers = [runLocalQueue(racingClient(), roomId, raceJob, options), runLocalQueue(racingClient(), roomId, raceJob, options)];
    let raceTimer;
    try {
      await Promise.race([providerStarted, new Promise((_, reject) => { raceTimer = setTimeout(() => reject(new Error('race provider not reached')), 20000); })]);
    } finally { clearTimeout(raceTimer); }
    let blockTimer;
    try {
      assert.equal(await Promise.race([...racers, new Promise((_, reject) => { blockTimer = setTimeout(() => reject(new Error('second runner did not stop')), 20000); })]), 'blocked');
    } finally { clearTimeout(blockTimer); }
    assert.equal(providerCalls, 8);
    assert.equal((await client.status(roomId, raceJob)).turns[0].status, 'running');
    heldResponse(); heldResponse = undefined;
    assert.deepEqual((await Promise.all(racers)).sort(), ['blocked', 'completed']);
    assert.equal(providerCalls, 9);
    assert.deepEqual((await client.status(roomId, raceJob)).turns.map((turn) => turn.status), ['succeeded', 'succeeded']);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [raceJob])).rows[0].n, 2);
    assert.equal((await client.finalize(roomId, raceJob)).result.kind, 'finalized');

    // A request observed before an uncertain/retry cycle must not claim that retry.
    const retryJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: retryJob, content: '@Sherly coba' })).status, 200);
    await db.query("UPDATE collaboration_turns SET status='running',claim_id=$2,lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [retryJob, randomUUID()]);
    const retryStatus = await client.status(roomId, retryJob);
    assert.equal(retryStatus.turns[0].status, 'uncertain');
    const resolveRetry = { action: 'resolve', jobId: retryJob, ordinal: 0, choice: 'retry', uncertaintyVersion: retryStatus.turns[0].uncertaintyVersion };
    for (const confirmation of [undefined, false, 'true', 1]) {
      const response = await http('POST', { ...resolveRetry, ...(confirmation !== undefined ? { confirmProviderMayStillRun: confirmation } : {}) });
      assert.equal(response.status, 400);
      assert.equal((await client.status(roomId, retryJob)).turns[0].status, 'uncertain');
      assert.equal(providerCalls, 9);
    }
    assert.equal((await client.resolve(roomId, retryJob, 0, 'retry', retryStatus.turns[0].uncertaintyVersion, true)).changed, true);
    assert.equal((await client.step(roomId, retryJob, 0, 0)).result.kind, 'stale');
    assert.equal(providerCalls, 9);
    assert.equal((await client.step(roomId, retryJob, 0, 1)).result.kind, 'succeeded');
    assert.equal(providerCalls, 10);
    assert.equal((await client.finalize(roomId, retryJob)).result.kind, 'finalized');

    // Five distinct fixture talents, with a lost response after the third commit.
    const allIds = [...ids, ...extraIds];
    const names = ['Sherly', 'Arka', 'Talenta Tiga', 'Talenta Empat', 'Talenta Lima'];
    for (const [index, characterId] of extraIds.entries()) {
      await db.query('INSERT INTO characters(id,user_id,name,provider_id) VALUES($1,$2,$3,$4)', [characterId, userId, names[index + 2], providerId]);
    }
    for (const [index, characterId] of allIds.entries()) {
      await db.query("INSERT INTO brainstorm_room_members(id,room_id,character_id,created_at) VALUES($1,$2,$3,now()+($4 * interval '1 second'))", [randomUUID(), otherRoomId, characterId, index]);
    }
    const fiveJob = randomUUID();
    const fiveBase = `${origin}/api/brainstorm/${otherRoomId}/queue`;
    assert.equal((await http('POST', { action: 'create', jobId: fiveJob, content: '@all tes lima talent' }, auth, fiveBase)).status, 200);
    const initialFive = await client.status(otherRoomId, fiveJob);
    assert.deepEqual(initialFive.turns.map((turn) => turn.characterId), allIds);
    let droppedThird = false, fiveSteps = 0;
    const fiveClient = localQueueClient(async (path, init = {}) => {
      const body = init.body ? JSON.parse(init.body) : null;
      if (body?.action === 'step') fiveSteps++;
      const response = await fetch(`${origin}${path}`, { ...init, headers: { ...init.headers, cookie: auth, origin }, signal: AbortSignal.timeout(30000) });
      if (body?.action === 'step' && body.ordinal === 2 && !droppedThird) {
        droppedThird = true;
        assert.equal((await response.json()).result.kind, 'succeeded');
        throw new Error('five-talent response lost after commit');
      }
      return response;
    });
    const beforeFive = providerCalls;
    await assert.rejects(runLocalQueue(fiveClient, otherRoomId, fiveJob, options), /response lost after commit/);
    assert.equal(providerCalls - beforeFive, 3);
    assert.deepEqual((await fiveClient.status(otherRoomId, fiveJob)).turns.map((turn) => turn.status), ['succeeded', 'succeeded', 'succeeded', 'waiting', 'waiting']);
    assert.equal(providerCalls - beforeFive, 3);
    assert.equal(await runLocalQueue(fiveClient, otherRoomId, fiveJob, options), 'completed');
    assert.equal(providerCalls - beforeFive, 5);
    assert.equal(fiveSteps, 5);
    const fiveTurns = (await fiveClient.status(otherRoomId, fiveJob)).turns;
    assert.deepEqual(fiveTurns.map((turn) => turn.status), Array(5).fill('succeeded'));
    const bubbles = await db.query(`SELECT t.ordinal,m.character_id,m.content FROM collaboration_turn_messages l
      JOIN collaboration_turns t ON t.job_id=l.job_id AND t.ordinal=l.ordinal
      JOIN brainstorm_messages m ON m.id=l.message_id WHERE l.job_id=$1 ORDER BY t.ordinal,l.bubble_index`, [fiveJob]);
    assert.deepEqual(bubbles.rows.map((row) => row.character_id), allIds);
    assert.deepEqual(bubbles.rows.map((row) => row.content), allIds.map((_, index) => `Jawaban contoh nomor ${beforeFive + index + 1}.`));
    for (let index = 1; index < 5; index++) {
      const messages = JSON.stringify(providerBodies[beforeFive + index].messages);
      for (let prior = 0; prior < index; prior++) {
        assert.ok(messages.includes(`Jawaban contoh nomor ${beforeFive + prior + 1}`));
        assert.ok(messages.includes(names[prior]));
      }
    }
    assert.equal((await fiveClient.status(otherRoomId, fiveJob)).continuityFinalized, false);
    assert.equal((await fiveClient.finalize(otherRoomId, fiveJob)).result.kind, 'finalized');

    // Disable memory after loadRoom takes a snapshot while provider selection
    // is blocked: the old attempt stops; an explicit retry uses the new setting.
    const toggleJob = randomUUID(), beforeToggle = providerCalls;
    await db.query("UPDATE characters SET memory_enabled=true,memory_summary='SYNTHETIC_TOGGLE_RACE_MARKER' WHERE id=$1", [ids[0]]);
    assert.equal((await http('POST', { action: 'create', jobId: toggleJob, content: '@Sherly uji toggle' }, auth, fiveBase)).status, 200);
    const lockPid = (await db.query('SELECT pg_backend_pid() AS pid')).rows[0].pid;
    await db.query('BEGIN');
    let toggleWorker;
    try {
      await db.query('LOCK TABLE api_providers IN ACCESS EXCLUSIVE MODE');
      toggleWorker = fiveClient.step(otherRoomId, toggleJob, 0, 0);
      let blocked = false;
      for (let attempt = 0; attempt < 400; attempt++) {
        const waiting = await db.query(`SELECT 1 FROM pg_locks
          WHERE relation='api_providers'::regclass AND NOT granted AND $1 = ANY(pg_blocking_pids(pid))`, [lockPid]);
        if (waiting.rows.length) { blocked = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(blocked, true, 'worker must wait for provider selection after loading the room');
      const toggleResponse = await http('PATCH', { memoryEnabled: false }, auth, `${origin}/api/characters/${ids[0]}`);
      assert.equal(toggleResponse.status, 200);
      assert.equal((await db.query('SELECT memory_enabled FROM characters WHERE id=$1', [ids[0]])).rows[0].memory_enabled, false);
    } finally { await db.query('COMMIT'); }
    assert.equal((await toggleWorker).result.kind, 'uncertain');
    assert.equal(providerCalls, beforeToggle);
    assert.equal((await fiveClient.resolve(otherRoomId, toggleJob, 0, 'retry', 1, true)).changed, true);
    assert.equal((await fiveClient.step(otherRoomId, toggleJob, 0, 1)).result.kind, 'succeeded');
    assert.equal(providerCalls, beforeToggle + 1);
    assert.doesNotMatch(JSON.stringify(providerBodies[beforeToggle].messages), /SYNTHETIC_TOGGLE_RACE_MARKER/);
    assert.equal((await fiveClient.finalize(otherRoomId, toggleJob)).result.kind, 'finalized');
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM character_continuity_memories m
      JOIN collaboration_jobs j ON j.user_message_id=m.source_message_id WHERE j.id=$1 AND m.character_id=$2`, [toggleJob, ids[0]])).rows[0].n, 0);
    await db.query("UPDATE characters SET memory_enabled=true,memory_summary='' WHERE id=$1", [ids[0]]);

    // If memory is switched off while a response is held, do not send the
    // subsequent identity correction with the old prompt.
    const correctionToggleJob = randomUUID(), beforeCorrectionToggle = providerCalls;
    await db.query("UPDATE characters SET memory_summary='SYNTHETIC_CORRECTION_TOGGLE_MARKER' WHERE id=$1", [ids[0]]);
    assert.equal((await http('POST', { action: 'create', jobId: correctionToggleJob, content: '@Sherly uji toggle koreksi' }, auth, fiveBase)).status, 200);
    replyOverrideCall = beforeCorrectionToggle + 1; replyOverrideText = '[Arka]: jawaban salah';
    const correctionStarted = new Promise((resolve) => { markCalled = resolve; });
    holdNext = true;
    const correctionWorker = fiveClient.step(otherRoomId, correctionToggleJob, 0, 0);
    let correctionTimer;
    try { await Promise.race([correctionStarted, new Promise((_, reject) => { correctionTimer = setTimeout(() => reject(new Error('mock correction request not reached')), 20000); })]); }
    finally { clearTimeout(correctionTimer); }
    assert.equal((await http('PATCH', { memoryEnabled: false }, auth, `${origin}/api/characters/${ids[0]}`)).status, 200);
    assert.equal((await db.query('SELECT memory_enabled FROM characters WHERE id=$1', [ids[0]])).rows[0].memory_enabled, false);
    heldResponse(); heldResponse = undefined;
    assert.equal((await correctionWorker).result.kind, 'uncertain');
    assert.equal(providerCalls, beforeCorrectionToggle + 1);
    assert.match(JSON.stringify(providerBodies[beforeCorrectionToggle].messages), /SYNTHETIC_CORRECTION_TOGGLE_MARKER/);
    assert.equal((await fiveClient.resolve(otherRoomId, correctionToggleJob, 0, 'skip', 1)).changed, true);
    assert.equal((await fiveClient.finalize(otherRoomId, correctionToggleJob)).result.kind, 'finalized');
    assert.equal((await db.query(`SELECT count(*)::int AS n FROM character_continuity_memories m
      JOIN collaboration_jobs j ON j.user_message_id=m.source_message_id WHERE j.id=$1 AND m.character_id=$2`, [correctionToggleJob, ids[0]])).rows[0].n, 0);
    replyOverrideCall = null;
    await db.query("UPDATE characters SET memory_enabled=true,memory_summary='' WHERE id=$1", [ids[0]]);

    if (revisionTest) {
      // The application endpoint is explicitly opted into the isolated test
      // fixture; a newer on state must not revive an old memory snapshot.
      const revisionJob = randomUUID(), beforeRevision = providerCalls;
      await db.query("UPDATE characters SET memory_summary='SYNTHETIC_REVISION_OLD' WHERE id=$1", [ids[0]]);
      assert.equal((await http('POST', { action: 'create', jobId: revisionJob, content: '@Sherly uji revisi' }, auth, fiveBase)).status, 200);
      replyOverrideCall = beforeRevision + 1; replyOverrideText = '[Arka]: jawaban salah';
      const started = new Promise((resolve) => { markCalled = resolve; });
      holdNext = true;
      const pending = fiveClient.step(otherRoomId, revisionJob, 0, 0);
      let timer;
      try { await Promise.race([started, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('mock provider not reached')), 20000); })]); }
      finally { clearTimeout(timer); }
      assert.match(JSON.stringify(providerBodies[beforeRevision].messages), /SYNTHETIC_REVISION_OLD/);
      assert.equal((await http('PATCH', { memoryEnabled: false }, auth, `${origin}/api/characters/${ids[0]}`)).status, 200);
      assert.equal((await http('PATCH', { memoryEnabled: true, memorySummary: 'SYNTHETIC_REVISION_NEW' }, auth, `${origin}/api/characters/${ids[0]}`)).status, 200);
      heldResponse(); heldResponse = undefined;
      assert.equal((await pending).result.kind, 'uncertain');
      assert.equal(providerCalls, beforeRevision + 1);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [revisionJob])).rows[0].n, 0);
      assert.equal((await fiveClient.resolve(otherRoomId, revisionJob, 0, 'retry', 1, true)).changed, true);
      replyOverrideCall = null;
      assert.equal((await fiveClient.step(otherRoomId, revisionJob, 0, 1)).result.kind, 'succeeded');
      assert.equal(providerCalls, beforeRevision + 2);
      assert.match(JSON.stringify(providerBodies[beforeRevision + 1].messages), /SYNTHETIC_REVISION_NEW/);
      assert.doesNotMatch(JSON.stringify(providerBodies[beforeRevision + 1].messages), /SYNTHETIC_REVISION_OLD/);
      assert.equal((await fiveClient.finalize(otherRoomId, revisionJob)).result.kind, 'finalized');
      await db.query("UPDATE characters SET memory_summary='' WHERE id=$1", [ids[0]]);
      for (const mode of ['DISABLE', 'ENABLE']) {
        const invalidJob = randomUUID(), beforeInvalid = providerCalls;
        assert.equal((await http('POST', { action: 'create', jobId: invalidJob, content: '@Sherly uji trigger' }, auth, fiveBase)).status, 200);
        await db.query(`ALTER TABLE characters ${mode} TRIGGER test_memory_toggle_revision`);
        try {
          assert.equal((await fiveClient.step(otherRoomId, invalidJob, 0, 0)).result.kind, 'uncertain');
          assert.equal(providerCalls, beforeInvalid);
        } finally { await db.query('ALTER TABLE characters ENABLE ALWAYS TRIGGER test_memory_toggle_revision'); }
        assert.equal((await fiveClient.resolve(otherRoomId, invalidJob, 0, 'skip', 1)).changed, true);
        assert.equal((await fiveClient.finalize(otherRoomId, invalidJob)).result.kind, 'finalized');
      }
      const missingJob = randomUUID(), beforeMissing = providerCalls;
      assert.equal((await http('POST', { action: 'create', jobId: missingJob, content: '@Sherly uji revisi hilang' }, auth, fiveBase)).status, 200);
      const oldVersion = (await db.query('DELETE FROM test_memory_toggle_versions WHERE character_id=$1 RETURNING revision::text AS revision', [ids[0]])).rows[0].revision;
      try {
        assert.equal((await http('PATCH', { memoryEnabled: false }, auth, `${origin}/api/characters/${ids[0]}`)).status, 200);
        assert.equal((await db.query('SELECT memory_enabled FROM characters WHERE id=$1', [ids[0]])).rows[0].memory_enabled, false);
        assert.equal((await http('PATCH', { memoryEnabled: true }, auth, `${origin}/api/characters/${ids[0]}`)).status, 200);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM test_memory_toggle_versions WHERE character_id=$1', [ids[0]])).rows[0].n, 0);
        assert.equal((await fiveClient.step(otherRoomId, missingJob, 0, 0)).result.kind, 'uncertain');
        assert.equal(providerCalls, beforeMissing);
      } finally {
        // Direct fixture-only recovery: no HTTP endpoint is exposed.
        const recovered = await recoverLocalMissingMemoryRevision(db, { userId, characterId: ids[0] });
        assert.ok(recovered && recovered !== oldVersion);
      }
      assert.equal((await fiveClient.resolve(otherRoomId, missingJob, 0, 'retry', 1, true)).changed, true);
      assert.equal((await fiveClient.step(otherRoomId, missingJob, 0, 1)).result.kind, 'succeeded');
      assert.equal(providerCalls, beforeMissing + 1);
      assert.equal((await fiveClient.finalize(otherRoomId, missingJob)).result.kind, 'finalized');

      // Also remove the revision while an earlier request is already in flight.
      // Its first dispatch cannot be recalled, but no correction may follow.
      const inflightJob = randomUUID(), beforeInflight = providerCalls;
      assert.equal((await http('POST', { action: 'create', jobId: inflightJob, content: '@Sherly uji revisi hilang saat request' }, auth, fiveBase)).status, 200);
      replyOverrideCall = beforeInflight + 1; replyOverrideText = '[Arka]: jawaban salah';
      const inflightStarted = new Promise((resolve) => { markCalled = resolve; });
      holdNext = true;
      const inflight = fiveClient.step(otherRoomId, inflightJob, 0, 0);
      let timeout, removedVersion;
      try {
        await Promise.race([inflightStarted, new Promise((_, reject) => { timeout = setTimeout(() => reject(new Error('mock provider not reached')), 20000); })]);
        removedVersion = (await db.query('DELETE FROM test_memory_toggle_versions WHERE character_id=$1 RETURNING revision::text AS revision', [ids[0]])).rows[0].revision;
        assert.equal((await http('PATCH', { memoryEnabled: false }, auth, `${origin}/api/characters/${ids[0]}`)).status, 200);
        assert.equal((await http('PATCH', { memoryEnabled: true }, auth, `${origin}/api/characters/${ids[0]}`)).status, 200);
        heldResponse(); heldResponse = undefined;
        assert.equal((await inflight).result.kind, 'uncertain');
        assert.equal(providerCalls, beforeInflight + 1);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [inflightJob])).rows[0].n, 0);
        assert.equal((await fiveClient.resolve(otherRoomId, inflightJob, 0, 'retry', 1, true)).changed, true);
        assert.equal((await fiveClient.step(otherRoomId, inflightJob, 0, 1)).result.kind, 'uncertain');
        assert.equal(providerCalls, beforeInflight + 1, 'retry remains quarantined while revision is missing');
        assert.equal((await fiveClient.resolve(otherRoomId, inflightJob, 0, 'skip', 2)).changed, true);
        assert.equal((await fiveClient.finalize(otherRoomId, inflightJob)).result.kind, 'finalized');
      } finally {
        clearTimeout(timeout);
        if (heldResponse) { heldResponse(); heldResponse = undefined; }
        replyOverrideCall = null;
        if (removedVersion) {
          const recovered = await recoverLocalMissingMemoryRevision(db, { userId, characterId: ids[0] });
          assert.ok(recovered && recovered !== removedVersion);
        }
      }
    }
    const beforeNoMention = providerCalls;
    // A message without a mention is saved without starting any talent.
    const noMentionJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: noMentionJob, content: 'catatan tanpa mention' }, auth, fiveBase)).status, 200);
    const noMention = await fiveClient.status(otherRoomId, noMentionJob);
    assert.equal(noMention.status, 'completed');
    assert.deepEqual(noMention.turns, []);
    assert.equal(providerCalls, beforeNoMention);
    assert.equal((await fiveClient.finalize(otherRoomId, noMentionJob)).result.kind, 'finalized');

    // A definite provider failure for the third talent does not block the remaining turns.
    const failureJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: failureJob, content: '@all tes gagal' }, auth, fiveBase)).status, 200);
    const beforeFailure = providerCalls;
    failProviderCall = beforeFailure + 3;
    assert.equal(await runLocalQueue(fiveClient, otherRoomId, failureJob, options), 'completed');
    failProviderCall = null;
    assert.equal(providerCalls - beforeFailure, 5);
    const failedTurns = (await fiveClient.status(otherRoomId, failureJob)).turns;
    assert.deepEqual(failedTurns.map((turn) => turn.status), ['succeeded', 'succeeded', 'failed', 'succeeded', 'succeeded']);
    assert.deepEqual(failedTurns.map((turn) => turn.characterId), allIds);
    const failedBubbles = await db.query('SELECT ordinal FROM collaboration_turn_messages WHERE job_id=$1 ORDER BY ordinal,bubble_index', [failureJob]);
    assert.deepEqual(failedBubbles.rows.map((row) => row.ordinal), [0, 1, 3, 4]);
    assert.ok(JSON.stringify(providerBodies[beforeFailure + 3].messages).includes(`Jawaban contoh nomor ${beforeFailure + 2}`));
    assert.ok(!JSON.stringify(providerBodies[beforeFailure + 3].messages).includes(`Jawaban contoh nomor ${beforeFailure + 3}`));
    assert.equal((await fiveClient.finalize(otherRoomId, failureJob)).result.kind, 'finalized');

    // A server error must not rotate to a backup key or provider in the queue.
    const backupProviderId = randomUUID();
    await db.query("UPDATE api_providers SET api_key='dummy-primary',backup_keys=$2 WHERE id=$1", [providerId, JSON.stringify(['dummy-backup'])]);
    await db.query("INSERT INTO api_providers(id,user_id,type,label,model,base_url,api_key,is_default) VALUES($1,$2,'custom','backup-mock','mock-model',$3,'dummy-other',false)", [backupProviderId, userId, mockUrl]);
    // Toggle off after the first request starts. All three paths would
    // ordinarily issue another HTTP call while the claim remains active.
    for (const mode of ['quota', 'immersion', 'discovery']) {
      const memoryJob = randomUUID(), beforeCall = providerCalls, beforeLists = modelListCalls;
      await db.query("UPDATE characters SET memory_enabled=true,memory_summary='SYNTHETIC_RETRY_MEMORY' WHERE id=$1", [ids[0]]);
      assert.equal((await http('POST', { action: 'create', jobId: memoryJob, content: '@Sherly uji toggle lanjutan' }, auth, fiveBase)).status, 200);
      if (mode === 'immersion') { replyOverrideCall = beforeCall + 1; replyOverrideText = 'Aku adalah AI.'; }
      else { failProviderCall = beforeCall + 1; failProviderStatus = mode === 'quota' ? 429 : 404; }
      const started = new Promise((resolve) => { markCalled = resolve; });
      holdNext = true;
      const running = fiveClient.step(otherRoomId, memoryJob, 0, 0);
      let timer;
      try { await Promise.race([started, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('mock provider not reached')), 20000); })]); }
      finally { clearTimeout(timer); }
      assert.match(JSON.stringify(providerBodies[beforeCall].messages), /SYNTHETIC_RETRY_MEMORY/);
      assert.equal((await http('PATCH', { memoryEnabled: false }, auth, `${origin}/api/characters/${ids[0]}`)).status, 200);
      heldResponse(); heldResponse = undefined;
      assert.equal((await running).result.kind, 'uncertain', mode);
      assert.equal(providerCalls, beforeCall + 1, `${mode}: no further generation call`);
      assert.equal(modelListCalls, beforeLists, `${mode}: no model discovery`);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [memoryJob])).rows[0].n, 0);
      const settings = (await db.query('SELECT api_key,backup_keys,model FROM api_providers WHERE id=$1', [providerId])).rows[0];
      assert.equal(settings.api_key, 'dummy-primary');
      assert.deepEqual(JSON.parse(settings.backup_keys), ['dummy-backup']);
      assert.equal(settings.model, 'mock-model');
      assert.equal((await fiveClient.resolve(otherRoomId, memoryJob, 0, 'skip', 1)).changed, true);
      assert.equal((await fiveClient.finalize(otherRoomId, memoryJob)).result.kind, 'finalized');
      failProviderCall = null; replyOverrideCall = null;
    }
    failProviderStatus = 400;
    await db.query("UPDATE characters SET memory_enabled=true,memory_summary='' WHERE id=$1", [ids[0]]);
    const ambiguousJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: ambiguousJob, content: '@Sherly uji error' }, auth, fiveBase)).status, 200);
    const beforeAmbiguous = providerCalls;
    failProviderStatus = 503; failProviderCall = beforeAmbiguous + 1;
    const ambiguous = await fiveClient.step(otherRoomId, ambiguousJob, 0, 0);
    assert.equal(ambiguous.result.kind, 'uncertain');
    assert.equal(providerCalls, beforeAmbiguous + 1);
    const ambiguousStatus = await fiveClient.status(otherRoomId, ambiguousJob);
    assert.equal(ambiguousStatus.turns[0].status, 'uncertain');
    assert.equal(ambiguousStatus.turns[0].uncertaintyVersion, 1);
    assert.equal((await fiveClient.step(otherRoomId, ambiguousJob, 0, 1)).result.kind, 'uncertain');
    assert.equal(providerCalls, beforeAmbiguous + 1);
    assert.equal((await fiveClient.resolve(otherRoomId, ambiguousJob, 0, 'skip', 1)).changed, true);
    assert.equal((await fiveClient.finalize(otherRoomId, ambiguousJob)).result.kind, 'finalized');
    // Ambiguous 409/425, dropped connections and malformed success bodies must not cause another
    // paid call, even with configured backup keys and another provider.
    for (const providerFailure of [409, 425, 'disconnect', 'invalid-json']) {
      const conflictJob = randomUUID();
      assert.equal((await http('POST', { action: 'create', jobId: conflictJob, content: '@Sherly tes ambigu' }, auth, fiveBase)).status, 200);
      const beforeConflict = providerCalls;
      failProviderStatus = providerFailure; failProviderCall = beforeConflict + 1;
      const result = await fiveClient.step(otherRoomId, conflictJob, 0, 0);
      assert.equal(result.result.kind, 'uncertain');
      assert.equal(providerCalls, beforeConflict + 1);
      const status = await fiveClient.status(otherRoomId, conflictJob);
      assert.equal(status.turns[0].status, 'uncertain');
      assert.equal(status.turns[0].uncertaintyVersion, 1);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [conflictJob])).rows[0].n, 0);
      assert.equal((await fiveClient.step(otherRoomId, conflictJob, 0, 1)).result.kind, 'uncertain');
      assert.equal(providerCalls, beforeConflict + 1);
      assert.equal((await fiveClient.resolve(otherRoomId, conflictJob, 0, 'skip', 1)).changed, true);
      assert.equal((await fiveClient.finalize(otherRoomId, conflictJob)).result.kind, 'finalized');
      failProviderCall = null;
    }
    // A valid but empty success body also cannot prove whether a provider
    // generated or charged for a result; pause rather than advance.
    const emptyJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: emptyJob, content: '@Sherly respons kosong' }, auth, fiveBase)).status, 200);
    const beforeEmpty = providerCalls;
    failProviderStatus = 'empty-json'; failProviderCall = beforeEmpty + 1;
    const empty = await fiveClient.step(otherRoomId, emptyJob, 0, 0);
    assert.equal(empty.result.kind, 'uncertain');
    assert.equal(providerCalls, beforeEmpty + 1);
    const emptyStatus = await fiveClient.status(otherRoomId, emptyJob);
    assert.equal(emptyStatus.turns[0].status, 'uncertain');
    assert.equal(emptyStatus.turns[0].uncertaintyVersion, 1);
    assert.equal((await fiveClient.step(otherRoomId, emptyJob, 0, 1)).result.kind, 'uncertain');
    assert.equal(providerCalls, beforeEmpty + 1);
    assert.equal((await fiveClient.resolve(otherRoomId, emptyJob, 0, 'skip', 1)).changed, true);
    assert.equal((await fiveClient.finalize(otherRoomId, emptyJob)).result.kind, 'finalized');
    failProviderCall = null;
    // Both correction mechanisms may make a second paid call after a known
    // response. If that correction is ambiguous, neither may fall back again.
    for (const [label, firstReply] of [['identitas', '[Arka]: jawaban salah'], ['immersion', 'Aku adalah AI.']]) {
      const correctionJob = randomUUID();
      assert.equal((await http('POST', { action: 'create', jobId: correctionJob, content: `@Sherly koreksi ${label}` }, auth, fiveBase)).status, 200);
      const beforeCorrection = providerCalls;
      replyOverrideCall = beforeCorrection + 1; replyOverrideText = firstReply;
      failProviderStatus = 503; failProviderCall = beforeCorrection + 2;
      assert.equal((await fiveClient.step(otherRoomId, correctionJob, 0, 0)).result.kind, 'uncertain');
      assert.equal(providerCalls, beforeCorrection + 2, `${label}: correction error must not rotate or fall back`);
      const correctionStatus = await fiveClient.status(otherRoomId, correctionJob);
      assert.equal(correctionStatus.turns[0].status, 'uncertain');
      assert.equal(correctionStatus.turns[0].uncertaintyVersion, 1);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [correctionJob])).rows[0].n, 0);
      assert.equal((await fiveClient.step(otherRoomId, correctionJob, 0, 1)).result.kind, 'uncertain');
      assert.equal(providerCalls, beforeCorrection + 2);
      assert.equal((await fiveClient.resolve(otherRoomId, correctionJob, 0, 'skip', 1)).changed, true);
      assert.equal((await fiveClient.finalize(otherRoomId, correctionJob)).result.kind, 'finalized');
      replyOverrideCall = null; failProviderCall = null;
    }
    // Inject an expired lease while the first provider response is held. The
    // real adapter/generator must recheck before key rotation or immersion correction.
    for (const mode of ['quota', 'immersion']) {
      const preflightJob = randomUUID();
      assert.equal((await http('POST', { action: 'create', jobId: preflightJob, content: '@Sherly uji lease' }, auth, fiveBase)).status, 200);
      const beforePreflight = providerCalls;
      if (mode === 'quota') { failProviderStatus = 429; failProviderCall = beforePreflight + 1; }
      else { replyOverrideCall = beforePreflight + 1; replyOverrideText = 'Aku adalah AI.'; }
      const started = new Promise((resolve) => { markCalled = resolve; });
      holdNext = true;
      const processing = fiveClient.step(otherRoomId, preflightJob, 0, 0);
      await started;
      assert.equal(providerCalls, beforePreflight + 1);
      await db.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [preflightJob]);
      heldResponse(); heldResponse = undefined;
      assert.equal((await processing).result.kind, 'stale', mode);
      assert.equal(providerCalls, beforePreflight + 1, `${mode}: no second provider request`);
      const state = await fiveClient.status(otherRoomId, preflightJob);
      assert.equal(state.turns[0].status, 'uncertain');
      assert.equal(state.turns[0].uncertaintyVersion, 1);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [preflightJob])).rows[0].n, 0);
      assert.equal((await fiveClient.step(otherRoomId, preflightJob, 0, 1)).result.kind, 'uncertain');
      assert.equal(providerCalls, beforePreflight + 1);
      assert.equal((await fiveClient.resolve(otherRoomId, preflightJob, 0, 'skip', 1)).changed, true);
      assert.equal((await fiveClient.finalize(otherRoomId, preflightJob)).result.kind, 'finalized');
      failProviderCall = null; replyOverrideCall = null;
    }
    // The original provider call is still in flight when the owner explicitly
    // permits a retry. The old worker may finish, but cannot save or rotate.
    for (const outcome of ['success', 'quota']) {
      const replacedJob = randomUUID();
      assert.equal((await http('POST', { action: 'create', jobId: replacedJob, content: '@Sherly retry eksplisit' }, auth, fiveBase)).status, 200);
      const beforeReplaced = providerCalls;
      if (outcome === 'quota') { failProviderStatus = 429; failProviderCall = beforeReplaced + 1; }
      const started = new Promise((resolve) => { markCalled = resolve; });
      holdNext = true;
      const older = fiveClient.step(otherRoomId, replacedJob, 0, 0);
      let timer;
      try { await Promise.race([started, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('mock provider not reached')), 20000); })]); }
      finally { clearTimeout(timer); }
      await db.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [replacedJob]);
      const status = await fiveClient.status(otherRoomId, replacedJob);
      assert.equal(status.turns[0].status, 'uncertain');
      assert.equal(status.turns[0].uncertaintyVersion, 1);
      assert.equal(providerCalls, beforeReplaced + 1);
      assert.equal((await fiveClient.resolve(otherRoomId, replacedJob, 0, 'retry', 1, true)).changed, true);
      assert.equal((await fiveClient.step(otherRoomId, replacedJob, 0, 1)).result.kind, 'succeeded');
      assert.equal(providerCalls, beforeReplaced + 2);
      heldResponse(); heldResponse = undefined;
      assert.equal((await older).result.kind, 'stale', outcome);
      assert.equal(providerCalls, beforeReplaced + 2, `${outcome}: old request must not rotate`);
      const saved = await db.query(`SELECT m.content FROM collaboration_turn_messages l
        JOIN brainstorm_messages m ON m.id=l.message_id WHERE l.job_id=$1`, [replacedJob]);
      assert.deepEqual(saved.rows.map((row) => row.content), [`Jawaban contoh nomor ${beforeReplaced + 2}.`]);
      assert.equal((await fiveClient.resolve(otherRoomId, replacedJob, 0, 'retry', 1, true)).changed, false);
      assert.equal((await fiveClient.finalize(otherRoomId, replacedJob)).result.kind, 'finalized');
      failProviderCall = null;
    }
    // A stale successful backup response cannot promote provider settings,
    // even after a newer explicit retry succeeds. All keys are dummy.
    const stalePromotionJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: stalePromotionJob, content: '@Sherly uji promosi key' }, auth, fiveBase)).status, 200);
    const beforePromotion = providerCalls;
    failProviderStatus = 429; failProviderCall = beforePromotion + 1;
    holdCall = beforePromotion + 2;
    const backupStarted = new Promise((resolve) => { markCalled = resolve; });
    const stalePromotionWorker = fiveClient.step(otherRoomId, stalePromotionJob, 0, 0);
    let backupTimer;
    try { await Promise.race([backupStarted, new Promise((_, reject) => { backupTimer = setTimeout(() => reject(new Error('mock backup not reached')), 20000); })]); }
    finally { clearTimeout(backupTimer); }
    assert.equal(providerCalls, beforePromotion + 2);
    await db.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [stalePromotionJob]);
    const promotionState = await fiveClient.status(otherRoomId, stalePromotionJob);
    assert.equal(promotionState.turns[0].status, 'uncertain');
    assert.equal((await fiveClient.resolve(otherRoomId, stalePromotionJob, 0, 'retry', 1, true)).changed, true);
    assert.equal((await fiveClient.step(otherRoomId, stalePromotionJob, 0, 1)).result.kind, 'succeeded');
    assert.equal((await db.query('SELECT api_key FROM api_providers WHERE id=$1', [providerId])).rows[0].api_key, 'dummy-primary');
    heldResponse(); heldResponse = undefined;
    assert.equal((await stalePromotionWorker).result.kind, 'stale');
    assert.equal(providerCalls, beforePromotion + 3);
    const staleKeyState = (await db.query('SELECT api_key,backup_keys FROM api_providers WHERE id=$1', [providerId])).rows[0];
    assert.equal(staleKeyState.api_key, 'dummy-primary');
    assert.deepEqual(JSON.parse(staleKeyState.backup_keys), ['dummy-backup']);
    const promotedReplies = await db.query(`SELECT m.content FROM collaboration_turn_messages l
      JOIN brainstorm_messages m ON m.id=l.message_id WHERE l.job_id=$1`, [stalePromotionJob]);
    assert.deepEqual(promotedReplies.rows.map((row) => row.content), [`Jawaban contoh nomor ${beforePromotion + 3}.`]);
    assert.equal((await fiveClient.finalize(otherRoomId, stalePromotionJob)).result.kind, 'finalized');
    failProviderCall = null;
    await db.query("UPDATE api_providers SET api_key='dummy-primary',backup_keys=$2 WHERE id=$1", [providerId, JSON.stringify(['dummy-backup'])]);
    // Edits to key, type, endpoint or model during a backup call prevent stale promotion.
    for (const mode of ['key', 'type', 'endpoint', 'model']) {
      const editedPromotionJob = randomUUID();
      assert.equal((await http('POST', { action: 'create', jobId: editedPromotionJob, content: '@Sherly uji perubahan provider' }, auth, fiveBase)).status, 200);
      const beforeEdit = providerCalls;
      failProviderStatus = 429; failProviderCall = beforeEdit + 1; holdCall = beforeEdit + 2;
      const editStarted = new Promise((resolve) => { markCalled = resolve; });
      const editingWorker = fiveClient.step(otherRoomId, editedPromotionJob, 0, 0);
      let editTimer;
      try { await Promise.race([editStarted, new Promise((_, reject) => { editTimer = setTimeout(() => reject(new Error('mock backup not reached')), 20000); })]); }
      finally { clearTimeout(editTimer); }
      if (mode === 'key') await db.query("UPDATE api_providers SET api_key='dummy-edited',backup_keys=$2 WHERE id=$1", [providerId, JSON.stringify(['dummy-new-backup'])]);
      if (mode === 'type') await db.query("UPDATE api_providers SET type='groq' WHERE id=$1", [providerId]);
      if (mode === 'endpoint') await db.query("UPDATE api_providers SET base_url='https://edited.invalid/v1' WHERE id=$1", [providerId]);
      if (mode === 'model') await db.query("UPDATE api_providers SET model='edited-model' WHERE id=$1", [providerId]);
      heldResponse(); heldResponse = undefined;
      assert.equal((await editingWorker).result.kind, 'succeeded');
      assert.equal(providerCalls, beforeEdit + 2);
      const provider = (await db.query('SELECT api_key,backup_keys FROM api_providers WHERE id=$1', [providerId])).rows[0];
      assert.equal(provider.api_key, mode === 'key' ? 'dummy-edited' : 'dummy-primary');
      assert.deepEqual(JSON.parse(provider.backup_keys), mode === 'key' ? ['dummy-new-backup'] : ['dummy-backup']);
      assert.equal((await fiveClient.finalize(otherRoomId, editedPromotionJob)).result.kind, 'finalized');
      failProviderCall = null;
      await db.query("UPDATE api_providers SET api_key='dummy-primary',backup_keys=$2,type='custom',base_url=$3,model='mock-model' WHERE id=$1", [providerId, JSON.stringify(['dummy-backup']), mockUrl]);
    }
    // Fence 404 model-healing writes when the claim expires or settings change
    // while model discovery is in flight; preserve normal healing when active.
    for (const mode of ['stale', 'stale-list-quota', 'edited', 'active', 'active-rotated', 'active-list-quota']) {
      await db.query("UPDATE api_providers SET model='old-mock-model' WHERE id=$1", [providerId]);
      await db.query("UPDATE characters SET model='old-mock-model' WHERE id=$1", [ids[0]]);
      const healJob = randomUUID(), beforeHeal = providerCalls, beforeModelList = modelListCalls;
      if (mode.endsWith('list-quota')) quotaModelListCall = beforeModelList + 1;
      assert.equal((await http('POST', { action: 'create', jobId: healJob, content: '@Sherly uji model' }, auth, fiveBase)).status, 200);
      failProviderStatus = 404; failProviderCall = beforeHeal + 1;
      if (mode === 'active-rotated') secondQuotaCall = beforeHeal + 2;
      holdModelList = true;
      const started = new Promise((resolve) => { modelListStarted = resolve; });
      const worker = fiveClient.step(otherRoomId, healJob, 0, 0);
      let timer;
      try { await Promise.race([started, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('model discovery not reached')), 20000); })]); }
      finally { clearTimeout(timer); }
      if (mode.startsWith('stale')) await db.query("UPDATE collaboration_turns SET lease_until=clock_timestamp()-interval '1 second' WHERE job_id=$1 AND ordinal=0", [healJob]);
      if (mode === 'edited') await db.query("UPDATE api_providers SET model='edited-model' WHERE id=$1", [providerId]);
      releaseModelList(); releaseModelList = undefined;
      const result = await worker;
      const providerModel = (await db.query('SELECT model FROM api_providers WHERE id=$1', [providerId])).rows[0].model;
      const characterModel = (await db.query('SELECT model FROM characters WHERE id=$1', [ids[0]])).rows[0].model;
      if (mode.startsWith('stale')) {
        assert.equal(result.result.kind, 'stale');
        assert.equal(providerCalls, beforeHeal + 1);
        assert.equal(modelListCalls, beforeModelList + 1);
        assert.deepEqual(modelListKeys.slice(beforeModelList), ['Bearer dummy-primary']);
        const staleMessages = await db.query('SELECT count(*)::int AS count FROM collaboration_turn_messages WHERE job_id=$1', [healJob]);
        assert.equal(staleMessages.rows[0].count, 0);
        assert.equal(providerModel, 'old-mock-model'); assert.equal(characterModel, 'old-mock-model');
        const state = await fiveClient.status(otherRoomId, healJob);
        assert.equal(state.turns[0].status, 'uncertain');
        assert.equal((await fiveClient.resolve(otherRoomId, healJob, 0, 'skip', 1)).changed, true);
      } else if (mode === 'edited') {
        assert.equal(providerModel, 'edited-model'); assert.equal(characterModel, 'old-mock-model');
        assert.equal(result.result.kind, 'succeeded');
      } else {
        assert.equal(providerModel, 'new-mock-model'); assert.equal(characterModel, null);
        assert.equal(modelListCalls, beforeModelList + (mode === 'active-list-quota' ? 2 : 1));
        if (mode === 'active-list-quota') assert.deepEqual(modelListKeys.slice(beforeModelList), ['Bearer dummy-primary', 'Bearer dummy-backup']);
        assert.equal(result.result.kind, 'succeeded');
        assert.equal(providerCalls, beforeHeal + (mode === 'active-rotated' ? 3 : 2));
        if (mode === 'active-rotated') assert.equal((await db.query('SELECT api_key FROM api_providers WHERE id=$1', [providerId])).rows[0].api_key, 'dummy-backup');
      }
      assert.equal((await fiveClient.finalize(otherRoomId, healJob)).result.kind, 'finalized');
      failProviderCall = null; secondQuotaCall = null; quotaModelListCall = null;
      await db.query("UPDATE api_providers SET api_key='dummy-primary',backup_keys=$2 WHERE id=$1", [providerId, JSON.stringify(['dummy-backup'])]);
    }
    await db.query("UPDATE api_providers SET model='mock-model' WHERE id=$1", [providerId]);
    await db.query('UPDATE characters SET model=NULL WHERE id=$1', [ids[0]]);
    // A definite quota rejection preserves the existing backup-key policy.
    const quotaJob = randomUUID();
    assert.equal((await http('POST', { action: 'create', jobId: quotaJob, content: '@Sherly uji kuota' }, auth, fiveBase)).status, 200);
    const beforeQuota = providerCalls;
    failProviderStatus = 429; failProviderCall = beforeQuota + 1;
    assert.equal((await fiveClient.step(otherRoomId, quotaJob, 0, 0)).result.kind, 'succeeded');
    assert.equal(providerCalls, beforeQuota + 2);
    const activeKeyState = (await db.query('SELECT api_key,backup_keys FROM api_providers WHERE id=$1', [providerId])).rows[0];
    assert.equal(activeKeyState.api_key, 'dummy-backup');
    assert.deepEqual(JSON.parse(activeKeyState.backup_keys), ['dummy-primary']);
    assert.equal((await fiveClient.finalize(otherRoomId, quotaJob)).result.kind, 'finalized');
    failProviderCall = null; failProviderStatus = 400;
    await db.query('DELETE FROM api_providers WHERE id=$1', [backupProviderId]);
    await db.query("UPDATE api_providers SET api_key='',backup_keys='[]' WHERE id=$1", [providerId]);

    // Upload a synthetic image via the same endpoint used by the local panel.
    const imageForm = new FormData();
    imageForm.append('file', new File([Buffer.from(imageData, 'base64')], 'dummy.png', { type: 'image/png' }));
    const imageUpload = await fetch(`${origin}/api/upload`, { method: 'POST', headers: { cookie: auth, origin }, body: imageForm, signal: AbortSignal.timeout(30000) });
    assert.equal(imageUpload.status, 200);
    const uploadUrl = (await imageUpload.json()).url;
    assert.match(uploadUrl, /^\/uploads\/[0-9a-f-]+\.png$/);
    uploadedFilePath = path.join(process.cwd(), 'public', 'uploads', path.basename(uploadUrl));
    const uploadedJob = randomUUID(), beforeUploadedImage = providerCalls;
    assert.equal((await http('POST', { action: 'create', jobId: uploadedJob, content: '@Sherly lihat gambar', imageUrl: uploadUrl }, auth, fiveBase)).status, 200);
    assert.equal((await fiveClient.step(otherRoomId, uploadedJob, 0, 0)).result.kind, 'succeeded');
    assert.equal(providerCalls, beforeUploadedImage + 1);
    assert.ok(JSON.stringify(providerBodies[beforeUploadedImage].messages).includes(`data:image/png;base64,${imageData}`));
    assert.equal((await fiveClient.finalize(otherRoomId, uploadedJob)).result.kind, 'finalized');

    // Fenced legacy experiment now runs the real collaboration generator, with
    // the same dummy HTTP provider and five actual local character records.
    const legacyChatUrl = `${origin}/api/brainstorm/${otherRoomId}/local-legacy-chat`;
    const legacyGateUrl = `${origin}/api/brainstorm/${otherRoomId}/legacy-writer`;
    assert.equal((await http('POST', { content: '@all' }, null, legacyChatUrl)).status, 404);
    assert.equal((await http('POST', { content: '@all' }, `aisherly_session=${otherToken}`, legacyChatUrl)).status, 404);
    assert.equal((await http('POST', { content: '@all' }, auth, legacyChatUrl, 'http://evil.example')).status, 403);
    assert.equal((await http('POST', { content: ' ' }, auth, legacyChatUrl)).status, 400);
    const beforeLegacy = providerCalls;
    const legacyResult = await http('POST', { content: '@all diskusi lokal', attachmentName: 'ref.txt', attachmentText: 'bahan dummy lokal' }, auth, legacyChatUrl);
    assert.equal(legacyResult.status, 200);
    assert.equal(legacyResult.json.result.kind, 'completed');
    assert.deepEqual(legacyResult.json.result.replies.map(row => row.characterId), allIds);
    assert.equal(providerCalls - beforeLegacy, 5);
    for (let index = 1; index < 5; index++) {
      const transcript = JSON.stringify(providerBodies[beforeLegacy + index].messages);
      assert.ok(transcript.includes('bahan dummy lokal'));
      for (let prior = 0; prior < index; prior++) assert.ok(transcript.includes(`Jawaban contoh nomor ${beforeLegacy + prior + 1}`));
    }
    assert.equal((await http('GET', null, auth, `${legacyGateUrl}?gateId=${legacyResult.json.result.gateId}`)).json.resolution, 'finalized');
    const beforeNoMentionLegacy = providerCalls;
    assert.equal((await http('POST', { content: 'catatan tanpa mention' }, auth, legacyChatUrl)).json.result.kind, 'completed');
    assert.equal(providerCalls, beforeNoMentionLegacy);

    // Corrupt an already saved reply while the second provider call is held.
    // Its 429 must not trigger a backup after the integrity preflight fails.
    await db.query("UPDATE api_providers SET api_key='dummy-primary',backup_keys=$2 WHERE id=$1", [providerId, JSON.stringify(['dummy-backup'])]);
    const beforeCorruptLegacy = providerCalls;
    failProviderStatus = 429; failProviderCall = beforeCorruptLegacy + 2; holdCall = beforeCorruptLegacy + 2;
    const corruptStarted = new Promise(resolve => { markCalled = resolve; });
    const corruptPending = http('POST', { content: '@all balasan berubah' }, auth, legacyChatUrl);
    let corruptTimer;
    try { await Promise.race([corruptStarted, new Promise((_, reject) => { corruptTimer = setTimeout(() => reject(new Error('legacy second provider not reached')), 20000); })]); }
    finally { clearTimeout(corruptTimer); }
    const corruptGate = (await http('GET', null, auth, legacyGateUrl)).json.gate;
    assert.ok(corruptGate?.gateId);
    const linked = (await db.query(`SELECT m.id,m.content FROM collaboration_legacy_bubbles b
      JOIN brainstorm_messages m ON m.id=b.message_id WHERE b.room_id=$1`, [otherRoomId])).rows;
    assert.equal(linked.length, 1);
    await db.query("UPDATE brainstorm_messages SET content='dummy altered' WHERE id=$1", [linked[0].id]);
    heldResponse(); heldResponse = null;
    assert.equal((await corruptPending).status, 500);
    assert.equal(providerCalls, beforeCorruptLegacy + 2);
    assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_legacy_bubbles WHERE room_id=$1', [otherRoomId])).rows[0].n, 1);
    assert.equal((await http('GET', null, auth, `${legacyGateUrl}?gateId=${corruptGate.gateId}`)).json.resolution, 'active');
    await db.query('UPDATE brainstorm_messages SET content=$2 WHERE id=$1', [linked[0].id, linked[0].content]);
    assert.equal((await http('POST', { gateId: corruptGate.gateId, confirmProviderMayStillRun: true }, auth, legacyGateUrl)).json.revoked, true);
    failProviderCall = null; failProviderStatus = 400;

    // The local legacy gate remains held for ambiguous outcomes, including
    // cases where the shared generator would otherwise try a backup key.
    await db.query("UPDATE api_providers SET api_key='dummy-primary',backup_keys=$2 WHERE id=$1", [providerId, JSON.stringify(['dummy-backup'])]);
    for (const failure of [503, 409, 'disconnect', 'empty-json']) {
      const beforeAmbiguousLegacy = providerCalls;
      failProviderStatus = failure; failProviderCall = beforeAmbiguousLegacy + 1;
      const response = await http('POST', { content: '@all ambigu dummy' }, auth, legacyChatUrl);
      assert.equal(response.status, 500, String(failure));
      assert.equal(providerCalls, beforeAmbiguousLegacy + 1, String(failure));
      const gate = (await http('GET', null, auth, legacyGateUrl)).json.gate;
      assert.ok(gate?.gateId);
      assert.equal('token' in gate, false);
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_legacy_bubbles WHERE room_id=$1', [otherRoomId])).rows[0].n, 0);
      assert.equal((await http('POST', { action: 'create', jobId: randomUUID(), content: '@all tidak boleh' }, auth, fiveBase)).status, 409);
      const keys = (await db.query('SELECT api_key,backup_keys FROM api_providers WHERE id=$1', [providerId])).rows[0];
      assert.equal(keys.api_key, 'dummy-primary');
      assert.deepEqual(JSON.parse(keys.backup_keys), ['dummy-backup']);
      assert.equal((await http('POST', { gateId: gate.gateId, confirmProviderMayStillRun: true }, auth, legacyGateUrl)).json.revoked, true);
      failProviderCall = null;
    }
    // Definite quota rejection can still use the established backup policy.
    const beforeLegacyQuota = providerCalls;
    failProviderStatus = 429; failProviderCall = beforeLegacyQuota + 1;
    const legacyQuota = await http('POST', { content: '@Sherly kuota dummy' }, auth, legacyChatUrl);
    assert.equal(legacyQuota.status, 200);
    assert.equal(legacyQuota.json.result.kind, 'completed');
    assert.equal(providerCalls, beforeLegacyQuota + 2);
    failProviderCall = null; failProviderStatus = 400;
    await db.query("UPDATE api_providers SET api_key='',backup_keys='[]' WHERE id=$1", [providerId]);

    // The provider may still run after explicit revocation; its late result is
    // fenced and no further talent is called. Queue cannot start while gated.
    holdNext = true;
    let startLegacy;
    const startedLegacy = new Promise(resolve => { startLegacy = resolve; });
    markCalled = startLegacy;
    const beforeLateLegacy = providerCalls;
    const beforeLateBubbles = (await db.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [otherRoomId])).rows[0].n;
    replyOverrideCall = beforeLateLegacy + 1; replyOverrideText = '[Arka]: identitas salah';
    const pendingLegacy = http('POST', { content: '@all terlambat' }, auth, legacyChatUrl);
    let legacyTimer;
    try { await Promise.race([startedLegacy, new Promise((_, reject) => { legacyTimer = setTimeout(() => reject(new Error('legacy mock provider not reached')), 20000); })]); }
    finally { clearTimeout(legacyTimer); }
    const activeLegacy = (await http('GET', null, auth, legacyGateUrl)).json.gate;
    assert.ok(activeLegacy?.gateId);
    assert.equal((await http('POST', { action: 'create', jobId: randomUUID(), content: '@all antrean pesaing' }, auth, fiveBase)).status, 409);
    assert.equal((await http('POST', { gateId: activeLegacy.gateId, confirmProviderMayStillRun: true }, auth, legacyGateUrl)).json.revoked, true);
    heldResponse(); heldResponse = null;
    assert.equal((await pendingLegacy).status, 409);
    replyOverrideCall = null;
    assert.equal(providerCalls, beforeLateLegacy + 1);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [otherRoomId])).rows[0].n, beforeLateBubbles);
    assert.equal((await http('GET', null, auth, `${legacyGateUrl}?gateId=${activeLegacy.gateId}`)).json.resolution, 'revoked');
    const lateReply = await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND content=$2', [otherRoomId, `Jawaban contoh nomor ${beforeLateLegacy + 1}.`]);
    assert.equal(lateReply.rows[0].n, 0);
    // An ambiguous error arriving after revocation is stale, not an active-gate
    // provider error. It must not trigger backup or the next participant.
    const beforeLateError = providerCalls;
    const beforeLateErrorBubbles = (await db.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [otherRoomId])).rows[0].n;
    failProviderCall = beforeLateError + 1; failProviderStatus = 503; holdNext = true;
    const lateErrorStarted = new Promise(resolve => { markCalled = resolve; });
    const lateErrorPending = http('POST', { content: '@all kesalahan terlambat' }, auth, legacyChatUrl);
    try { await Promise.race([lateErrorStarted, new Promise((_, reject) => { legacyTimer = setTimeout(() => reject(new Error('legacy failed provider not reached')), 20000); })]); }
    finally { clearTimeout(legacyTimer); }
    const lateErrorGate = (await http('GET', null, auth, legacyGateUrl)).json.gate;
    assert.ok(lateErrorGate?.gateId);
    assert.equal((await http('POST', { gateId: lateErrorGate.gateId, confirmProviderMayStillRun: true }, auth, legacyGateUrl)).json.revoked, true);
    heldResponse(); heldResponse = null;
    const lateErrorResult = await lateErrorPending;
    assert.equal(lateErrorResult.status, 409);
    assert.match(lateErrorResult.json.error, /Gate berubah/);
    assert.equal(providerCalls, beforeLateError + 1);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [otherRoomId])).rows[0].n, beforeLateErrorBubbles);
    assert.equal((await http('GET', null, auth, `${legacyGateUrl}?gateId=${lateErrorGate.gateId}`)).json.resolution, 'revoked');
    failProviderCall = null; failProviderStatus = 400;

    // A definite 429 could use another key, but not after the gate was revoked.
    await db.query("UPDATE api_providers SET api_key='dummy-primary',backup_keys=$2 WHERE id=$1", [providerId, JSON.stringify(['dummy-backup'])]);
    const beforeRevokedQuota = providerCalls;
    failProviderCall = beforeRevokedQuota + 1; failProviderStatus = 429; holdNext = true;
    const quotaStarted = new Promise(resolve => { markCalled = resolve; });
    const quotaPending = http('POST', { content: '@Sherly kuota terlambat' }, auth, legacyChatUrl);
    try { await Promise.race([quotaStarted, new Promise((_, reject) => { legacyTimer = setTimeout(() => reject(new Error('legacy quota provider not reached')), 20000); })]); }
    finally { clearTimeout(legacyTimer); }
    const quotaGate = (await http('GET', null, auth, legacyGateUrl)).json.gate;
    assert.ok(quotaGate?.gateId);
    assert.equal((await http('POST', { gateId: quotaGate.gateId, confirmProviderMayStillRun: true }, auth, legacyGateUrl)).json.revoked, true);
    heldResponse(); heldResponse = null;
    assert.equal((await quotaPending).status, 409);
    assert.equal(providerCalls, beforeRevokedQuota + 1);
    const unchangedKeys = (await db.query('SELECT api_key,backup_keys FROM api_providers WHERE id=$1', [providerId])).rows[0];
    assert.equal(unchangedKeys.api_key, 'dummy-primary');
    assert.deepEqual(JSON.parse(unchangedKeys.backup_keys), ['dummy-backup']);
    failProviderCall = null; failProviderStatus = 400;

    // A backup response arriving after gate revocation cannot promote its key.
    const beforeLegacyPromotion = providerCalls;
    failProviderStatus = 429; failProviderCall = beforeLegacyPromotion + 1; holdCall = beforeLegacyPromotion + 2;
    const promotionStarted = new Promise(resolve => { markCalled = resolve; });
    const promotionPending = http('POST', { content: '@Sherly promosi terlambat' }, auth, legacyChatUrl);
    try { await Promise.race([promotionStarted, new Promise((_, reject) => { legacyTimer = setTimeout(() => reject(new Error('legacy backup not reached')), 20000); })]); }
    finally { clearTimeout(legacyTimer); }
    const promotionGate = (await http('GET', null, auth, legacyGateUrl)).json.gate;
    assert.ok(promotionGate?.gateId);
    assert.equal((await http('POST', { gateId: promotionGate.gateId, confirmProviderMayStillRun: true }, auth, legacyGateUrl)).json.revoked, true);
    heldResponse(); heldResponse = null;
    assert.equal((await promotionPending).status, 409);
    assert.equal(providerCalls, beforeLegacyPromotion + 2);
    let providerState = (await db.query('SELECT api_key,backup_keys,model FROM api_providers WHERE id=$1', [providerId])).rows[0];
    assert.equal(providerState.api_key, 'dummy-primary');
    assert.deepEqual(JSON.parse(providerState.backup_keys), ['dummy-backup']);
    failProviderCall = null; failProviderStatus = 400;

    // A model list arriving after revocation cannot heal provider or character.
    await db.query("UPDATE api_providers SET model='old-mock-model' WHERE id=$1", [providerId]);
    await db.query("UPDATE characters SET model='old-mock-model' WHERE id=$1", [ids[0]]);
    const beforeLegacyHeal = providerCalls, beforeLegacyModels = modelListCalls;
    const beforeLegacyHealBubbles = (await db.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [otherRoomId])).rows[0].n;
    failProviderCall = beforeLegacyHeal + 1; failProviderStatus = 404; holdModelList = true;
    const legacyListStarted = new Promise(resolve => { modelListStarted = resolve; });
    const healPending = http('POST', { content: '@Sherly model terlambat' }, auth, legacyChatUrl);
    try { await Promise.race([legacyListStarted, new Promise((_, reject) => { legacyTimer = setTimeout(() => reject(new Error('legacy model list not reached')), 20000); })]); }
    finally { clearTimeout(legacyTimer); }
    const healGate = (await http('GET', null, auth, legacyGateUrl)).json.gate;
    assert.ok(healGate?.gateId);
    assert.equal((await http('POST', { gateId: healGate.gateId, confirmProviderMayStillRun: true }, auth, legacyGateUrl)).json.revoked, true);
    releaseModelList(); releaseModelList = undefined;
    const healResult = await healPending;
    assert.equal(healResult.status, 409);
    assert.match(healResult.json.error, /Gate berubah/);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1 AND role='assistant'", [otherRoomId])).rows[0].n, beforeLegacyHealBubbles);
    assert.equal(providerCalls, beforeLegacyHeal + 1);
    assert.equal(modelListCalls, beforeLegacyModels + 1);
    providerState = (await db.query('SELECT api_key,backup_keys,model FROM api_providers WHERE id=$1', [providerId])).rows[0];
    assert.equal(providerState.model, 'old-mock-model');
    assert.equal((await db.query('SELECT model FROM characters WHERE id=$1', [ids[0]])).rows[0].model, 'old-mock-model');
    // With an active gate and unchanged settings, model healing still works.
    const beforeActiveHeal = providerCalls;
    failProviderStatus = 404; failProviderCall = beforeActiveHeal + 1;
    const activeHeal = await http('POST', { content: '@Sherly model aktif' }, auth, legacyChatUrl);
    assert.equal(activeHeal.status, 200);
    assert.equal(activeHeal.json.result.kind, 'completed');
    assert.equal(providerCalls, beforeActiveHeal + 2);
    assert.equal((await db.query('SELECT model FROM api_providers WHERE id=$1', [providerId])).rows[0].model, 'new-mock-model');
    assert.equal((await db.query('SELECT model FROM characters WHERE id=$1', [ids[0]])).rows[0].model, null);
    failProviderCall = null; failProviderStatus = 400;
    await db.query("UPDATE api_providers SET api_key='',backup_keys='[]',model='mock-model' WHERE id=$1", [providerId]);
    await db.query('UPDATE characters SET model=NULL WHERE id=$1', [ids[0]]);
    assert.equal((await http('POST', { content: '@all', expectedUserId: otherUserId }, auth, legacyChatUrl)).status, 409);
    // Exercise the mode selector through jsdom, real Next and local PostgreSQL.
    const modesDom = new JSDOM('<!doctype html><html><body></body></html>', { url: origin });
    globalThis.window = modesDom.window; globalThis.document = modesDom.window.document;
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: modesDom.window.navigator });
    globalThis.IS_REACT_ACT_ENVIRONMENT = true;
    const { LocalQueuePanel } = await import('../src/app/dev/collaboration-queue/panel.tsx');
    const { waitFor } = await import('@testing-library/react');
    let modePosts = 0;
    globalThis.fetch = async (url, init = {}) => {
      const response = await originalFetch(new URL(url, origin), { ...init, headers: { ...init.headers, cookie: auth, origin }, signal: AbortSignal.timeout(30000) });
      if (url.endsWith('/local-legacy-chat') && init.method === 'POST') { modePosts++; assert.equal(response.status, 200); throw new Error('response lost after commit'); }
      return response;
    };
    const beforePanel = providerCalls;
    try {
      let view = render(React.createElement(LocalQueuePanel));
      const choose = async () => {
        fireEvent.click(view.getByRole('button', { name: 'Muat ruangan uji' }));
        await waitFor(() => assert.ok([...view.getByRole('combobox', { name: 'Ruangan' }).options].some(option => option.value === otherRoomId)));
        fireEvent.change(view.getByRole('combobox', { name: 'Ruangan' }), { target: { value: otherRoomId } });
        fireEvent.click(view.getByRole('button', { name: 'Periksa antrean aktif' }));
      };
      await choose();
      await waitFor(() => assert.equal(view.getByRole('combobox', { name: 'Mode uji' }).disabled, false));
      fireEvent.click(view.getByRole('button', { name: 'Buka tampilan chat uji' }));
      fireEvent.change(view.getByRole('textbox', { name: 'Tulis pesan' }), { target: { value: '@all antrean panel' } });
      fireEvent.click(view.getByRole('button', { name: 'Kirim' }));
      await view.findAllByText(/Pesan tersimpan. Jalankan giliran secara manual/);
      fireEvent.click(view.getByRole('button', { name: 'Jalankan hingga berhenti' }));
      await view.findAllByText(/Giliran selesai. Selesaikan kesinambungan secara manual/, {}, { timeout: 30000 });
      assert.equal(providerCalls - beforePanel, 5);
      fireEvent.click(view.getByRole('button', { name: 'Selesaikan kesinambungan' }));
      await view.findAllByText(/Kesinambungan diproses sesuai pengaturan/);
      fireEvent.change(view.getByRole('combobox', { name: 'Mode uji' }), { target: { value: 'legacy' } });
      fireEvent.change(view.getByRole('textbox', { name: 'Tulis pesan' }), { target: { value: '@all panel lokal' } });
      fireEvent.click(view.getByRole('button', { name: 'Kirim' }));
      await view.findAllByText(/Koneksi atau permintaan gagal/, {}, { timeout: 30000 });
      assert.equal(modePosts, 1);
      assert.equal(providerCalls - beforePanel, 10);
      view.unmount();
      view = render(React.createElement(LocalQueuePanel));
      await choose();
      await view.findByText(/Hasil mode lama belum pasti\. Periksa gate dan riwayat; jangan kirim ulang otomatis/);
      assert.equal(view.getByRole('textbox', { name: 'Pesan uji' }).disabled, true);
      assert.equal(modePosts, 1);
      assert.equal(providerCalls - beforePanel, 10);
      await db.query("INSERT INTO characters(id,user_id,name) VALUES($1,$2,'Karakter hapus dummy')", [uiCharacterId, userId]);
      for (const room of [roomId, otherRoomId]) await db.query('INSERT INTO brainstorm_room_members(id,room_id,character_id,created_at) VALUES($1,$2,$3,clock_timestamp())', [randomUUID(), room, uiCharacterId]);
      fireEvent.click(view.getByRole('button', { name: 'Muat ruangan uji' }));
      await waitFor(() => assert.equal(view.getByRole('button', { name: 'Muat ruangan uji' }).disabled, false));
      // Actual room controls use the guarded local mutation endpoint. A writer
      // appearing after inspection must still block the delete transaction.
      fireEvent.change(view.getByRole('combobox', { name: 'Ruangan' }), { target: { value: roomId } });
      fireEvent.click(view.getByRole('button', { name: 'Periksa antrean aktif' }));
      await waitFor(() => assert.equal(view.getByRole('button', { name: 'Buka tampilan chat uji' }).disabled, false));
      fireEvent.click(view.getByRole('button', { name: 'Buka tampilan chat uji' }));
      modesDom.window.confirm = () => true;
      const previousConfirm = globalThis.confirm;
      globalThis.confirm = () => true;
      try {
        const otherGate = randomUUID();
        await db.query('INSERT INTO collaboration_legacy_writers(room_id,gate_id,token) VALUES($1,$2,$3)', [otherRoomId, otherGate, randomUUID()]);
        fireEvent.change(view.getByRole('combobox', { name: 'Karakter dummy' }), { target: { value: uiCharacterId } });
        fireEvent.click(view.getByRole('button', { name: 'Hapus karakter dummy' }));
        await view.findAllByText(/Karakter atau ruang sedang dipakai/);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE character_id=$1', [uiCharacterId])).rows[0].n, 2);
        assert.equal((await http('POST', { gateId: otherGate, confirmProviderMayStillRun: true }, auth, legacyGateUrl)).json.revoked, true);
        fireEvent.click(view.getByRole('button', { name: 'Periksa antrean aktif' }));
        await waitFor(() => assert.equal(view.getByRole('combobox', { name: 'Karakter dummy' }).disabled, false));
        fireEvent.click(view.getByRole('button', { name: 'Hapus karakter dummy' }));
        await view.findAllByText(/Karakter dummy dihapus dari database uji/);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM characters WHERE id=$1', [uiCharacterId])).rows[0].n, 0);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_room_members WHERE character_id=$1', [uiCharacterId])).rows[0].n, 0);
        const protectedGate = randomUUID();
        await db.query('INSERT INTO collaboration_legacy_writers(room_id,gate_id,token) VALUES($1,$2,$3)', [roomId, protectedGate, randomUUID()]);
        const priorCount = (await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n;
        assert.ok(priorCount > 0);
        fireEvent.click(view.getByRole('button', { name: 'Bersihkan' }));
        await view.findAllByText(/Ruang sedang dipakai/);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, priorCount);
        assert.equal((await http('POST', { gateId: protectedGate, confirmProviderMayStillRun: true }, auth, `${origin}/api/brainstorm/${roomId}/legacy-writer`)).json.revoked, true);
        fireEvent.click(view.getByRole('button', { name: 'Periksa antrean aktif' }));
        await waitFor(() => assert.equal(view.getByRole('textbox', { name: 'Tulis pesan' }).disabled, false));
        fireEvent.click(view.getByRole('button', { name: 'Bersihkan' }));
        await view.findAllByText(/Riwayat ruang uji dibersihkan/);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_messages WHERE room_id=$1', [roomId])).rows[0].n, 0);
        fireEvent.click(view.getByRole('button', { name: 'Hapus meja' }));
        await view.findByText(/Ruang uji dihapus/);
        assert.equal((await db.query('SELECT count(*)::int AS n FROM brainstorm_rooms WHERE id=$1', [roomId])).rows[0].n, 0);
      } finally { globalThis.confirm = previousConfirm; }
    } finally {
      await (await import('@testing-library/react')).act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      cleanup();
      await (await import('@testing-library/react')).act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
      modesDom.window.close(); globalThis.fetch = originalFetch;
      delete globalThis.window; delete globalThis.document; delete globalThis.IS_REACT_ACT_ENVIRONMENT;
      if (originalNavigator) Object.defineProperty(globalThis, 'navigator', originalNavigator); else delete globalThis.navigator;
    }


    // Hold a real HTTP mock response while the source changes. The returned
    // response must not become a bubble or trigger another paid attempt.
    const saveRoom = randomUUID(), saveJob = randomUUID();
    const saveBase = `${origin}/api/brainstorm/${saveRoom}/queue`;
    try {
      await db.query("INSERT INTO brainstorm_rooms(id,user_id,mode) VALUES($1,$2,'scene')", [saveRoom, userId]);
      await db.query('INSERT INTO brainstorm_room_members(id,room_id,character_id) VALUES($1,$2,$3)', [randomUUID(), saveRoom, ids[0]]);
      assert.equal((await http('POST', { action: 'create', jobId: saveJob, content: '@Sherly simpan aman' }, auth, saveBase)).status, 200);
      const sourceId = (await db.query('SELECT user_message_id FROM collaboration_jobs WHERE id=$1', [saveJob])).rows[0].user_message_id;
      const beforeSave = providerCalls;
      const waiting = new Promise(resolve => { markCalled = resolve; });
      holdNext = true;
      const pendingSave = http('POST', { action: 'step', jobId: saveJob, ordinal: 0, uncertaintyVersion: 0 }, auth, saveBase);
      let timer;
      try { await Promise.race([waiting, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('mock provider not reached')), 20000); })]); }
      finally { clearTimeout(timer); }
      await db.query("UPDATE brainstorm_messages SET content='changed during provider' WHERE id=$1", [sourceId]);
      heldResponse(); heldResponse = undefined;
      assert.equal((await pendingSave).json.result.kind, 'uncertain');
      assert.equal(providerCalls, beforeSave + 1);
      const paused = (await http('GET', null, auth, `${saveBase}?jobId=${saveJob}`)).json.queue;
      assert.equal(paused.contextIntegrity, 'inconsistent');
      assert.equal(paused.turns[0].uncertaintyReason, 'context_invalid');
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [saveJob])).rows[0].n, 0);
      for (const choice of ['retry', 'skip']) {
        const blocked = await http('POST', { action: 'resolve', jobId: saveJob, ordinal: 0, choice, uncertaintyVersion: 1, ...(choice === 'retry' ? { confirmProviderMayStillRun: true } : {}) }, auth, saveBase);
        assert.equal(blocked.status, 409);
      }
      assert.equal(providerCalls, beforeSave + 1);
      await db.query("UPDATE brainstorm_messages SET content='@Sherly simpan aman' WHERE id=$1", [sourceId]);
      assert.equal((await http('POST', { action: 'resolve', jobId: saveJob, ordinal: 0, choice: 'skip', uncertaintyVersion: 1 }, auth, saveBase)).json.changed, true);
      assert.equal(providerCalls, beforeSave + 1);
      assert.equal((await http('POST', { action: 'finalize', jobId: saveJob }, auth, saveBase)).status, 200);

      // The first provider response contains another member's label. If source
      // changes while it is held, identity correction must not call it again.
      await db.query('INSERT INTO brainstorm_room_members(id,room_id,character_id) VALUES($1,$2,$3)', [randomUUID(), saveRoom, ids[1]]);
      const correctionJob = randomUUID(), beforeCorrection = providerCalls;
      assert.equal((await http('POST', { action: 'create', jobId: correctionJob, content: '@Sherly koreksi aman' }, auth, saveBase)).status, 200);
      const correctionSource = (await db.query('SELECT user_message_id FROM collaboration_jobs WHERE id=$1', [correctionJob])).rows[0].user_message_id;
      replyOverrideCall = beforeCorrection + 1; replyOverrideText = '[Arka]: identitas salah';
      const correctionWaiting = new Promise(resolve => { markCalled = resolve; });
      holdNext = true;
      const pendingCorrection = http('POST', { action: 'step', jobId: correctionJob, ordinal: 0, uncertaintyVersion: 0 }, auth, saveBase);
      try { await Promise.race([correctionWaiting, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('mock provider not reached')), 20000); })]); }
      finally { clearTimeout(timer); }
      await db.query("UPDATE brainstorm_messages SET content='changed before correction' WHERE id=$1", [correctionSource]);
      heldResponse(); heldResponse = undefined;
      assert.equal((await pendingCorrection).json.result.kind, 'uncertain');
      assert.equal(providerCalls, beforeCorrection + 1);
      const correctionStatus = (await http('GET', null, auth, `${saveBase}?jobId=${correctionJob}`)).json.queue;
      assert.equal(correctionStatus.turns[0].uncertaintyReason, 'context_invalid');
      assert.equal((await db.query('SELECT count(*)::int AS n FROM collaboration_turn_messages WHERE job_id=$1', [correctionJob])).rows[0].n, 0);
      replyOverrideCall = null;
    } finally {
      if (heldResponse) { heldResponse(); heldResponse = undefined; }
      await db.query('DELETE FROM brainstorm_rooms WHERE id=$1', [saveRoom]);
    }


  } finally {
    if (uploadedFilePath) await unlink(uploadedFilePath).catch((error) => { if (error.code !== 'ENOENT') throw error; });
    if (heldResponse) heldResponse();
    if (releaseModelList) releaseModelList();
    await new Promise((resolve) => mock.close(resolve));
    if (schemaCreated) {
      await db.query('DELETE FROM brainstorm_rooms WHERE id=$1 OR id=$2', [roomId, otherRoomId]);
      await db.query('DELETE FROM characters WHERE id=ANY($1::uuid[])', [[...ids, ...extraIds, uiCharacterId]]);
      await db.query('DELETE FROM api_providers WHERE id=$1', [providerId]);
      await db.query('DELETE FROM users WHERE id=$1 OR id=$2', [userId, otherUserId]);
      if (revisionSchemaCreated) await db.query('DROP TRIGGER test_memory_toggle_revision ON characters; DROP TRIGGER test_memory_toggle_initialize ON characters; DROP FUNCTION test_record_memory_toggle(); DROP FUNCTION test_initialize_memory_toggle(); DROP TABLE test_memory_toggle_versions; DROP SEQUENCE test_memory_recovery_versions');
      await db.query('DROP TABLE collaboration_legacy_resolutions, collaboration_room_creation_requests, collaboration_turn_messages, collaboration_turns, collaboration_job_participants, collaboration_legacy_bubbles, collaboration_legacy_participants, collaboration_legacy_writers, collaboration_jobs');
    }
    await db.end();
  }
});
