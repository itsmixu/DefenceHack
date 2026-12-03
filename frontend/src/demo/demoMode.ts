/**
 * Demo mode — frontend-only, no backend required.
 *
 * Active when the build sets VITE_FORCE_DEMO=1 or the URL carries `?demo`. With
 * VITE_DEMO_FALLBACK=1 (the Cloudflare deploy) it also turns on when
 * `/api/health` doesn't answer, e.g. the live backend is asleep or gone.
 * Every same-origin `/api/...` fetch is then answered from
 * static snapshots in `public/demo/` (captured by
 * `scripts/capture-demo-snapshot.py`) for a few preset areas; requests for a
 * bbox outside every area get an honest `unavailable` response.
 *
 * Plans / operations / file manager persist to localStorage (demoStore.ts).
 * Collab is stubbed: this browser is always Alpha, the leader.
 */
import type { Feature } from 'geojson';
import { useZonesStore } from '../store';
import { handleDemoStore } from './demoStore';

type Bbox4 = [number, number, number, number];

export interface DemoArea {
  id: string;
  label: string;
  bbox: Bbox4;
  center: [number, number];
  zoom: number;
}

export interface DemoManifest {
  captured_at: string;
  tile_layers: string[];
  tile_max_zoom: number;
  areas: DemoArea[];
}

export type DemoReason = 'forced' | 'backend-offline';

let reason: DemoReason | null = null;
let manifest: DemoManifest | null = null;

