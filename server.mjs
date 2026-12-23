#!/usr/bin/env node
/**
 * Local Flex Ledger — zero-dependency local server.
 *
 * The server binds to localhost by default. Each local account gets its own
 * AES-256-GCM encrypted vault; the key is derived from that account's password
 * with scrypt and is only held in memory for the lifetime of a login session.
 * No telemetry, no sync, no third-party requests except the explicitly
 * user-triggered AI proxy call.
 */

import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.join(__dirname, 'public');

const APP_NAME = '本机灵活账本';
const APP_VERSION = '1.2.0';
const SESSION_COOKIE = 'flexledger_session';
const OAUTH_STATE_COOKIE = 'flexledger_oauth_state';
const GITHUB_TICKET_COOKIE = 'flexledger_github_ticket';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const GITHUB_TICKET_TTL_MS = 10 * 60 * 1000;
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_STATE_BYTES = 5 * 1024 * 1024;
const SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const AAD = Buffer.from('local-flex-ledger:vault:v1', 'utf8');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

class HttpError extends Error {
  constructor(status, message, code = 'REQUEST_ERROR') {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    githubLogin: user.githubLogin ?? null,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt ?? null,
  };
}

function normalizeUsername(value) {
  return String(value ?? '').trim().normalize('NFKC');
}

function usernameKey(value) {
  return normalizeUsername(value).toLowerCase();
}

function assertUsername(value) {
  const name = normalizeUsername(value);
  if (!/^[\p{L}\p{N}_.-]{2,32}$/u.test(name)) {
    throw new HttpError(400, '用户名需为 2–32 个字符，可使用中英文、数字、下划线、点或连字符。', 'BAD_USERNAME');
  }
  return name;
}

function assertPassword(value, label = '密码') {
  const pw = String(value ?? '');
  if (pw.length < 8) throw new HttpError(400, `${label}至少需要 8 个字符。`, 'WEAK_PASSWORD');
  if (pw.length > 256) throw new HttpError(400, `${label}过长。`, 'BAD_PASSWORD');
  return pw;
}

function scryptHash(value, saltBuffer) {
  return crypto.scryptSync(Buffer.from(value, 'utf8'), saltBuffer, 32, SCRYPT_OPTIONS);
}

function deriveVaultKey(password, saltHex) {
  return scryptHash(password, Buffer.from(saltHex, 'hex'));
}

function safeEqualBase64(a, b) {
  try {
    const ba = Buffer.from(a, 'base64');
    const bb = Buffer.from(b, 'base64');
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
  } catch {
    return false;
  }
}

function encryptState(state, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AAD);
  const plaintext = Buffer.from(JSON.stringify(state), 'utf8');
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    version: 1,
    algorithm: 'aes-256-gcm',
    kdf: 'scrypt',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

function decryptVault(vault, key) {
  try {
    const iv = Buffer.from(vault.iv, 'base64');
    const tag = Buffer.from(vault.tag, 'base64');
    const ciphertext = Buffer.from(vault.ciphertext, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(AAD);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw new HttpError(500, '无法解密本机账本。请确认账号密码未变，或从备份恢复。', 'VAULT_DECRYPT_FAILED');
  }
}

function atomicWrite(file, data, mode = 0o600) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { encoding: typeof data === 'string' ? 'utf8' : undefined, mode });
  fs.renameSync(tmp, file);
}

class LedgerStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.usersFile = path.join(dataDir, 'users.json');
    this.vaultDir = path.join(dataDir, 'vaults');
    fs.mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
    this.users = this.#loadUsers();
    this.sessions = new Map();
    this.loginAttempts = new Map();
  }

  #loadUsers() {
    if (!fs.existsSync(this.usersFile)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(this.usersFile, 'utf8'));
      return Array.isArray(raw) ? raw : [];
    } catch {
      throw new Error('本机账号文件损坏，无法读取 users.json。');
    }
  }

  saveUsers() {
    atomicWrite(this.usersFile, JSON.stringify(this.users, null, 2), 0o600);
  }

  vaultPath(id) {
    return path.join(this.vaultDir, `${id}.vault.json`);
  }

  findUserByName(username) {
    const key = usernameKey(username);
    return this.users.find((u) => usernameKey(u.username) === key) ?? null;
  }

  findUserById(id) {
    return this.users.find((u) => u.id === id) ?? null;
  }

  findUserByGithubId(githubId) {
    if (!githubId) return null;
    return this.users.find((u) => u.githubId === String(githubId)) ?? null;
  }

  createUser(username, password, github = null) {
    if (this.findUserByName(username)) throw new HttpError(409, '这个用户名已被本机账号使用。', 'USER_EXISTS');
    const id = `u_${crypto.randomBytes(9).toString('hex')}`;
    const authSalt = crypto.randomBytes(16);
    const vaultSalt = crypto.randomBytes(16);
    const authHash = scryptHash(password, authSalt);
    const key = deriveVaultKey(password, vaultSalt.toString('hex'));
    const now = new Date().toISOString();
    const user = {
      id,
      username: normalizeUsername(username),
      createdAt: now,
      updatedAt: null,
      revision: 0,
      authSalt: authSalt.toString('hex'),
      authHash: authHash.toString('base64'),
      vaultSalt: vaultSalt.toString('hex'),
    };
    if (github?.githubId) {
      user.githubId = String(github.githubId);
      user.githubLogin = String(github.githubLogin ?? '');
    }
    this.users.push(user);
    this.saveUsers();
    this.writeVault(user.id, key, { version: 1 });
    user.updatedAt = now;
    return { user, key };
  }

  verifyPassword(user, password) {
    const salt = Buffer.from(user.authSalt, 'hex');
    const candidate = scryptHash(password, salt).toString('base64');
    return safeEqualBase64(candidate, user.authHash);
  }

  keyForUser(user, password) {
    return deriveVaultKey(password, user.vaultSalt);
  }

  readVault(id, key) {
    const file = this.vaultPath(id);
    if (!fs.existsSync(file)) return { version: 1 };
    let vault;
    try {
      vault = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      throw new HttpError(500, '本机账本文件损坏，无法读取。', 'VAULT_CORRUPT');
    }
    return decryptVault(vault, key);
  }

  writeVault(id, key, state) {
    const file = this.vaultPath(id);
    if (fs.existsSync(file)) {
      try {
        fs.copyFileSync(file, `${file}.bak`);
      } catch {
        /* backup is best-effort only */
      }
    }
    const encrypted = encryptState(state, key);
    atomicWrite(file, JSON.stringify(encrypted, null, 2), 0o600);
  }

  createSession(user, key) {
    const token = crypto.randomBytes(32).toString('base64url');
    this.sessions.set(token, {
      userId: user.id,
      key: Buffer.from(key),
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
    return token;
  }

  getSession(token) {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAt < Date.now()) {
      this.sessions.delete(token);
      return null;
    }
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    return session;
  }

  deleteSessionsForUser(userId, exceptToken = null) {
    for (const [token, session] of this.sessions) {
      if (session.userId === userId && token !== exceptToken) this.sessions.delete(token);
    }
  }

  deleteUser(user) {
    this.users = this.users.filter((u) => u.id !== user.id);
    this.saveUsers();
    for (const suffix of ['', '.bak']) {
      const file = `${this.vaultPath(user.id)}${suffix}`;
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    this.deleteSessionsForUser(user.id);
  }
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(value);
    } catch {
      out[key] = value;
    }
  }
  return out;
}

function sessionCookie(token) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`;
}

function clearSessionCookie() {
  return `${SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`;
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!contentType.includes('application/json')) {
    throw new HttpError(415, '请求必须是 application/json。', 'UNSUPPORTED_MEDIA_TYPE');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      throw new HttpError(413, '请求内容过大。', 'BODY_TOO_LARGE');
    }
    chunks.push(chunk);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, '请求 JSON 格式错误。', 'BAD_JSON');
  }
}

function sendJson(res, status, payload, extraHeaders = {}) {
  if (res.headersSent) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  res.end(body);
}

function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
  );
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser local clients/tests
  try {
    const parsed = new URL(origin);
    return parsed.host === req.headers.host;
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function serverUrls(bindHost, port, protocol = 'http') {
  const loopbackOnly = ['127.0.0.1', 'localhost', '::1'].includes(bindHost);
  const addresses = [];
  if (loopbackOnly) {
    addresses.push('127.0.0.1');
  } else if (bindHost === '0.0.0.0' || bindHost === '::') {
    addresses.push('127.0.0.1');
    const interfaces = os.networkInterfaces();
    const lanCandidates = [];
    for (const entries of Object.values(interfaces)) {
      for (const info of entries ?? []) {
        if (info && info.family === 'IPv4' && !info.internal) lanCandidates.push(info.address);
      }
    }
    const privateLan = (ip) =>
      /^10\./.test(ip) ||
      /^192\.168\./.test(ip) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(ip) ||
      /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
    const preferred = lanCandidates.filter(privateLan);
    const usable = preferred.length ? preferred : lanCandidates.filter((ip) => !/^198\.(18|19)\./.test(ip) && !/^169\.254\./.test(ip));
    for (const ip of usable) addresses.push(ip);
  } else {
    addresses.push(bindHost);
  }
  return [...new Set(addresses)].map((addr) => {
    const host = addr.includes(':') ? `[${addr}]` : addr;
    return `${protocol}://${host}:${port}`;
  });
}

function shortCookie(name, value, maxAgeSeconds = 600) {
  return `${name}=${encodeURIComponent(value)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSeconds}`;
}

