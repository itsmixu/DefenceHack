// Serves the frontend from static assets and proxies /api/* to the live
// backend on a Nevia computer, waking it on demand. A cron trigger puts the
// computer to sleep once /api has been idle for IDLE_MS, so it's only billed
// while someone uses the site. If the backend can't be reached even after a
// wake, /api/* returns 503 and the frontend falls back to its demo snapshots.

const NEVIA_API = 'https://api.nevia.cloud/v1';
const IDLE_MS = 10 * 60 * 1000;
// KV's free tier allows 1,000 writes a day; one write per isolate per window.
const ACTIVITY_WRITE_EVERY_MS = 4 * 60 * 1000;
const WAKE_TIMEOUT_MS = 25_000;
const PROXY_ATTEMPTS_AFTER_WAKE = 6;
// In production a sleeping computer surfaces as Cloudflare's origin-unreachable
// responses (525 seen in practice) rather than a thrown fetch error.
const ORIGIN_DOWN_STATUSES = new Set([520, 521, 522, 523, 524, 525, 526, 527, 530]);

let cachedToken = null;
let cachedTokenExpiresAt = 0;
let lastActivityWrite = 0;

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
  let { computer } = await neviaApi(env, 'POST', `/computers/${env.NEVIA_COMPUTER}/wake`);
  while (!(computer.state === 'ready' && !computer.pending)) {
    if (Date.now() > deadline) throw new Error(`wake timed out (state ${computer.state})`);
    await sleep(500);
    computer = await computerState(env);
  }
}

async function recordActivity(env) {
  if (Date.now() - lastActivityWrite < ACTIVITY_WRITE_EVERY_MS) return;
  lastActivityWrite = Date.now();
  await env.ACTIVITY.put('last_activity', String(Date.now()));
}

async function proxy(request, body, env) {
  const url = new URL(request.url);
  const res = await fetch(new URL(url.pathname + url.search, env.API_ORIGIN), {
    method: request.method,
    headers: request.headers,
    body,
    redirect: 'manual',
  });
  if (ORIGIN_DOWN_STATUSES.has(res.status)) throw new Error(`origin unreachable: HTTP ${res.status}`);
  return res;
}

async function handleApi(request, env, ctx) {
  ctx.waitUntil(recordActivity(env).catch(() => {}));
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

async function sleepIfIdle(env) {
  const last = Number((await env.ACTIVITY.get('last_activity')) ?? 0);
  if (Date.now() - last < IDLE_MS) return;
  const computer = await computerState(env);
  if (computer.state === 'ready' && !computer.pending) {
    await neviaApi(env, 'POST', `/computers/${env.NEVIA_COMPUTER}/sleep`);
  }
}

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    return handleApi(request, env, ctx);
  },
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(sleepIfIdle(env));
  },
};
