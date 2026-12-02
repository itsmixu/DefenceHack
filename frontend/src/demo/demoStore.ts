/**
 * localStorage-backed stand-ins for the backend's plans / operations /
 * filesystem endpoints, used by the demo build. Data lives only in this
 * browser. Large `layer_snapshots` are dropped on save — the demo data they
 * would hold is static anyway, and they blow the ~5 MB localStorage quota.
 */
import { RANK_DEFAULT, RANK_NAMES, RANK_MAX, RANK_MIN } from '../api/types';

type Rec = Record<string, unknown>;
type Res = { status: number; body?: unknown };

const KEY = 'l1nx-demo-store-v1';

interface DemoDb {
  plans: Record<string, Rec>;
  versions: Record<string, Rec[]>;
  operations: Record<string, Rec>;
  folders: Record<string, Rec>;
  files: Record<string, Rec>;
}

const empty = (): DemoDb => ({ plans: {}, versions: {}, operations: {}, folders: {}, files: {} });

function load(): DemoDb {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? { ...empty(), ...(JSON.parse(raw) as DemoDb) } : empty();
  } catch {
    return empty();
  }
}

function save(db: DemoDb): Res | null {
  try {
    localStorage.setItem(KEY, JSON.stringify(db));
    return null;
  } catch {
    return { status: 507, body: { detail: 'Demo storage full — browser localStorage quota exceeded' } };
  }
}

const now = () => new Date().toISOString();
const newId = () =>
  typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID().replace(/-/g, '').slice(0, 12)
    : Math.random().toString(36).slice(2, 14);

const ok = (body: unknown, status = 200): Res => ({ status, body });
const notFound = (what: string): Res => ({ status: 404, body: { detail: `${what} not found` } });
const noContent: Res = { status: 204 };

const omit = (o: Rec, ...keys: string[]) => {
  const c = { ...o };
  for (const k of keys) delete c[k];
  return c;
};

const fileMeta = (f: Rec) => omit(f, 'notes', 'center', 'zoom', 'drawn_features', 'layer_snapshots', 'conditions', 'phases', 'current_phase');

const byUpdatedDesc = (a: Rec, b: Rec) => String(b.updated_at).localeCompare(String(a.updated_at));

