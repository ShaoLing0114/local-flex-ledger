import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createLedgerServer } from '../server.mjs';

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function httpJson(base, pathname, { method = 'GET', body, cookie } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-json response */
  }
  return { status: res.status, json, text, res };
}

function grabCookie(response) {
  const raw = response.headers.get('set-cookie');
  assert.ok(raw, 'expected Set-Cookie');
  return raw.split(';')[0];
}

async function readStreamUntil(reader, predicate, timeoutMs = 3000) {
  const decoder = new TextDecoder();
  let text = '';
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const remaining = timeoutMs - (Date.now() - start);
    const result = await Promise.race([
      reader.read(),
      new Promise((_, reject) => setTimeout(() => reject(new Error(`stream timeout: ${text.slice(-300)}`)), remaining)),
    ]);
    if (result.done) break;
    text += decoder.decode(result.value, { stream: true });
    if (predicate(text)) return text;
  }
  throw new Error(`stream did not match in time: ${text.slice(-300)}`);
}

test('local-first ledger server: full flow, isolation, encryption, AI proxy', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flex-ledger-test-'));
  const server = createLedgerServer({ dataDir });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  let mockUpstream;
  try {
    // --- static app & health ---
    const page = await fetch(base + '/');
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.match(await page.text(), /本机灵活账本|local-flex-ledger|Ledger/);
    assert.ok(page.headers.get('content-security-policy')?.includes("script-src 'self'"));
    const health = await httpJson(base, '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    const serverInfo = await httpJson(base, '/api/server-info');
    assert.equal(serverInfo.status, 200);
    assert.equal(serverInfo.json.lan, false);
    assert.equal(serverInfo.json.urls.length, 1);
    assert.match(serverInfo.json.urls[0], /^http:\/\/127\.0\.0\.1:\d+$/);

    // --- auth walls ---
    assert.equal((await httpJson(base, '/api/auth/me')).status, 401);
    assert.equal((await httpJson(base, '/api/state')).status, 401);

    // --- validation ---
    assert.equal((await httpJson(base, '/api/auth/register', { method: 'POST', body: { username: 'a', password: 'long-enough-1' } })).status, 400);
    assert.equal((await httpJson(base, '/api/auth/register', { method: 'POST', body: { username: 'alice', password: 'short' } })).status, 400);

    // --- register alice ---
    const aliceReg = await httpJson(base, '/api/auth/register', {
      method: 'POST',
      body: { username: 'Alice', password: 'Correct-Horse-9' },
    });
    assert.equal(aliceReg.status, 200, aliceReg.text);
    const aliceId = aliceReg.json.user.id;
    let aliceCookie = grabCookie(aliceReg.res);
    assert.match(aliceCookie, /^flexledger_session=/);
    assert.equal(aliceReg.json.user.username, 'Alice');
    assert.equal(JSON.stringify(aliceReg.json).includes('Correct-Horse-9'), false);
    assert.equal(JSON.stringify(aliceReg.json).includes('authHash'), false);
    assert.equal((await httpJson(base, '/api/auth/register', { method: 'POST', body: { username: 'ALICE', password: 'Another-pass-1' } })).status, 409);
    const me = await httpJson(base, '/api/auth/me', { cookie: aliceCookie });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.id, aliceId);

    // --- state round trip ---
    const initial = await httpJson(base, '/api/state', { cookie: aliceCookie });
    assert.equal(initial.status, 200);
    assert.deepEqual(initial.json.state, { version: 1 });
    assert.equal(initial.json.revision, 0);
    const sampleState = {
      version: 1,
      transactions: [
        { id: 't1', date: '2026-12-01', description: '合成测试摘要', amount: 12500, flow: 'in', attributeId: 'a_income', categoryId: 'c_side', accountId: 'a_bank', status: 'confirmed' },
      ],
      budgets: [],
      accounts: [{ id: 'a_bank', name: '测试账户', openingBalance: 10000 }],
    };
    const saved = await httpJson(base, '/api/state', { method: 'PUT', cookie: aliceCookie, body: { state: sampleState } });
    assert.equal(saved.status, 200, saved.text);
    assert.ok(saved.json.updatedAt);
    assert.equal(saved.json.revision, 1);
    const loaded = await httpJson(base, '/api/state', { cookie: aliceCookie });
    assert.deepEqual(loaded.json.state, sampleState);
    assert.equal(loaded.json.revision, 1);

    // --- optimistic concurrency: a stale device cannot overwrite a newer revision ---
    const staleSave = await httpJson(base, '/api/state', {
      method: 'PUT', cookie: aliceCookie, body: { state: { ...sampleState, stale: true }, baseRevision: 0 },
    });
    assert.equal(staleSave.status, 409);
    assert.equal(staleSave.json.code, 'SYNC_CONFLICT');
    assert.equal(staleSave.json.revision, 1);
    assert.deepEqual((await httpJson(base, '/api/state', { cookie: aliceCookie })).json.state, sampleState);
    const secondSave = await httpJson(base, '/api/state', {
      method: 'PUT', cookie: aliceCookie, body: { state: sampleState, baseRevision: 1, clientId: 'test-device-b' },
    });
    assert.equal(secondSave.status, 200, secondSave.text);
    assert.equal(secondSave.json.revision, 2);
    const meta = await httpJson(base, '/api/state/meta', { cookie: aliceCookie });
    assert.equal(meta.json.revision, 2);

    // --- another logged-in device receives the revision change over SSE ---
    const abort = new AbortController();
    const sseResponse = await fetch(base + '/api/events', {
      headers: { Cookie: aliceCookie },
      signal: abort.signal,
    });
    assert.equal(sseResponse.status, 200);
    assert.match(sseResponse.headers.get('content-type'), /text\/event-stream/);
    const sseReader = sseResponse.body.getReader();
    const hello = await readStreamUntil(sseReader, (text) => text.includes('event: sync'));
    assert.match(hello, /"revision":2/);
    const pushFromOtherDevice = await httpJson(base, '/api/state', {
      method: 'PUT', cookie: aliceCookie, body: { state: sampleState, baseRevision: 2, clientId: 'test-device-b' },
    });
    assert.equal(pushFromOtherDevice.status, 200);
    assert.equal(pushFromOtherDevice.json.revision, 3);
    const pushedEvent = await readStreamUntil(sseReader, (text) => text.includes('"revision":3'));
    assert.match(pushedEvent, /"clientId":"test-device-b"/);
    await sseReader.cancel();
    abort.abort();

    // --- vault is encrypted on disk ---
    const vaultFile = path.join(dataDir, 'vaults', `${aliceId}.vault.json`);
    const vaultRaw = fs.readFileSync(vaultFile, 'utf8');
    const vaultJson = JSON.parse(vaultRaw);
    assert.equal(vaultJson.algorithm, 'aes-256-gcm');
    assert.equal(vaultRaw.includes('合成测试摘要'), false);
    assert.equal(vaultRaw.includes('"amount":12500'), false);
    const usersRaw = fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8');
    assert.equal(usersRaw.includes('Correct-Horse-9'), false);
    assert.equal(usersRaw.includes('a_income'), false);

    // --- separate local account has its own empty vault ---
    const bobReg = await httpJson(base, '/api/auth/register', {
      method: 'POST',
      body: { username: '小明_local', password: 'Bob-Password-22' },
    });
    assert.equal(bobReg.status, 200, bobReg.text);
    const bobCookie = grabCookie(bobReg.res);
    const bobState = await httpJson(base, '/api/state', { cookie: bobCookie });
    assert.deepEqual(bobState.json.state, { version: 1 });
    assert.equal(bobState.json.revision, 0);
    const bobSave = await httpJson(base, '/api/state', { method: 'PUT', cookie: bobCookie, body: { state: { version: 1, note: 'bob only' } } });
    assert.equal(bobSave.status, 200);
    const aliceStill = await httpJson(base, '/api/state', { cookie: aliceCookie });
    assert.deepEqual(aliceStill.json.state, sampleState);
    const bobLoaded = await httpJson(base, '/api/state', { cookie: bobCookie });
    assert.equal(bobLoaded.json.state.note, 'bob only');

    // --- logout invalidates session ---
    assert.equal((await httpJson(base, '/api/auth/logout', { method: 'POST', cookie: bobCookie })).status, 200);
    assert.equal((await httpJson(base, '/api/auth/me', { cookie: bobCookie })).status, 401);

    // --- login, wrong password rate limits gently ---
    assert.equal((await httpJson(base, '/api/auth/login', { method: 'POST', body: { username: 'Alice', password: 'wrong-password' } })).status, 401);
    const aliceLogin = await httpJson(base, '/api/auth/login', { method: 'POST', body: { username: 'alice', password: 'Correct-Horse-9' } });
    assert.equal(aliceLogin.status, 200, aliceLogin.text);
    aliceCookie = grabCookie(aliceLogin.res);
    assert.deepEqual((await httpJson(base, '/api/state', { cookie: aliceCookie })).json.state, sampleState);

    // --- change password re-encrypts vault, old password stops working ---
    const badChange = await httpJson(base, '/api/auth/change-password', {
      method: 'POST', cookie: aliceCookie, body: { oldPassword: 'nope', newPassword: 'New-Password-77' },
    });
    assert.equal(badChange.status, 400);
    const changed = await httpJson(base, '/api/auth/change-password', {
      method: 'POST', cookie: aliceCookie, body: { oldPassword: 'Correct-Horse-9', newPassword: 'New-Password-77' },
    });
    assert.equal(changed.status, 200, changed.text);
    // old session token remains the current one; other sessions were revoked
    assert.equal((await httpJson(base, '/api/state', { cookie: aliceCookie })).status, 200);
    assert.equal((await httpJson(base, '/api/auth/login', { method: 'POST', body: { username: 'alice', password: 'Correct-Horse-9' } })).status, 401);
    const newLogin = await httpJson(base, '/api/auth/login', { method: 'POST', body: { username: 'alice', password: 'New-Password-77' } });
    assert.equal(newLogin.status, 200, newLogin.text);
    assert.deepEqual((await httpJson(base, '/api/state', { cookie: grabCookie(newLogin.res) })).json.state, sampleState);

    // --- AI proxy is authenticated and forwards to the chosen API only ---
    assert.equal((await httpJson(base, '/api/ai/summarize', { method: 'POST', body: { endpoint: 'http://127.0.0.1:1', model: 'x', messages: [{ role: 'user', content: 'x' }] } })).status, 401);
    let captured = null;
    mockUpstream = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      captured = { url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ model: 'mock-model', choices: [{ message: { content: '**模拟总结**\\n\\n测试成功' } }], usage: { total_tokens: 12 } }));
    });
    const mockPort = await listen(mockUpstream);
    const aiRes = await httpJson(base, '/api/ai/summarize', {
      method: 'POST',
      cookie: aliceCookie,
      body: {
        endpoint: `http://127.0.0.1:${mockPort}/v1/chat/completions`,
        apiKey: 'sk-test-secret-value',
        model: 'mock-model',
        messages: [{ role: 'system', content: '只总结数据' }, { role: 'user', content: '{"summary":{"income":500}}' }],
      },
    });
    assert.equal(aiRes.status, 200, aiRes.text);
    assert.equal(aiRes.json.text, '**模拟总结**\\n\\n测试成功');
    assert.equal(JSON.stringify(aiRes.json).includes('sk-test-secret-value'), false);
    assert.equal(captured.auth, 'Bearer sk-test-secret-value');
    assert.equal(captured.url, '/v1/chat/completions');
    assert.equal(captured.body.model, 'mock-model');
    assert.equal(captured.body.stream, false);
    assert.equal(captured.body.temperature, 0.3);
    assert.equal(captured.body.messages.length, 2);
    const badEndpoint = await httpJson(base, '/api/ai/summarize', {
      method: 'POST', cookie: aliceCookie, body: { endpoint: 'file:///etc/passwd', model: 'x', messages: [{ role: 'user', content: 'x' }] },
    });
    assert.equal(badEndpoint.status, 400);

    // --- upstream errors become readable 502 without leaking the key ---
    mockUpstream.removeAllListeners('request');
    mockUpstream.on('request', (req, res) => {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '无效的 API Key' } }));
    });
    const upstreamFail = await httpJson(base, '/api/ai/summarize', {
      method: 'POST', cookie: aliceCookie,
      body: { endpoint: `http://127.0.0.1:${mockPort}/v1/chat/completions`, apiKey: 'sk-secret-should-not-leak', model: 'mock-model', messages: [{ role: 'user', content: 'x' }] },
    });
    assert.equal(upstreamFail.status, 502);
    assert.match(upstreamFail.json.error, /AI 接口返回 401/);
    assert.equal(upstreamFail.text.includes('sk-secret-should-not-leak'), false);

    // --- soft-delete local account requires password ---
    assert.equal((await httpJson(base, '/api/auth/account', { method: 'DELETE', cookie: aliceCookie, body: { password: 'wrong' } })).status, 400);
    assert.equal((await httpJson(base, '/api/auth/account', { method: 'DELETE', cookie: aliceCookie, body: { password: 'New-Password-77' } })).status, 200);
    assert.equal(fs.existsSync(vaultFile), false);
    assert.equal((await httpJson(base, '/api/auth/me', { cookie: aliceCookie })).status, 401);
    assert.equal((await httpJson(base, '/api/auth/login', { method: 'POST', body: { username: 'alice', password: 'New-Password-77' } })).status, 401);
  } finally {
    if (mockUpstream) await close(mockUpstream);
    await close(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
