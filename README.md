# L1NX — Junction × Aalto Defence Hackathon

## **61N Challenge**: automate intelligence preparation of the battlespace (IPB) using open-source data.

**L1NX** turns any area of interest into a full operational picture — in seconds. Drop a location, get live terrain analysis, weather intelligence, infrastructure mapping, satellite windows, population data, and automated threat indexing, all fused onto a single interactive map. Built for speed, designed for the field.

**Live at [l1nx.mikohur.me](https://l1nx.mikohur.me)**

<img width="1000" alt="L1NX screenshot" src="https://github.com/user-attachments/assets/e4359f46-1e82-43e0-809e-190acf8967cb" />

## Local development

Two terminals from the repo root:

```bash
# terminal 1 — backend (FastAPI on :8000)
cd backend
python -m venv .venv && source .venv/bin/activate
pip install -r requirements.txt
cp .env.example .env       # fill in API keys
uvicorn app.main:app --reload --port 8000
```

```bash
# terminal 2 — frontend (Vite on :5173, proxies /api → :8000)
cd frontend
npm install
npm run dev
```

See [`RUNNING.md`](./RUNNING.md) for the API-key list and common issues.

## Deployment

[l1nx.mikohur.me](https://l1nx.mikohur.me) is a Cloudflare Worker (free plan)
that serves the built frontend and proxies `/api/*` to the live backend on a
[Nevia](https://nevia.cloud) computer (`API_ORIGIN` in `wrangler.jsonc`), waking it
on demand.

If the backend doesn't answer `/api/health` (asleep, out of credits, deleted),
the frontend switches to **demo mode**: `/api/...` is answered from snapshots
bundled with the site for three preset zones (Joensuu, Nauvo, Kilpisjärvi),
and plans, operations and files go to the browser's localStorage. A banner
says so.

**Frontend (Cloudflare)**
- Push to `main` → Cloudflare Workers Builds (Git integration on the `l1nx`
  Worker) runs `cd frontend && npm ci && npm run build:demo`, then
  `npx wrangler deploy`. No GitHub secrets needed.
- `build:demo` sets `VITE_DEMO_FALLBACK=1`. `VITE_FORCE_DEMO=1` or `/?demo`
  forces demo mode regardless of the backend.

**Backend (Nevia computer `l1nx`)**

The repo is cloned to `~/l1nx`; the backend's venv is `backend/.venv` and the
frontend build is copied to `backend/frontend_dist`. The API keys are Nevia
workspace secrets (`MML_API_KEY`, `OPENCELLID_API_KEY`, `N2YO_API_KEY`).
(Re)start it with:

```bash
nevia exec l1nx -- sh -c 'cd l1nx && git pull -q && pkill -f "uvicorn app.main:app"; true'
nevia exec l1nx -e secrets.MML_API_KEY -e secrets.OPENCELLID_API_KEY -e secrets.N2YO_API_KEY -- \
  sh -c 'cd l1nx/backend && DATA_ROOT=$HOME/l1nx-data ENABLE_COLLAB=false nohup sh -c "while true; do .venv/bin/uvicorn app.main:app --host 0.0.0.0 --port 8080; echo \"uvicorn exited \$? at \$(date -u)\"; sleep 2; done" >> ~/uvicorn.log 2>&1 < /dev/null &'
```

The loop restarts uvicorn if it dies (the 2 GB computer has OOM-killed it on
continent-sized bboxes). To stop it: `pkill -f "while true"; pkill -f uvicorn`.

**Wake on demand.** Nevia bills a computer for every second it's awake, so it
sleeps whenever nobody uses the site:

- An `/api` request that finds the computer asleep makes the Worker wake it
  through the Nevia API (~2–4 s, the server resumes where it was) and retry.
- Each open, visible tab sends a heartbeat to `/api/_presence/heartbeat` every
  30 s (`frontend/src/lib/presence.ts`) and a beacon to `/api/_presence/leave`
  when it closes or is hidden. The `Presence` Durable Object puts the computer
  to sleep 30 s after the last tab leaves, or 90 s after the last heartbeat if
  the beacon never arrived. In-flight `/api` requests also keep it awake.
- A cron every 5 minutes is a backstop: it sleeps the computer whenever no
  session is present (e.g. after a manual `nevia awake`).
- The Worker signs in with a Nevia private key (`l1nx-worker`) that can only
  reach the `l1nx` project. It is the `NEVIA_KEY_FILE` Worker secret, with
  `private_key` converted to PKCS#8. The key expires after 90 days; then run
  `nevia access keys rotate l1nx-worker`, convert the new key file and
  `wrangler secret put NEVIA_KEY_FILE` again. Until then, the site falls back
  to the demo snapshots.

**Snapshots**: refresh them against any running backend with
`BACKEND=<url> ./scripts/capture-demo-snapshot.py`.

The full stack also runs locally (see above) or from the `Dockerfile`.

## Data sources

National Land Survey of Finland (MML), Finnish Meteorological Institute
(FMI), Statistics Finland, Digiroad / Väylä, OpenCelliD, N2YO, and
OpenStreetMap. Full integration details in `AGENTS.md` §6.

---

## Hackathon submission — L1NX

### The problem

Military planning is slow by design — analysts currently spend two to four weeks manually cross-referencing maps, weather services, road databases, and demographic sources before a plan is ready. On a modern battlefield that moves in minutes, that lag is operationally fatal. A 150-soldier force inserted near Joensuu can march, demolish bridges, and occupy key terrain before a traditionally-produced IPB product is even finished.

### What we built

**L1NX** is a real-time, browser-based operations planning platform that collapses the IPB timeline from weeks to seconds. It fuses all operationally relevant open-source data into a single interactive map and adds collaborative editing so commanders and team leaders can work on the same picture simultaneously.

**Data layers — live on the map:**
- Critical infrastructure (hospitals, fuel, fire stations) via OpenStreetMap
- Roads, bridges & load limits via Digiroad / Väylä
- Terrain types, elevation contours & flood-risk zones via MML & SYKE
- Population density & demographics via Statistics Finland (Paavo)
- Live weather observations and 48-hour forecasts via FMI HARMONIE NWP
- Cell tower coverage & signal corridors via OpenCelliD
- Live satellite positions & overpass windows via N2YO / Celestrak

**Automated analysis — computed server-side:**
- **Danger zone index** — automated exposure scoring (L1 hard cover → L5 fully exposed) fused from terrain and land-use
- **Vehicle Mobility (MCOO)** — per-polygon GO / SLOW-GO / NO-GO rating for wheeled and tracked vehicles
- **Drone flight windows** — real-time wind, ceiling, visibility and temperature fused into a per-hour go / marginal / no-go forecast strip
- **Night operations window** — moon phase, illumination and civil twilight calculated for any date in the AO

**Planning tools:**
- NATO APP-6 military symbol library — click to place, drag to reposition
- Tactical drawing palette (AOI, NAI, TAI, phase lines, routes, objectives)
- Arrow and ruler tools with real-world distance readout
- File manager — save, version and reload complete map snapshots including all layer data and drawn features

**Collaboration:**
- Real-time leader / follower sessions over SSE — first browser to open becomes Alpha (leader), subsequent browsers join as Bravo, Charlie, etc.
- Leader's drawn features, symbols and arrows sync to all followers within ~300 ms
- Followers can request and receive leadership with a single click

### Tech stack

| Layer | Stack |
|---|---|
| Backend | Python 3.11, FastAPI, httpx, pyproj, GeoPandas |
| Frontend | TypeScript, React 18, Vite, Leaflet / react-leaflet, Zustand, TanStack Query |
| Data | MML WFS, FMI WFS/API, Statistics Finland WFS, Digiroad WFS, OpenCelliD, N2YO, OSM Overpass, Celestrak TLE |
| Collab | Server-Sent Events (SSE) with in-process session registry |
| Hosting | Cloudflare Worker (frontend + `/api` proxy) → Nevia computer (FastAPI backend); demo snapshots as fallback |
