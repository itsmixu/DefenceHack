// Serves the frontend from static assets and proxies /api/* to the live
// backend on a Nevia computer, waking it on demand. Open, visible pages send
// heartbeats to the Presence Durable Object, which puts the computer to sleep
// shortly after the last page leaves or goes quiet, so it's only billed while
// someone has the site open. If the backend can't be reached even after a
// wake, /api/* returns 503 and the frontend falls back to its demo snapshots.

import { DurableObject } from 'cloudflare:workers';

const NEVIA_API = 'https://api.nevia.cloud/v1';
// Must exceed the frontend's heartbeat interval (frontend/src/lib/presence.ts).
const SESSION_TIMEOUT_MS = 90_000;
// Lets a reload or quick tab switch come back before the computer sleeps.
const LEAVE_GRACE_MS = 30_000;
// An in-flight /api request counts as a session until it completes (or times out).
const API_SESSION_PREFIX = 'api-';
const WAKE_TIMEOUT_MS = 25_000;
const PROXY_ATTEMPTS_AFTER_WAKE = 6;
// A sleeping computer or a dead backend surfaces as an HTML 5xx from Cloudflare
// or Nevia's edge (502, 503 and 525 seen), never a thrown fetch error. The
// backend's own errors are JSON, so those pass through.
const isOriginDown = (res) =>
  res.status >= 500 && !(res.headers.get('content-type') ?? '').includes('json');

let cachedToken = null;
let cachedTokenExpiresAt = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlJson = (obj) => b64url(new TextEncoder().encode(JSON.stringify(obj)));

// NEVIA_KEY_FILE holds the key file with private_key converted to PKCS#8,
// the only RSA format WebCrypto imports.
async function accessToken(env) {
  if (cachedToken && Date.now() < cachedTokenExpiresAt) return cachedToken;
  const key = JSON.parse(env.NEVIA_KEY_FILE);
  const der = Uint8Array.from(
    atob(key.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')),
    (c) => c.charCodeAt(0),
  );
  const signingKey = await crypto.subtle.importKey(
    'pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign'],
  );
  const now = Math.floor(Date.now() / 1000);
  const input = `${b64urlJson({ alg: 'RS256', typ: 'JWT', kid: key.key_id })}.${b64urlJson({
    iss: key.subject, sub: key.subject, aud: key.audience, iat: now, exp: now + 60, jti: crypto.randomUUID(),
  })}`;
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', signingKey, new TextEncoder().encode(input));
  const res = await fetch(key.token_url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ assertion: `${input}.${b64url(signature)}` }),
  });
  if (!res.ok) throw new Error(`nevia token exchange failed: HTTP ${res.status}`);
  cachedToken = (await res.json()).access_token;
  cachedTokenExpiresAt = Date.now() + 14 * 60 * 1000; // tokens last 15 min
  return cachedToken;
}

async function neviaApi(env, method, path) {
  const res = await fetch(`${NEVIA_API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${await accessToken(env)}`,
      ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
    },
    body: method === 'POST' ? '{}' : undefined,
  });
  if (res.status === 401) cachedToken = null;
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`nevia ${method} ${path}: HTTP ${res.status} ${body?.error?.code ?? ''}`);
  return body;
}

async function computerState(env) {
  const { computer } = await neviaApi(env, 'GET', `/computers/${env.NEVIA_COMPUTER}`);
  return computer;
}

async function wake(env) {
  const deadline = Date.now() + WAKE_TIMEOUT_MS;
  let computer = await computerState(env);
  if (computer.state === 'sleeping') {
    ({ computer } = await neviaApi(env, 'POST', `/computers/${env.NEVIA_COMPUTER}/wake`));
  }
  while (!(computer.state === 'ready' && !computer.pending)) {
    if (Date.now() > deadline) throw new Error(`wake timed out (state ${computer.state})`);
    await sleep(500);
    computer = await computerState(env);
  }
}

function presence(env) {
  return env.PRESENCE.get(env.PRESENCE.idFromName('l1nx'));
}

/**
 * Who has the site open: session id → last heartbeat (ms). One instance for
 * the whole site. Its alarm puts the computer to sleep once nobody is left.
 */