export function demoAssetPath(path: string): string {
  const base = import.meta.env.BASE_URL;
  const normalizedPath = path.replace(/^\//, '');
  return base.endsWith('/') ? `${base}${normalizedPath}` : `${base}/${normalizedPath}`;
}

// Covers the Worker waking the Nevia backend from sleep (~2 s).
const HEALTH_TIMEOUT_MS = 20_000;

function demoRequested(): boolean {
  if (import.meta.env.VITE_FORCE_DEMO === '1') return true;
  try {
    return new URLSearchParams(window.location.search).has('demo');
  } catch {
    return false;
  }
}

async function backendReachable(originalFetch: typeof fetch): Promise<boolean> {
  try {
    const r = await originalFetch('/api/health', { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Only meaningful after installDemoFetch() has resolved. */
export function isDemoMode(): boolean {
  return reason !== null;
}

export function getDemoReason(): DemoReason | null {
  return reason;
}

export function getDemoManifest(): DemoManifest | null {
  return manifest;
}

/**
 * Decide whether demo mode is on and, if so, replace window.fetch so /api/...
 * URLs are answered locally. Must resolve before any module that calls
 * isDemoMode() at import time (map/basemaps.ts) is loaded.
 */
export async function installDemoFetch(): Promise<void> {
  if (typeof window === 'undefined') return;
  const originalFetch = window.fetch.bind(window);

  if (demoRequested()) reason = 'forced';
  else if (import.meta.env.VITE_DEMO_FALLBACK === '1' && !(await backendReachable(originalFetch))) {
    reason = 'backend-offline';
  }
  if (!reason) return;

  try {
    const r = await originalFetch(demoAssetPath('demo/manifest.json'));
    if (r.ok) manifest = (await r.json()) as DemoManifest;
  } catch {
    /* no manifest → every data request reports unavailable */
  }
  seedZones();

  window.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const u = new URL(url, window.location.origin);
    if (u.origin !== window.location.origin || !u.pathname.startsWith('/api/')) {
      return originalFetch(input as RequestInfo, init);
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    return handleDemo(u.pathname, u.searchParams, method, init, originalFetch);
  }) as typeof window.fetch;
}

function seedZones() {
  if (!manifest) return;
  const { zones, add } = useZonesStore.getState();
  for (const a of manifest.areas) {
    if (zones.some((z) => z.name === a.label)) continue;
    add({ name: a.label, bbox: a.bbox, center: a.center, zoom: a.zoom });
  }
}

const HEADERS_JSON = { 'Content-Type': 'application/json' };

function json(body: unknown, status = 200): Response {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(body), { status, headers: HEADERS_JSON });
}

function unavailable(reason: string): Response {
  return json({ type: 'FeatureCollection', features: [], meta: { status: 'unavailable', reason } });
}

const NO_AREA =
  'Demo build: no snapshot for this area. Pick one of the preset zones (Joensuu, Nauvo, Kilpisjärvi).';

function overlap(a: Bbox4, b: Bbox4): number {
  const w = Math.min(a[2], b[2]) - Math.max(a[0], b[0]);
  const h = Math.min(a[3], b[3]) - Math.max(a[1], b[1]);
  return w > 0 && h > 0 ? w * h : 0;
}

function areasFor(q: URLSearchParams): DemoArea[] {
  const parts = (q.get('bbox') ?? '').split(',').map(Number);
  if (!manifest || parts.length !== 4 || parts.some(Number.isNaN)) return [];
  const bbox = parts as Bbox4;
  return manifest.areas
    .map((a) => ({ a, o: overlap(a.bbox, bbox) }))
    .filter((x) => x.o > 0)
    .sort((x, y) => y.o - x.o)
    .map((x) => x.a);
}

async function readJson(originalFetch: typeof fetch, path: string): Promise<Record<string, unknown> | null> {
  try {
    const r = await originalFetch(demoAssetPath(path));
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return null;
    return (await r.json()) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Features from every preset area the bbox touches, merged into one collection. */
async function layerResponse(originalFetch: typeof fetch, layer: string, q: URLSearchParams): Promise<Response> {
  const areas = areasFor(q);
  if (areas.length === 0) return unavailable(NO_AREA);
  const parts = (await Promise.all(areas.map((a) => readJson(originalFetch, `demo/areas/${a.id}/layers/${layer}.json`))))
    .filter((p): p is Record<string, unknown> => p !== null);
  if (parts.length === 0) return unavailable(`Demo build: layer "${layer}" was not captured`);
  if (parts.length === 1) return json(parts[0]);
  const features = parts.flatMap((p) => (p.features as Feature[] | undefined) ?? []);
  return json({ ...parts[0], features });
}

async function analysisResponse(originalFetch: typeof fetch, name: string, q: URLSearchParams): Promise<Response> {
  const [area] = areasFor(q);
  if (!area) return json({ detail: NO_AREA }, 503);
  const data = await readJson(originalFetch, `demo/areas/${area.id}/analyze/${name}.json`);
  return data ? json(data) : json({ detail: `Demo build: ${name} was not captured` }, 503);
}

async function timelineSnapshot(originalFetch: typeof fetch, q: URLSearchParams): Promise<Response> {
  const sources = (q.get('sources') ?? 'fmi').split(',').filter(Boolean);
  const layers: Record<string, unknown> = {};
  const status: Record<string, string> = {};
  for (const s of sources) {
    const r = await layerResponse(originalFetch, s, q);
    const data = (await r.json()) as { meta?: { status?: string } };
    layers[s] = data;
    status[s] = data.meta?.status ?? 'ok';
  }
  const bbox = (q.get('bbox') ?? '').split(',').map(Number);
  return json({
    t: q.get('t') ?? new Date().toISOString(),
    bbox,
    layers,
    source_status: status,
    meta: { fetch_ms: 0, sources_requested: sources, sources_fetched: sources, sources_skipped: [] },
  });
}

async function handleDemo(
  path: string,
  q: URLSearchParams,
  method: string,
  init: RequestInit | undefined,
  originalFetch: typeof fetch,
): Promise<Response> {
  if (path === '/api/health') return json({ status: 'ok', mode: 'demo' });
  if (path === '/api/sources') return originalFetch(demoAssetPath('demo/sources.json'));
  if (path === '/api/timeline/capabilities') return originalFetch(demoAssetPath('demo/timeline-capabilities.json'));
  if (path === '/api/timeline/snapshot') return timelineSnapshot(originalFetch, q);

  const layerMatch = path.match(/^\/api\/layers\/([\w-]+)$/);
  if (layerMatch) return layerResponse(originalFetch, layerMatch[1], q);
  if (path === '/api/analyze/mcoo') return layerResponse(originalFetch, 'mcoo', q);
  const analyzeMatch = path.match(/^\/api\/analyze\/(terrain-effects|drone-conditions|astronomical)$/);
  if (analyzeMatch) return analysisResponse(originalFetch, analyzeMatch[1], q);

  if (/^\/api\/(plans|operations|fs)(\/|$)/.test(path)) {
    let body: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      try {
        body = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        /* non-JSON body — treat as empty */
      }
    }
    const res = handleDemoStore(path, method, q, body);
    if (res) return json(res.body ?? null, res.status);
  }

  if (path === '/api/collab/files/__global__/join') {
    const snapshot = {
      file_id: '__global__',
      leader_session_id: 'demo-alpha',
      follower_count: 0,
      sessions: [{ session_id: 'demo-alpha', display_name: 'Alpha', role: 'leader', joined_at: 0 }],
    };
    return json({ session_id: 'demo-alpha', snapshot }, 201);
  }
  if (path.startsWith('/api/collab/files/') && path.endsWith('/heartbeat')) {
    return json({ file_id: '__global__', leader_session_id: 'demo-alpha', follower_count: 0, sessions: [] });
  }
  if (path.startsWith('/api/collab/files/') && path.endsWith('/leave')) return json(null, 204);
  if (path.startsWith('/api/collab/files/') && path.endsWith('/broadcast')) return json({ delivered_to: 1 });
  if (path.startsWith('/api/collab/files/') && path.endsWith('/stream')) {
    return new Response('', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  }
  if (path.startsWith('/api/collab/')) return json({});

  return json({ error: 'demo: not snapshotted', path }, 404);
}
