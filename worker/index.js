// Serves the frontend from static assets and proxies /api/* to the live
// backend on Nevia. When the backend doesn't answer, /api/* returns 503 and
// the frontend falls back to its bundled demo snapshots.
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    const upstream = new URL(url.pathname + url.search, env.API_ORIGIN);
    try {
      return await fetch(new Request(upstream, request));
    } catch (err) {
      return Response.json(
        { detail: `live backend unreachable: ${err instanceof Error ? err.message : String(err)}` },
        { status: 503 },
      );
    }
  },
};