function clearShortCookie(name) {
  return `${name}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
}

function redirect(res, location, extraHeaders = {}) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    ...extraHeaders,
  });
  res.end();
}

function externalOrigin(req, protocol = 'http') {
  const proto = String(req.headers['x-forwarded-proto'] ?? protocol).split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim();
  return `${proto}://${host}`;
}

function githubConfigFrom(options = {}) {
  const src = options.github ?? {};
  const env = process.env;
  const clientId = src.clientId ?? env.GITHUB_CLIENT_ID ?? '';
  const clientSecret = src.clientSecret ?? env.GITHUB_CLIENT_SECRET ?? '';
  if (!clientId || !clientSecret) return null;
  return {
    clientId: String(clientId),
    clientSecret: String(clientSecret),
    authorizeUrl: String(src.authorizeUrl ?? env.GITHUB_AUTHORIZE_URL ?? 'https://github.com/login/oauth/authorize'),
    tokenUrl: String(src.tokenUrl ?? env.GITHUB_TOKEN_URL ?? 'https://github.com/login/oauth/access_token'),
    userUrl: String(src.userUrl ?? env.GITHUB_USER_URL ?? 'https://api.github.com/user'),
    scopes: String(src.scopes ?? env.GITHUB_SCOPES ?? 'read:user'),
    callbackUrl: src.callbackUrl ?? env.GITHUB_CALLBACK_URL ?? null,
    publicUrl: src.publicUrl ?? env.PUBLIC_URL ?? null,
  };
}

function githubCallbackUrl(req, github, protocol) {
  if (github.callbackUrl) return github.callbackUrl;
  if (github.publicUrl) return `${String(github.publicUrl).replace(/\/+$/, '')}/api/auth/github/callback`;
  return `${externalOrigin(req, protocol)}/api/auth/github/callback`;
}

async function exchangeGithubCode(github, code, redirectUri) {
  const body = new URLSearchParams({
    client_id: github.clientId,
    client_secret: github.clientSecret,
    code,
    redirect_uri: redirectUri,
  });
  let response;
  try {
    response = await fetch(github.tokenUrl, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': `LocalFlexLedger/${APP_VERSION}` },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error('无法连接 GitHub 授权服务');
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* handled below */
  }
  if (!response.ok || !data || data.error || !data.access_token) {
    throw new Error('GitHub 授权未通过，请重试');
  }
  return String(data.access_token);
}

async function fetchGithubUser(github, accessToken) {
  let response;
  try {
    response = await fetch(github.userUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${accessToken}`,
        'User-Agent': `LocalFlexLedger/${APP_VERSION}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error('无法读取 GitHub 用户信息');
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    /* handled below */
  }
  if (!response.ok || !data || !data.id || !data.login) throw new Error('GitHub 用户信息无效');
  return { id: String(data.id), login: String(data.login), name: data.name ? String(data.name) : '', avatarUrl: data.avatar_url ? String(data.avatar_url) : '' };
}

function sanitizeAiMessages(messages) {
  if (!Array.isArray(messages) || messages.length < 1 || messages.length > 24) {
    throw new HttpError(400, 'AI 请求消息格式不正确。', 'BAD_AI_MESSAGES');
  }
  let total = 0;
  const cleaned = [];
  for (const item of messages) {
    const role = String(item?.role ?? '');
    if (!['system', 'user', 'assistant'].includes(role)) {
      throw new HttpError(400, 'AI 请求包含不支持的消息角色。', 'BAD_AI_ROLE');
    }
    const content = String(item?.content ?? '');
    if (!content.trim()) throw new HttpError(400, 'AI 请求消息不能为空。', 'EMPTY_AI_MESSAGE');
    total += content.length;
    if (total > 30000) throw new HttpError(400, '发送给 AI 的摘要内容过长。', 'AI_CONTEXT_TOO_LONG');
    cleaned.push({ role, content });
  }
  return cleaned;
}

function extractAiText(data) {
  const choice = data?.choices?.[0];
  const content = choice?.message?.content ?? choice?.text;
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  if (typeof data?.message?.content === 'string') return data.message.content.trim();
  return '';
}

function safeUpstreamDetail(raw) {
  const text = String(raw ?? '');
  let detail = '';
  try {
    const parsed = JSON.parse(text);
    detail = parsed?.error?.message ?? parsed?.message ?? parsed?.detail ?? '';
    if (typeof detail !== 'string') detail = JSON.stringify(detail);
  } catch {
    detail = text;
  }
  return detail.replace(/\s+/g, ' ').slice(0, 600);
}

async function callAi(body) {
  const endpointRaw = String(body?.endpoint ?? '').trim();
  let endpoint;
  try {
    endpoint = new URL(endpointRaw);
  } catch {
    throw new HttpError(400, 'API 地址格式不正确。', 'BAD_AI_ENDPOINT');
  }
  if (!['http:', 'https:'].includes(endpoint.protocol)) {
    throw new HttpError(400, 'API 地址只支持 http 或 https。', 'BAD_AI_ENDPOINT');
  }
  if (endpoint.username || endpoint.password) {
    throw new HttpError(400, '请不要在 API 地址中嵌入账号密码。', 'BAD_AI_ENDPOINT');
  }
  const model = String(body?.model ?? '').trim();
  if (!model || model.length > 120) throw new HttpError(400, '请填写模型名称。', 'BAD_AI_MODEL');
  const messages = sanitizeAiMessages(body?.messages);
  const apiKey = String(body?.apiKey ?? '').trim();
  if (apiKey.length > 2048) throw new HttpError(400, 'API Key 过长。', 'BAD_AI_KEY');
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': `LocalFlexLedger/${APP_VERSION}`,
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  let upstream;
  try {
    upstream = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model, messages, temperature: 0.3, stream: false }),
      signal: AbortSignal.timeout(60000),
      redirect: 'error',
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      throw new HttpError(504, 'AI 接口响应超时（60 秒）。', 'AI_TIMEOUT');
    }
    throw new HttpError(502, '无法连接 AI 接口。请检查 API 地址、网络或本机模型服务是否启动。', 'AI_UNREACHABLE');
  }
  const raw = await upstream.text();
  if (!upstream.ok) {
    const detail = safeUpstreamDetail(raw);
    throw new HttpError(502, `AI 接口返回 ${upstream.status}${detail ? `：${detail}` : ''}`, 'AI_UPSTREAM_ERROR');
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new HttpError(502, 'AI 接口返回的不是有效 JSON。', 'AI_BAD_RESPONSE');
  }
  const text = extractAiText(data);
  if (!text) throw new HttpError(502, 'AI 接口没有返回可显示的总结文本。', 'AI_EMPTY_RESPONSE');
  return {
    ok: true,
    text,
    model: data?.model ?? model,
    usage: data?.usage ?? null,
  };
}