/** Returns null when the path isn't one this store owns. */
export function handleDemoStore(path: string, method: string, query: URLSearchParams, body: Rec): Res | null {
  const seg = path.replace(/^\/api\//, '').split('/');
  if (seg[0] === 'plans') return plans(seg.slice(1), method, query, body);
  if (seg[0] === 'operations') return operations(seg.slice(1), method, query, body);
  if (seg[0] === 'fs') return fs(seg.slice(1), method, query, body);
  return null;
}

function plans(seg: string[], method: string, query: URLSearchParams, body: Rec): Res {
  const db = load();
  const [id, sub, ver] = seg;

  if (!id) {
    if (method === 'POST') {
      const t = now();
      const plan = { drawn_features: { type: 'FeatureCollection', features: [] }, active_layers: [], notes: '', bbox: null, ...body, id: newId(), created_at: t, updated_at: t };
      db.plans[plan.id] = plan;
      return save(db) ?? ok(plan, 201);
    }
    let list = Object.values(db.plans);
    const parent = query.get('parent_id');
    if (parent) list = list.filter((p) => p.parent_plan_id === parent);
    else if (query.get('all') !== 'true') list = list.filter((p) => !p.parent_plan_id);
    return ok(list.sort(byUpdatedDesc).map((p) => omit(p, 'drawn_features')));
  }

  const plan = db.plans[id];
  if (!plan) return notFound('Plan');

  if (sub === 'versions') {
    const versions = db.versions[id] ?? [];
    if (ver) {
      const v = versions.find((x) => x.version === Number(ver));
      return v ? ok(v) : notFound('Version');
    }
    if (method === 'POST') {
      const v = { drawn_features: { type: 'FeatureCollection', features: [] }, active_layers: [], notes: '', bbox: null, ...body, plan_id: id, version: versions.length + 1, saved_at: now() };
      db.versions[id] = [...versions, v];
      return save(db) ?? ok(v, 201);
    }
    return ok(versions.map((v) => omit(v, 'drawn_features')));
  }

  if (method === 'PUT') {
    db.plans[id] = { ...plan, ...body, id, created_at: plan.created_at, updated_at: now() };
    return save(db) ?? ok(db.plans[id]);
  }
  if (method === 'DELETE') {
    delete db.plans[id];
    delete db.versions[id];
    return save(db) ?? noContent;
  }
  return ok(plan);
}

function operations(seg: string[], method: string, query: URLSearchParams, body: Rec): Res {
  const db = load();
  const [id, sub] = seg;
  if (!id) {
    if (method === 'POST') {
      const t = now();
      const op = { tags: [], actual: null, ...body, id: newId(), created_at: t, updated_at: t };
      db.operations[op.id] = op;
      return save(db) ?? ok(op, 201);
    }
    const planId = query.get('plan_id');
    const list = Object.values(db.operations).filter((o) => !planId || o.plan_id === planId);
    return ok(list.sort(byUpdatedDesc));
  }
  const op = db.operations[id];
  if (!op) return notFound('Operation');
  if (sub === 'actual' && method === 'PATCH') {
    db.operations[id] = { ...op, actual: { recorded_at: now(), ...body }, updated_at: now() };
    return save(db) ?? ok(db.operations[id]);
  }
  return ok(op);
}

function fs(seg: string[], method: string, query: URLSearchParams, body: Rec): Res {
  const db = load();
  const [kind, id, sub] = seg;
  const metas = () => Object.values(db.files).map(fileMeta);

  switch (kind) {
    case 'tree':
      return ok({ folders: Object.values(db.folders), files: metas() });
    case 'recent':
      return ok(metas().sort(byUpdatedDesc).slice(0, Number(query.get('limit') ?? 10)));
    case 'search': {
      const q = (query.get('q') ?? '').toLowerCase();
      return ok(metas().filter((f) => String(f.name).toLowerCase().includes(q)));
    }
    case 'ranks':
      return ok({
        default: RANK_DEFAULT,
        min: RANK_MIN,
        max: RANK_MAX,
        levels: Object.entries(RANK_NAMES).map(([rank, name]) => ({ rank: Number(rank), name })),
      });
    case 'import':
    case 'export':
      return { status: 501, body: { detail: 'Import/export is not available in the demo build' } };
    case 'folders':
      return folders(db, id, method, query, body);
    case 'files':
      return files(db, id, sub, method, query, body);
  }
  return notFound('Route');
}

function folders(db: DemoDb, id: string | undefined, method: string, query: URLSearchParams, body: Rec): Res {
  if (!id && method === 'POST') {
    const t = now();
    const folder = { id: newId(), type: 'folder', name: body.name ?? 'New folder', parent_id: body.parent_id ?? null, created_at: t, updated_at: t };
    db.folders[folder.id] = folder;
    return save(db) ?? ok(folder, 201);
  }
  const folder = id ? db.folders[id] : undefined;
  if (!id || !folder) return notFound('Folder');
  if (method === 'PATCH') {
    db.folders[id] = { ...folder, ...body, updated_at: now() };
    return save(db) ?? ok(db.folders[id]);
  }
  if (method === 'DELETE') {
    const childFolders = Object.values(db.folders).filter((f) => f.parent_id === id);
    const childFiles = Object.values(db.files).filter((f) => f.folder_id === id);
    if ((childFolders.length || childFiles.length) && query.get('recursive') !== 'true') {
      return { status: 409, body: { detail: 'Folder is not empty' } };
    }
    const drop = (fid: string) => {
      for (const f of Object.values(db.folders)) if (f.parent_id === fid) drop(String(f.id));
      for (const f of Object.values(db.files)) if (f.folder_id === fid) delete db.files[String(f.id)];
      delete db.folders[fid];
    };
    drop(id);
    return save(db) ?? noContent;
  }
  return ok(folder);
}

function files(db: DemoDb, id: string | undefined, sub: string | undefined, method: string, query: URLSearchParams, body: Rec): Res {
  if (!id && method === 'POST') {
    const fileId = String(body.id ?? newId());
    const prev = db.files[fileId] ?? {};
    const snapshots = (body.layer_snapshots ?? {}) as Record<string, { features?: unknown[] }>;
    const t = now();
    const file = {
      rank: RANK_DEFAULT, unit: '', commander_name: '', parent_file_id: null, folder_id: null,
      active_layers: [], conditions: {},
      ...prev,
      ...body,
      id: fileId,
      type: 'file',
      name: String(body.name ?? 'Untitled').trim(),
      created_at: prev.created_at ?? t,
      updated_at: t,
      layer_count: Object.keys(snapshots).length,
      feature_count: Object.values(snapshots).reduce((n, v) => n + (v?.features?.length ?? 0), 0),
      layer_snapshots: {},
      notes_preview: String(body.notes ?? '').slice(0, 120),
    };
    db.files[fileId] = file;
    return save(db) ?? ok(fileMeta(file), 201);
  }

  const file = id ? db.files[id] : undefined;
  if (!id || !file) return notFound('File');
  const metaOf = (fid: unknown) => (db.files[String(fid)] ? fileMeta(db.files[String(fid)]) : null);
  const ancestors = () => {
    const out: Rec[] = [];
    let cur = file.parent_file_id;
    while (cur && db.files[String(cur)] && out.length < 32) {
      out.push(fileMeta(db.files[String(cur)]));
      cur = db.files[String(cur)].parent_file_id;
    }
    return out;
  };
  const descendants = (recursive: boolean) => {
    const out: Rec[] = [];
    const queue = [id];
    while (queue.length) {
      const parent = queue.shift();
      for (const f of Object.values(db.files)) {
        if (f.parent_file_id === parent) {
          out.push(fileMeta(f));
          if (recursive) queue.push(String(f.id));
        }
      }
    }
    return out;
  };

  switch (sub) {
    case 'ancestors':
      return ok(ancestors());
    case 'descendants':
      return ok(descendants(query.get('recursive') !== 'false'));
    case 'hierarchy':
      return ok({
        self: fileMeta(file),
        ancestors: ancestors(),
        descendants: descendants(true),
        siblings: file.parent_file_id
          ? Object.values(db.files).filter((f) => f.parent_file_id === file.parent_file_id && f.id !== id).map(fileMeta)
          : [],
      });
    case 'duplicate': {
      const t = now();
      const copy = { ...file, id: newId(), name: body.name ?? `${file.name} (copy)`, created_at: t, updated_at: t };
      db.files[copy.id] = copy;
      return save(db) ?? ok(fileMeta(copy), 201);
    }
    case 'export':
      return { status: 501, body: { detail: 'Export is not available in the demo build' } };
  }

  if (method === 'PATCH') {
    db.files[id] = { ...file, ...body, updated_at: now() };
    return save(db) ?? ok(metaOf(id));
  }
  if (method === 'DELETE') {
    delete db.files[id];
    return save(db) ?? noContent;
  }
  return ok(file);
}
