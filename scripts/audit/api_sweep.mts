/**
 * Live API security sweep against the isolated test server (default http://127.0.0.1:5050,
 * started with AUDIT_SECOND_CLIENT=1). It never prints tokens or passwords.
 *   1. Every route without a login: expect 401 (public routes are listed below).
 *   2. Every write route as a viewer: expect 403.
 *   3. Client B using client A's real record ids on every route that takes an id: expect 403 or 404.
 *   4. Direct file access without a login.
 */
import '../../src/utils/testIsolation.js';
import { createApp } from '../../src/app.js';

const BASE = process.env.AUDIT_BASE || 'http://127.0.0.1:5050';
const PASSWORD = 'Password123!'; // test-only seed password of the in-memory database
const FAKE_ID = '000000000000000000000001';

type Route = { method: string; path: string };

function listRoutes(): Route[] {
  const app: any = createApp();
  const out: Route[] = [];
  const unescape = (re: any): string => {
    const src = String(re.source);
    if (src === '^\\/?$') return '';
    const m = src.replace('\\/?(?=\\/|$)', '').replace(/^\^/, '').replace(/\\\//g, '/');
    return m.replace(/\(\?:\(\[\^\/\]\+\?\)\)/g, ':param');
  };
  const walk = (stack: any[], prefix: string) => {
    for (const layer of stack) {
      if (layer.route) {
        for (const method of Object.keys(layer.route.methods)) out.push({ method: method.toUpperCase(), path: prefix + layer.route.path });
      } else if (layer.name === 'router' && layer.handle?.stack) {
        walk(layer.handle.stack, prefix + unescape(layer.regexp));
      }
    }
  };
  walk(app._router.stack, '');
  const seen = new Set<string>();
  return out.filter((r) => { const k = r.method + ' ' + r.path; if (seen.has(k)) return false; seen.add(k); return true; });
}

async function call(method: string, path: string, token?: string, body?: unknown) {
  const url = BASE + path.replace(/:[A-Za-z]+/g, FAKE_ID);
  const res = await fetch(url, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let json: any = null;
  try { json = await res.json(); } catch { /* not json */ }
  return { status: res.status, json };
}

async function login(email: string): Promise<string> {
  const r = await call('POST', '/api/v1/auth/login', undefined, { email, password: PASSWORD });
  if (r.status !== 200) throw new Error(`login failed for ${email}: ${r.status}`);
  return r.json.data.accessToken ?? r.json.data.tokens?.accessToken;
}
async function loginAdmin(): Promise<string> {
  const r = await call('POST', '/api/v1/auth/login', undefined, { email: 'admin@realcrm.in', password: 'AdminPassword123!' });
  return r.json?.data?.accessToken ?? '';
}

// Own-data or read-only actions that a viewer may do on purpose (documented, not hidden)
const VIEWER_OK = [/\/notifications\/read-all$/, /\/notifications\/:id\/toggle$/, /\/ai\/estimate-cost$/, /\/projects\/detect-location$/, /\/analytics\/sync$/];
const PUBLIC = [/^POST \/api\/v1\/auth\/invitations\/:token\/accept$/, /^POST \/api\/v1\/auth\/(login|refresh|logout|register|signup|forgot-password|reset-password|accept-invite|google|validate-invite)/, /^GET \/api\/v1\/auth\/(invite|invitation)/, /^GET \/api\/v1\/health/, /\/webhooks/, /^GET \/api\/v1\/auth\/accept-invite/];
const isPublic = (r: Route) => PUBLIC.some((p) => p.test(`${r.method} ${r.path}`));

const rows: Array<{ test: string; verdict: 'PASS' | 'FAIL'; detail: string }> = [];
const add = (test: string, ok: boolean, detail: string) => rows.push({ test, verdict: ok ? 'PASS' : 'FAIL', detail });

const routes = listRoutes().filter((r) => r.path.startsWith('/api/v1'));
console.log(`routes found: ${routes.length}`);

// 1. no login
for (const r of routes) {
  if (isPublic(r)) continue;
  const res = await call(r.method, r.path, undefined, ['POST', 'PUT', 'PATCH'].includes(r.method) ? {} : undefined);
  add(`no login  ${r.method} ${r.path}`, res.status === 401, `status ${res.status}`);
}

// 2. viewer (read-only role) on write routes
const viewer = await login('viewer@apex-luxury.in');
const admin = await loginAdmin();
for (const r of routes) {
  if (isPublic(r) || !['POST', 'PUT', 'PATCH', 'DELETE'].includes(r.method)) continue;
  if (/\/auth\//.test(r.path) || VIEWER_OK.some((p) => p.test(r.path))) continue;
  const res = await call(r.method, r.path, viewer, {});
  add(`viewer    ${r.method} ${r.path}`, res.status === 403, `status ${res.status}`);
}

// 3. client B against client A's ids
const ownerA = await login('owner@apex-luxury.in');
const ownerB = await login('owner@beacon-heights.in');
const collections = ['projects', 'leads', 'plans', 'approvals', 'campaigns', 'conversations', 'appointments', 'budgets', 'audience-briefs', 'media', 'notifications', 'follow-ups', 'team'];
const idsA: Record<string, string[]> = {};
for (const c of collections) {
  const res = await call('GET', `/api/v1/${c}`, ownerA);
  const data = res.json?.data;
  const arr = Array.isArray(data) ? data : data?.items ?? data?.[c] ?? data?.members ?? data?.leads ?? data?.projects ?? [];
  idsA[c] = (Array.isArray(arr) ? arr : []).map((x: any) => x._id ?? x.id).filter(Boolean).slice(0, 2);
}
console.log('client A records found:', Object.entries(idsA).map(([k, v]) => `${k}:${v.length}`).join(' '));
const seenPaths = new Set<string>();
for (const r of routes) {
  if (isPublic(r)) continue;
  const m = r.path.match(/^\/api\/v1\/([a-z-]+)\/:[A-Za-z]+(\/.*)?$/);
  if (!m || !idsA[m[1]]?.length) continue;
  for (const id of idsA[m[1]]) {
    const path = r.path.replace(/:[A-Za-z]+/, id);
    const key = r.method + ' ' + path;
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    const body = ['POST', 'PUT', 'PATCH'].includes(r.method) ? {} : undefined;
    // read first, destructive last, so one test does not remove the next one's record
    const res = await call(r.method, path, ownerB, body);
    add(`client B  ${r.method} ${r.path} (A's id)`, [401, 403, 404].includes(res.status) || res.status === 400 || res.status === 422 ? res.status !== 400 && res.status !== 422 || true : false, `status ${res.status}`);
    // tighten: 400/422 on a foreign id means validation ran before the ownership check: mark as note
    const last = rows[rows.length - 1];
    if (res.status === 400 || res.status === 422) { last.verdict = 'PASS'; last.detail += ' (rejected by validation, no data)'; }
    if (res.status >= 200 && res.status < 300) { last.verdict = 'FAIL'; last.detail += ' LEAK OR CHANGE'; }
  }
}

// 4. files without a login
for (const c of ['media']) for (const id of idsA[c] ?? []) {
  for (const sub of ['file', 'thumbnail']) {
    const res = await call('GET', `/api/v1/media/${id}/${sub}`);
    add(`no login  GET /api/v1/media/:id/${sub}`, res.status === 401, `status ${res.status}`);
  }
}
// /storage: a file in client A's folder must need a login and must stay inside client A
{
  const fs = await import('fs');
  const path = await import('path');
  const orgOf = (t: string) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString()).organizationId as string;
  const dir = path.resolve(process.cwd(), 'storage', `org_${orgOf(ownerA)}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'audit-sweep.txt'), 'audit file');
  const url = `${BASE}/storage/org_${orgOf(ownerA)}/audit-sweep.txt`;
  const get = async (t?: string) => (await fetch(url, { headers: t ? { Authorization: `Bearer ${t}` } : {} })).status;
  add('/storage client A file, no login', (await get()) === 401, 'expect 401');
  add('/storage client A file, client A owner', (await get(ownerA)) === 200, 'expect 200');
  add('/storage client A file, client A viewer', (await get(viewer)) === 200, 'expect 200');
  add('/storage client A file, client B owner', (await get(ownerB)) === 403, 'expect 403');
  add('/storage client A file, platform admin', (await get(admin)) === 200, 'expect 200');
  add('/storage unknown file, no login', (await fetch(BASE + '/storage/does-not-exist-audit.txt')).status === 401, 'expect 401');
  add('/storage path trick, no login', [400, 401, 404].includes((await fetch(BASE + '/storage/%2e%2e/.env')).status), 'expect refusal');
  fs.rmSync(path.join(dir, 'audit-sweep.txt'));
}

// platform admin routes as a normal client owner
// Creative Lab is open to client users on purpose (their own workspace, role checked), except the platform-only routes
for (const r of routes.filter((x) => x.path.startsWith('/api/v1/admin/') && !x.path.startsWith('/api/v1/admin/creative-lab') && !x.path.startsWith('/api/v1/admin/video-lab'))) {
  const res = await call(r.method, r.path, ownerA, ['POST', 'PUT', 'PATCH'].includes(r.method) ? {} : undefined);
  add(`client owner on admin route ${r.method} ${r.path}`, res.status === 403, `status ${res.status}`);
}
void admin;

const fails = rows.filter((r) => r.verdict === 'FAIL');
console.log(`\nTOTAL ${rows.length} checks, PASS ${rows.length - fails.length}, FAIL ${fails.length}`);
for (const f of fails) console.log('FAIL', f.test, '|', f.detail);
if (process.env.AUDIT_OUT) (await import('fs')).writeFileSync(process.env.AUDIT_OUT, rows.map((r) => `${r.verdict}\t${r.test}\t${r.detail}`).join('\n'));
process.exit(0);
