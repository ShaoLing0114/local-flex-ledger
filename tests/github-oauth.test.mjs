import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createLedgerServer } from '../server.mjs';

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }
  update(response) {
    for (const raw of response.headers.getSetCookie()) {
      const pair = raw.split(';')[0];
      const idx = pair.indexOf('=');
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      if (/Max-Age=0/i.test(raw)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return this;
  }
  get(name) {
    return this.cookies.get(name);
  }
  header() {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

async function request(base, pathname, { method = 'GET', body, jar, redirect = 'follow' } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (jar && jar.header()) headers.Cookie = jar.header();
  const response = await fetch(base + pathname, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect,
  });
  if (jar) jar.update(response);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* html/text/redirect */
  }
  return { response, status: response.status, json, text };
}

test('GitHub OAuth: first login creates encrypted local account; returning user unlocks; link flow binds existing account', async () => {
  const mockUsers = {
    'code_new': { id: 12345678, login: 'octo-tester', name: 'Octo Tester' },
    'code_alt': { id: 87654321, login: 'second-octo', name: 'Second' },
  };
  let lastTokenRequest = null;
  let lastUserAuth = null;
  const mock = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/login/oauth/authorize') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('mock authorize page');
      return;
    }
    if (url.pathname === '/login/oauth/access_token') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      lastTokenRequest = {
        clientId: form.get('client_id'),
        clientSecret: form.get('client_secret'),
        code: form.get('code'),
        redirectUri: form.get('redirect_uri'),
      };
      const user = mockUsers[form.get('code')];
      if (!user || form.get('client_secret') !== 'mock-secret') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'bad_verification_code' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ access_token: `mock-token-${user.id}`, token_type: 'bearer', scope: 'read:user' }));
      return;
    }
    if (url.pathname === '/user') {
      lastUserAuth = req.headers.authorization ?? '';
      const id = lastUserAuth.replace('Bearer mock-token-', '');
      const user = Object.values(mockUsers).find((u) => String(u.id) === id);
      if (!user) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Bad credentials' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id: user.id, login: user.login, name: user.name, avatar_url: '' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const mockPort = await listen(mock);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flex-ledger-gh-'));
  const server = createLedgerServer({
    dataDir,
    github: {
      clientId: 'mock-client-id',
      clientSecret: 'mock-secret',
      authorizeUrl: `http://127.0.0.1:${mockPort}/login/oauth/authorize`,
      tokenUrl: `http://127.0.0.1:${mockPort}/login/oauth/access_token`,
      userUrl: `http://127.0.0.1:${mockPort}/user`,
      scopes: 'read:user',
    },
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  try {
    const info = await request(base, '/api/server-info');
    assert.equal(info.json.githubOAuth, true);

    // --- new GitHub user: start -> callback -> pending -> set vault password ---
    const jar = new CookieJar();
    const start = await request(base, '/api/auth/github/start', { jar, redirect: 'manual' });
    assert.equal(start.status, 302);
    const authorize = new URL(start.response.headers.get('location'));
    assert.equal(`${authorize.origin}${authorize.pathname}`, `http://127.0.0.1:${mockPort}/login/oauth/authorize`);
    assert.equal(authorize.searchParams.get('client_id'), 'mock-client-id');
    assert.equal(authorize.searchParams.get('redirect_uri'), `${base}/api/auth/github/callback`);
    assert.equal(authorize.searchParams.get('scope'), 'read:user');
    const state1 = authorize.searchParams.get('state');
    assert.ok(state1 && jar.get('flexledger_oauth_state'));
    assert.match(start.response.headers.get('set-cookie'), /HttpOnly/i);
    assert.match(start.response.headers.get('set-cookie'), /SameSite=Lax/i);
    assert.equal(start.text.includes('mock-secret'), false);

    // wrong state is rejected and does not create a pending login
    const badJar = new CookieJar();
    const badCallback = await request(base, '/api/auth/github/callback?code=code_new&state=bad-state', { jar: badJar, redirect: 'manual' });
    assert.equal(badCallback.status, 302);
    assert.match(badCallback.response.headers.get('location'), /github_error=/);
    assert.equal((await request(base, '/api/auth/github/pending', { jar: badJar })).json.pending, false);

    const callback = await request(base, `/api/auth/github/callback?code=code_new&state=${encodeURIComponent(state1)}`, { jar, redirect: 'manual' });
    assert.equal(callback.status, 302, callback.text);
    assert.equal(callback.response.headers.get('location'), '/?github_auth=1');
    assert.equal(jar.get('flexledger_oauth_state'), undefined);
    assert.ok(jar.get('flexledger_github_ticket'));
    assert.equal(lastTokenRequest.clientSecret, 'mock-secret');
    assert.equal(lastTokenRequest.redirectUri, `${base}/api/auth/github/callback`);
    assert.equal(lastUserAuth, 'Bearer mock-token-12345678');

    const pending = await request(base, '/api/auth/github/pending', { jar });
    assert.equal(pending.status, 200);
    assert.equal(pending.json.pending, true);
    assert.equal(pending.json.isNew, true);
    assert.equal(pending.json.githubLogin, 'octo-tester');
    assert.equal(JSON.stringify(pending.json).includes('mock-secret'), false);
    assert.equal(JSON.stringify(pending.json).includes('12345678'), false);

    assert.equal((await request(base, '/api/auth/github/complete', { method: 'POST', jar, body: { password: 'short' } })).status, 400);
    const complete = await request(base, '/api/auth/github/complete', { method: 'POST', jar, body: { password: 'Octo-Vault-2026' } });
    assert.equal(complete.status, 200, complete.text);
    assert.equal(complete.json.user.githubLogin, 'octo-tester');
    assert.ok(complete.json.user.id);
    assert.ok(jar.get('flexledger_session'));
    assert.equal(jar.get('flexledger_github_ticket'), undefined);
    const firstUserId = complete.json.user.id;
    const me = await request(base, '/api/auth/me', { jar });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.id, firstUserId);
    assert.equal(me.json.user.githubLogin, 'octo-tester');
    const saved = await request(base, '/api/state', {
      method: 'PUT', jar, body: { state: { version: 1, marker: 'github-user-data' }, baseRevision: 0 },
    });
    assert.equal(saved.status, 200);
    assert.equal(saved.json.revision, 1);
    const usersRaw = fs.readFileSync(path.join(dataDir, 'users.json'), 'utf8');
    assert.equal(usersRaw.includes('Octo-Vault-2026'), false);
    assert.equal(usersRaw.includes('mock-token'), false);
    assert.equal((await request(base, '/api/auth/logout', { method: 'POST', jar })).status, 200);

    // --- returning GitHub user: same local account, must unlock with vault password ---
    const jar2 = new CookieJar();
    const start2 = await request(base, '/api/auth/github/start', { jar: jar2, redirect: 'manual' });
    const state2 = new URL(start2.response.headers.get('location')).searchParams.get('state');
    const cb2 = await request(base, `/api/auth/github/callback?code=code_new&state=${encodeURIComponent(state2)}`, { jar: jar2, redirect: 'manual' });
    assert.equal(cb2.response.headers.get('location'), '/?github_auth=1');
    const pending2 = await request(base, '/api/auth/github/pending', { jar: jar2 });
    assert.equal(pending2.json.pending, true);
    assert.equal(pending2.json.isNew, false);
    const wrong = await request(base, '/api/auth/github/complete', { method: 'POST', jar: jar2, body: { password: 'wrong-password' } });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.json.code, 'BAD_CREDENTIALS');
    const complete2 = await request(base, '/api/auth/github/complete', { method: 'POST', jar: jar2, body: { password: 'Octo-Vault-2026' } });
    assert.equal(complete2.status, 200, complete2.text);
    assert.equal(complete2.json.user.id, firstUserId);
    const loaded = await request(base, '/api/state', { jar: jar2 });
    assert.equal(loaded.json.state.marker, 'github-user-data');
    assert.equal(loaded.json.revision, 1);

    // --- local account can bind GitHub; another account cannot bind the same GitHub identity ---
    const localJar = new CookieJar();
    const localReg = await request(base, '/api/auth/register', { method: 'POST', jar: localJar, body: { username: 'local_owner', password: 'LocalPass-123' } });
    assert.equal(localReg.status, 200);
    const unlinked = await request(base, '/api/auth/me', { jar: localJar });
    assert.equal(unlinked.json.user.githubLogin, null);
    const linkStart = await request(base, '/api/auth/github/link/start', { method: 'POST', jar: localJar, body: {} });
    assert.equal(linkStart.status, 200, linkStart.text);
    const linkAuthorize = new URL(linkStart.json.authorizeUrl);
    const linkState = linkAuthorize.searchParams.get('state');
    const linkCb = await request(base, `/api/auth/github/callback?code=code_alt&state=${encodeURIComponent(linkState)}`, { jar: localJar, redirect: 'manual' });
    assert.equal(linkCb.status, 302);
    assert.equal(linkCb.response.headers.get('location'), '/?github_linked=1');
    const linkedMe = await request(base, '/api/auth/me', { jar: localJar });
    assert.equal(linkedMe.json.user.githubLogin, 'second-octo');

    // GitHub identity already linked to another account: conflict shown as redirect error
    const otherJar = new CookieJar();
    assert.equal((await request(base, '/api/auth/register', { method: 'POST', jar: otherJar, body: { username: 'another_local', password: 'AnotherPass-55' } })).status, 200);
    const badLinkStart = await request(base, '/api/auth/github/link/start', { method: 'POST', jar: otherJar, body: {} });
    const badLinkState = new URL(badLinkStart.json.authorizeUrl).searchParams.get('state');
    const badLinkCb = await request(base, `/api/auth/github/callback?code=code_alt&state=${encodeURIComponent(badLinkState)}`, { jar: otherJar, redirect: 'manual' });
    assert.equal(badLinkCb.status, 302);
    assert.match(badLinkCb.response.headers.get('location'), /github_error=/);
    assert.equal((await request(base, '/api/auth/me', { jar: otherJar })).json.user.githubLogin, null);
  } finally {
    await close(server);
    await close(mock);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('GitHub OAuth endpoints are disabled cleanly when env/options are not configured', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flex-ledger-gh-off-'));
  const server = createLedgerServer({ dataDir });
  const port = await listen(server);
  try {
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await request(base, '/api/server-info')).json.githubOAuth, false);
    assert.equal((await request(base, '/api/auth/github/start', { redirect: 'manual' })).status, 503);
    assert.equal((await request(base, '/api/auth/github/complete', { method: 'POST', body: { password: 'x' } })).status, 401);
  } finally {
    await close(server);
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