function serveStatic(req, res, pathname) {
  if (!['GET', 'HEAD'].includes(req.method)) return false;
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  if (rel === '/') rel = '/index.html';
  if (rel.includes('\0')) return false;
  const target = path.resolve(PUBLIC_DIR, `.${rel}`);
  if (target !== PUBLIC_DIR && !target.startsWith(`${PUBLIC_DIR}${path.sep}`)) return false;
  let stat;
  try {
    stat = fs.statSync(target);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  const ext = path.extname(target).toLowerCase();
  const headers = {
    'Content-Type': MIME[ext] ?? 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'no-cache',
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') {
    res.end();
    return true;
  }
  fs.createReadStream(target).pipe(res);
  return true;
}

export function createLedgerServer(options = {}) {
  const dataDir = path.resolve(options.dataDir ?? process.env.LEDGER_DATA_DIR ?? path.join(__dirname, 'data'));
  const store = new LedgerStore(dataDir);
  const bindHost = options.host ?? process.env.HOST ?? '127.0.0.1';
  const protocol = options.tls?.key && options.tls?.cert ? 'https' : 'http';
  const github = githubConfigFrom(options);
  const oauthStates = new Map();
  const githubPending = new Map();
  const syncClients = new Map(); // userId -> Set<{ res, token, heartbeat }>

  function sendSyncEvent(client, event, payload) {
    try {
      client.res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      /* client is going away; close handler cleans up */
    }
  }

  function addSyncClient(userId, token, req, res) {
    if (!syncClients.has(userId)) syncClients.set(userId, new Set());
    const bucket = syncClients.get(userId);
    const client = {
      res,
      token,
      heartbeat: setInterval(() => {
        try {
          res.write(': ping\n\n');
        } catch {
          /* ignore */
        }
      }, 25_000),
    };
    client.heartbeat.unref?.();
    bucket.add(client);
    req.on('close', () => {
      clearInterval(client.heartbeat);
      bucket.delete(client);
      if (bucket.size === 0) syncClients.delete(userId);
    });
    return client;
  }

  function broadcastSync(userId, payload) {
    const bucket = syncClients.get(userId);
    if (!bucket) return;
    for (const client of [...bucket]) sendSyncEvent(client, 'sync', payload);
  }

  function closeSyncClients(userId, predicate = () => true) {
    const bucket = syncClients.get(userId);
    if (!bucket) return;
    for (const client of [...bucket]) {
      if (!predicate(client)) continue;
      clearInterval(client.heartbeat);
      bucket.delete(client);
      try {
        client.res.end();
      } catch {
        /* ignore */
      }
    }
    if (bucket.size === 0) syncClients.delete(userId);
  }

  function revisionOf(user) {
    return Number.isInteger(user?.revision) ? user.revision : 0;
  }

  function pruneGithubAuth() {
    const now = Date.now();
    for (const [key, value] of oauthStates) if (now - value.createdAt > OAUTH_STATE_TTL_MS) oauthStates.delete(key);
    for (const [key, value] of githubPending) if (now - value.createdAt > GITHUB_TICKET_TTL_MS) githubPending.delete(key);
  }

  function suggestedGithubUsername(login, githubId) {
    let base = String(login ?? '').normalize('NFKC').replace(/[^\p{L}\p{N}_.-]/gu, '_').replace(/^[-.]+|[-.]+$/g, '').slice(0, 24);
    if (base.length < 2) base = `gh_${String(githubId).slice(-6)}`;
    let candidate = base;
    if (store.findUserByName(candidate)) candidate = `${base}_${String(githubId).slice(-4)}`;
    let n = 1;
    while (store.findUserByName(candidate)) candidate = `${base}_${String(githubId).slice(-4)}_${n++}`;
    return candidate;
  }

  function sessionFromRequest(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[SESSION_COOKIE] ?? null;
    const session = store.getSession(token);
    if (!session) return { token: null, session: null, user: null };
    const user = store.findUserById(session.userId);
    if (!user) {
      store.sessions.delete(token);
      return { token: null, session: null, user: null };
    }
    return { token, session, user };
  }

  function requireSession(req) {
    const ctx = sessionFromRequest(req);
    if (!ctx.session || !ctx.user) throw new HttpError(401, '请先登录本机账号。', 'NOT_AUTHENTICATED');
    return ctx;
  }

  async function handleApi(req, res, pathname) {
    // All state-changing requests must be same-origin.
    if (!['GET', 'HEAD'].includes(req.method) && !sameOrigin(req)) {
      throw new HttpError(403, '跨来源请求被拒绝。', 'BAD_ORIGIN');
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      return sendJson(res, 200, { ok: true, name: APP_NAME, version: APP_VERSION });
    }

    if (req.method === 'GET' && pathname === '/api/server-info') {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : Number(process.env.PORT || 8787);
      const loopbackOnly = ['127.0.0.1', 'localhost', '::1'].includes(bindHost);
      const urls = serverUrls(bindHost, port, protocol);
      return sendJson(res, 200, {
        name: APP_NAME,
        version: APP_VERSION,
        protocol,
        host: bindHost,
        port,
        lan: !loopbackOnly,
        urls,
        githubOAuth: Boolean(github),
      });
    }

    if (req.method === 'GET' && pathname === '/api/events') {
      const { token, user } = requireSession(req);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.write('retry: 2500\n\n');
      const client = addSyncClient(user.id, token, req, res);
      sendSyncEvent(client, 'sync', { revision: revisionOf(user), updatedAt: user.updatedAt ?? null, clientId: null });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/auth/github/start') {
      if (!github) throw new HttpError(503, 'GitHub 登录尚未配置。', 'GITHUB_NOT_CONFIGURED');
      pruneGithubAuth();
      const state = crypto.randomBytes(24).toString('base64url');
      const redirectUri = githubCallbackUrl(req, github, protocol);
      oauthStates.set(state, { mode: 'login', createdAt: Date.now(), redirectUri });
      const url = new URL(github.authorizeUrl);
      url.searchParams.set('client_id', github.clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('scope', github.scopes);
      url.searchParams.set('state', state);
      url.searchParams.set('allow_signup', 'true');
      return redirect(res, url.toString(), { 'Set-Cookie': shortCookie(OAUTH_STATE_COOKIE, state) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/github/link/start') {
      const { user } = requireSession(req);
      if (!github) throw new HttpError(503, 'GitHub 登录尚未配置。', 'GITHUB_NOT_CONFIGURED');
      if (user.githubId) throw new HttpError(409, '当前账号已经绑定 GitHub。', 'GITHUB_ALREADY_LINKED');
      pruneGithubAuth();
      const state = crypto.randomBytes(24).toString('base64url');
      const redirectUri = githubCallbackUrl(req, github, protocol);
      oauthStates.set(state, { mode: 'link', userId: user.id, createdAt: Date.now(), redirectUri });
      const url = new URL(github.authorizeUrl);
      url.searchParams.set('client_id', github.clientId);
      url.searchParams.set('redirect_uri', redirectUri);
      url.searchParams.set('scope', github.scopes);
      url.searchParams.set('state', state);
      return sendJson(res, 200, { authorizeUrl: url.toString() }, { 'Set-Cookie': shortCookie(OAUTH_STATE_COOKIE, state) });
    }

    if (req.method === 'GET' && pathname === '/api/auth/github/callback') {
      const callbackUrl = new URL(req.url ?? '', 'http://localhost');
      const clearState = clearShortCookie(OAUTH_STATE_COOKIE);
      const fail = (message) => redirect(res, `/?github_error=${encodeURIComponent(message)}`, { 'Set-Cookie': clearState });
      if (!github) return fail('GitHub 登录尚未配置');
      const state = callbackUrl.searchParams.get('state') ?? '';
      const cookies = parseCookies(req.headers.cookie);
      const record = state ? oauthStates.get(state) : null;
      if (!record || cookies[OAUTH_STATE_COOKIE] !== state || Date.now() - record.createdAt > OAUTH_STATE_TTL_MS) {
        return fail('GitHub 登录状态无效或已过期，请重试');
      }
      oauthStates.delete(state);
      if (callbackUrl.searchParams.get('error')) return fail('已取消 GitHub 授权');
      const code = callbackUrl.searchParams.get('code') ?? '';
      if (!code) return fail('GitHub 未返回授权码');
      try {
        const accessToken = await exchangeGithubCode(github, code, record.redirectUri);
        const ghUser = await fetchGithubUser(github, accessToken);
        if (record.mode === 'link') {
          const user = store.findUserById(record.userId);
          if (!user) throw new Error('要绑定的账号不存在或已删除');
          const existing = store.findUserByGithubId(ghUser.id);
          if (existing && existing.id !== user.id) throw new Error('这个 GitHub 账号已绑定其他账号');
          user.githubId = ghUser.id;
          user.githubLogin = ghUser.login;
          user.updatedAt = new Date().toISOString();
          store.saveUsers();
          return redirect(res, '/?github_linked=1', { 'Set-Cookie': clearState });
        }
        const existing = store.findUserByGithubId(ghUser.id);
        const ticket = crypto.randomBytes(24).toString('base64url');
        githubPending.set(ticket, {
          userId: existing?.id ?? null,
          githubId: ghUser.id,
          githubLogin: ghUser.login,
          suggestedUsername: existing ? null : suggestedGithubUsername(ghUser.login, ghUser.id),
          createdAt: Date.now(),
        });
        return redirect(res, '/?github_auth=1', {
          'Set-Cookie': [clearState, shortCookie(GITHUB_TICKET_COOKIE, ticket, 600)],
        });
      } catch (error) {
        return fail(error?.message || 'GitHub 登录失败');
      }
    }

    if (req.method === 'GET' && pathname === '/api/auth/github/pending') {
      const cookies = parseCookies(req.headers.cookie);
      const ticket = cookies[GITHUB_TICKET_COOKIE] ?? '';
      const record = ticket ? githubPending.get(ticket) : null;
      if (!record || Date.now() - record.createdAt > GITHUB_TICKET_TTL_MS) {
        if (ticket) githubPending.delete(ticket);
        return sendJson(res, 200, { pending: false });
      }
      if (record.userId && !store.findUserById(record.userId)) {
        githubPending.delete(ticket);
        return sendJson(res, 200, { pending: false });
      }
      return sendJson(res, 200, {
        pending: true,
        isNew: !record.userId,
        githubLogin: record.githubLogin,
        suggestedUsername: record.suggestedUsername ?? null,
      });
    }

    if (req.method === 'POST' && pathname === '/api/auth/github/cancel') {
      const cookies = parseCookies(req.headers.cookie);
      const ticket = cookies[GITHUB_TICKET_COOKIE];
      if (ticket) githubPending.delete(ticket);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearShortCookie(GITHUB_TICKET_COOKIE) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/github/complete') {
      const body = await readJsonBody(req, 32 * 1024);
      const cookies = parseCookies(req.headers.cookie);
      const ticket = cookies[GITHUB_TICKET_COOKIE] ?? '';
      const record = ticket ? githubPending.get(ticket) : null;
      if (!record || Date.now() - record.createdAt > GITHUB_TICKET_TTL_MS) {
        if (ticket) githubPending.delete(ticket);
        throw new HttpError(401, 'GitHub 登录状态已过期，请重新登录。', 'GITHUB_TICKET_INVALID');
      }
      let user;
      let key;
      const password = String(body.password ?? '');
      if (record.userId) {
        user = store.findUserById(record.userId);
        if (!user) {
          githubPending.delete(ticket);
          throw new HttpError(404, '对应的本机账号不存在。', 'GITHUB_USER_MISSING');
        }
        if (!store.verifyPassword(user, password)) {
          await sleep(120);
          throw new HttpError(401, '账本密码不正确。', 'BAD_CREDENTIALS');
        }
        key = store.keyForUser(user, password);
        store.readVault(user.id, key);
      } else {
        const newPassword = assertPassword(password, '账本密码');
        const existing = store.findUserByGithubId(record.githubId);
        if (existing) {
          if (!store.verifyPassword(existing, newPassword)) {
            await sleep(120);
            throw new HttpError(401, '账本密码不正确。', 'BAD_CREDENTIALS');
          }
          user = existing;
          key = store.keyForUser(existing, newPassword);
          store.readVault(existing.id, key);
        } else {
          let username = record.suggestedUsername || suggestedGithubUsername(record.githubLogin, record.githubId);
          if (store.findUserByName(username)) username = suggestedGithubUsername(record.githubLogin, record.githubId);
          const created = store.createUser(username, newPassword, { githubId: record.githubId, githubLogin: record.githubLogin });
          user = created.user;
          key = created.key;
        }
      }
      const token = store.createSession(user, key);
      githubPending.delete(ticket);
      return sendJson(
        res,
        200,
        { ok: true, user: publicUser(user) },
        { 'Set-Cookie': [sessionCookie(token), clearShortCookie(GITHUB_TICKET_COOKIE)] },
      );
    }

    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const { user, session } = sessionFromRequest(req);
      if (!user || !session) return sendJson(res, 401, { error: '未登录', code: 'NOT_AUTHENTICATED' });
      return sendJson(res, 200, { user: publicUser(user) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/register') {
      const body = await readJsonBody(req, 32 * 1024);
      const username = assertUsername(body.username);
      const password = assertPassword(body.password);
      const { user, key } = store.createUser(username, password);
      const token = store.createSession(user, key);
      return sendJson(res, 200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(token) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req, 32 * 1024);
      const name = normalizeUsername(body.username);
      const key = usernameKey(name);
      const attempts = store.loginAttempts.get(key);
      if (attempts && attempts.blockedUntil > Date.now()) {
        const waitSec = Math.ceil((attempts.blockedUntil - Date.now()) / 1000);
        throw new HttpError(429, `尝试次数过多，请 ${waitSec} 秒后再试。`, 'TOO_MANY_ATTEMPTS');
      }
      const user = store.findUserByName(name);
      const password = String(body.password ?? '');
      const ok = user ? store.verifyPassword(user, password) : false;
      if (!ok) {
        const record = attempts ?? { count: 0, blockedUntil: 0 };
        record.count += 1;
        if (record.count >= 8) {
          record.count = 0;
          record.blockedUntil = Date.now() + 60_000;
        }
        store.loginAttempts.set(key, record);
        await sleep(120);
        throw new HttpError(401, '用户名或密码错误。', 'BAD_CREDENTIALS');
      }
      store.loginAttempts.delete(key);
      const vaultKey = store.keyForUser(user, password);
      // Verify password-derived key really decrypts this vault before session creation.
      store.readVault(user.id, vaultKey);
      const token = store.createSession(user, vaultKey);
      return sendJson(res, 200, { user: publicUser(user) }, { 'Set-Cookie': sessionCookie(token) });
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const cookies = parseCookies(req.headers.cookie);
      if (cookies[SESSION_COOKIE]) {
        const token = cookies[SESSION_COOKIE];
        const session = store.sessions.get(token);
        if (session) closeSyncClients(session.userId, (client) => client.token === token);
        store.sessions.delete(token);
      }
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
    }

    if (req.method === 'POST' && pathname === '/api/auth/change-password') {
      const { token, session, user } = requireSession(req);
      const body = await readJsonBody(req, 32 * 1024);
      const oldPassword = String(body.oldPassword ?? '');
      const newPassword = assertPassword(body.newPassword, '新密码');
      if (!store.verifyPassword(user, oldPassword)) {
        throw new HttpError(400, '原密码不正确。', 'BAD_OLD_PASSWORD');
      }
      const state = store.readVault(user.id, session.key);
      const authSalt = crypto.randomBytes(16);
      const vaultSalt = crypto.randomBytes(16);
      const newKey = deriveVaultKey(newPassword, vaultSalt.toString('hex'));
      user.authSalt = authSalt.toString('hex');
      user.authHash = scryptHash(newPassword, authSalt).toString('base64');
      user.vaultSalt = vaultSalt.toString('hex');
      user.updatedAt = new Date().toISOString();
      store.saveUsers();
      store.writeVault(user.id, newKey, state);
      store.deleteSessionsForUser(user.id, token);
      closeSyncClients(user.id, (client) => client.token !== token);
      session.key = newKey;
      session.expiresAt = Date.now() + SESSION_TTL_MS;
      return sendJson(res, 200, { ok: true, user: publicUser(user) });
    }

    if (req.method === 'DELETE' && pathname === '/api/auth/account') {
      const { user } = requireSession(req);
      const body = await readJsonBody(req, 32 * 1024);
      if (!store.verifyPassword(user, String(body.password ?? ''))) {
        throw new HttpError(400, '密码不正确，未删除账号。', 'BAD_PASSWORD');
      }
      closeSyncClients(user.id);
      store.deleteUser(user);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': clearSessionCookie() });
    }

    if (req.method === 'GET' && pathname === '/api/state') {
      const { session, user } = requireSession(req);
      const state = store.readVault(user.id, session.key);
      return sendJson(res, 200, { state, revision: revisionOf(user), updatedAt: user.updatedAt ?? null });
    }

    if (req.method === 'GET' && pathname === '/api/state/meta') {
      const { user } = requireSession(req);
      return sendJson(res, 200, { revision: revisionOf(user), updatedAt: user.updatedAt ?? null });
    }

    if (req.method === 'PUT' && pathname === '/api/state') {
      const { session, user } = requireSession(req);
      const body = await readJsonBody(req, MAX_STATE_BYTES + 32 * 1024);
      const state = body?.state;
      if (!state || typeof state !== 'object' || Array.isArray(state)) {
        throw new HttpError(400, 'state 必须是对象。', 'BAD_STATE');
      }
      const serialized = JSON.stringify(state);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_STATE_BYTES) {
        throw new HttpError(413, '账本数据过大（上限约 5 MB）。', 'STATE_TOO_LARGE');
      }
      const currentRevision = revisionOf(user);
      if (body.baseRevision !== undefined && Number(body.baseRevision) !== currentRevision) {
        return sendJson(res, 409, {
          error: '其他设备已更新账本，请先同步。',
          code: 'SYNC_CONFLICT',
          revision: currentRevision,
          updatedAt: user.updatedAt ?? null,
        });
      }
      store.writeVault(user.id, session.key, JSON.parse(serialized));
      user.updatedAt = new Date().toISOString();
      user.revision = currentRevision + 1;
      store.saveUsers();
      const clientId = typeof body.clientId === 'string' ? body.clientId.slice(0, 80) : null;
      broadcastSync(user.id, { revision: user.revision, updatedAt: user.updatedAt, clientId });
      return sendJson(res, 200, { ok: true, revision: user.revision, updatedAt: user.updatedAt });
    }

    if (req.method === 'POST' && pathname === '/api/ai/summarize') {
      requireSession(req);
      const body = await readJsonBody(req, 256 * 1024);
      const result = await callAi(body);
      return sendJson(res, 200, result);
    }

    throw new HttpError(404, '接口不存在。', 'NOT_FOUND');
  }

  const requestHandler = async (req, res) => {
    applySecurityHeaders(res);
    let pathname = '/';
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      pathname = url.pathname;
      if (pathname.startsWith('/api/')) {
        await handleApi(req, res, pathname);
        return;
      }
      if (serveStatic(req, res, pathname)) return;
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end('Not found');
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (error instanceof HttpError) {
        sendJson(res, error.status, { error: error.message, code: error.code });
      } else {
        // Never log request bodies, prompts or API keys.
        console.error(`[${new Date().toISOString()}] ${req.method} ${pathname} failed:`, error?.message ?? error);
        sendJson(res, 500, { error: '服务器内部错误。', code: 'INTERNAL_ERROR' });
      }
    }
  };
  const server = options.tls?.key && options.tls?.cert
    ? https.createServer({ key: options.tls.key, cert: options.tls.cert }, requestHandler)
    : http.createServer(requestHandler);
  server.requestTimeout = 90_000;
  server.headersTimeout = 15_000;
  server.store = store;
  server.ledgerDataDir = dataDir;
  return server;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const lanFlag = process.argv.includes('--lan');
  const host = process.env.HOST || (lanFlag ? '0.0.0.0' : '127.0.0.1');
  const port = Number(process.env.PORT || 8787);
  const dataDir = process.env.LEDGER_DATA_DIR || path.join(__dirname, 'data');
  let tls;
  if (process.env.TLS_KEY && process.env.TLS_CERT) {
    tls = {
      key: fs.readFileSync(path.resolve(process.env.TLS_KEY)),
      cert: fs.readFileSync(path.resolve(process.env.TLS_CERT)),
    };
  }
  const server = createLedgerServer({ dataDir, host, tls });
  server.listen(port, host, () => {
    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    const protocol = tls ? 'https' : 'http';
    const urls = serverUrls(host, actualPort, protocol);
    console.log(`\n  ${APP_NAME} v${APP_VERSION}`);
    for (const [i, url] of urls.entries()) console.log(`  ${i === 0 ? '打开：' : '同步：'}${url}`);
    console.log(`  GitHub 登录：${githubConfigFrom({}) ? '已启用' : '未配置（设置 GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET 后启用）'}`);
    console.log(`  本机数据目录：${dataDir}`);
    if (['127.0.0.1', 'localhost', '::1'].includes(host)) {
      console.log('  仅本机可访问；多端同步请加 --lan 或配置 HTTPS 反向代理。');
    } else if (!tls) {
      console.log('  已开放给其他设备访问；HTTP 仅建议用于可信局域网，远程请用 HTTPS / Tailscale。');
    }
    console.log('  按 Ctrl+C 停止。\n');
  });
  const shutdown = () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 800);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