export class Presence extends DurableObject {
  async sessions() {
    return (await this.ctx.storage.get('sessions')) ?? {};
  }

  async save(sessions, { justLeft = false } = {}) {
    await this.ctx.storage.put('sessions', sessions);
    const lastSeen = Object.values(sessions);
    const at = lastSeen.length
      ? Math.min(...lastSeen) + SESSION_TIMEOUT_MS
      : Date.now() + (justLeft ? LEAVE_GRACE_MS : 0);
    await this.ctx.storage.setAlarm(at);
  }

  async touch(session) {
    const sessions = await this.sessions();
    sessions[session] = Date.now();
    await this.save(sessions);
  }

  async leave(session) {
    const sessions = await this.sessions();
    delete sessions[session];
    await this.save(sessions, { justLeft: true });
  }

  async anyonePresent() {
    const cutoff = Date.now() - SESSION_TIMEOUT_MS;
    return Object.values(await this.sessions()).some((t) => t > cutoff);
  }

  async alarm() {
    const cutoff = Date.now() - SESSION_TIMEOUT_MS;
    const sessions = Object.fromEntries(Object.entries(await this.sessions()).filter(([, t]) => t > cutoff));
    if (Object.keys(sessions).length > 0) {
      await this.save(sessions);
      return;
    }
    await this.ctx.storage.put('sessions', {});
    await sleepComputer(this.env);
  }
}

async function sleepComputer(env) {
  const computer = await computerState(env);
  if (computer.state === 'ready' && !computer.pending) {
    await neviaApi(env, 'POST', `/computers/${env.NEVIA_COMPUTER}/sleep`);
  }
}

async function handlePresence(request, env, action) {
  let session = '';
  try {
    session = String(JSON.parse(await request.text()).session ?? '');
  } catch {
    /* sendBeacon bodies arrive as text; anything unparsable is ignored */
  }
  if (!/^[\w-]{8,64}$/.test(session) || session.startsWith(API_SESSION_PREFIX)) {
    return Response.json({ detail: 'bad session id' }, { status: 400 });
  }
  if (action === 'heartbeat') await presence(env).touch(session);
  else await presence(env).leave(session);
  return new Response(null, { status: 204 });
}

async function proxy(request, body, env) {
  const url = new URL(request.url);
  const res = await fetch(new URL(url.pathname + url.search, env.API_ORIGIN), {
    method: request.method,
    headers: request.headers,
    body,
    redirect: 'manual',
  });
  if (isOriginDown(res)) throw new Error(`origin unreachable: HTTP ${res.status}`);
  return res;
}

async function handleApi(request, env, ctx) {
  const requestSession = API_SESSION_PREFIX + crypto.randomUUID();
  await presence(env).touch(requestSession).catch(() => {});
  try {
    return await proxyOrWake(request, env);
  } finally {
    ctx.waitUntil(presence(env).leave(requestSession).catch(() => {}));
  }
}

async function proxyOrWake(request, env) {
  // Read once: a retry after waking needs the body again.
  const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer();

  try {
    return await proxy(request, body, env);
  } catch {
    // Most likely asleep: wake it and retry.
  }
  try {
    await wake(env);
  } catch (err) {
    return Response.json({ detail: `live backend unavailable: ${err.message}` }, { status: 503 });
  }
  let lastError = 'unknown';
  for (let i = 0; i < PROXY_ATTEMPTS_AFTER_WAKE; i++) {
    try {
      return await proxy(request, body, env);
    } catch (err) {
      lastError = err.message;
      await sleep(400);
    }
  }
  return Response.json({ detail: `live backend unreachable after wake: ${lastError}` }, { status: 503 });
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const presenceMatch = request.method === 'POST' && pathname.match(/^\/api\/_presence\/(heartbeat|leave)$/);
    if (presenceMatch) return handlePresence(request, env, presenceMatch[1]);
    return handleApi(request, env, ctx);
  },
  // Backstop for a computer woken outside the site (e.g. `nevia awake`) or a missed alarm.
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      (async () => {
        if (!(await presence(env).anyonePresent())) await sleepComputer(env);
      })(),
    );
  },
};
