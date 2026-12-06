// Shared Karbon API client. Every tool goes through here so that auth, rate
// limiting, concurrency conflicts, paging and write verification behave the
// same way everywhere.
//
// Rules (docs/KARBON_API.md, docs/KarbonAPI.json):
// - Two headers on every request: Authorization: Bearer {token} and AccessKey.
// - 429: wait the delay Karbon gives ("Try again in 10 seconds" in the body, or
//   Retry-After; the longer of the two), else back off 2s/4s/8s/16s with jitter.
//   At most 4 retries. While a 429 wait is running every queued request pauses.
// - 409 code 4020: re-fetch, reapply the change, retry (at most twice), then fail clearly.
// - Paging: $top ≤ 100 and follow @odata.nextLink; never increment $skip.
// - Writes can return 204 / ok without persisting, so every write is read back.
// - PrimaryStatus: $filter only matches the spaced form ("In Progress"); responses
//   use either form depending on the endpoint.
//
// Volume (Karbon asked us, Dec 2026, to stay under 50k requests a day):
// - One limiter for the whole process: 3 requests in flight, KARBON_MIN_INTERVAL_MS apart.
// - Every outgoing request (retries too) is counted per Sydney day and per source
//   (withKarbonSource), logged hourly and kept in KARBON_STATS_FILE.
// - Users, WorkTemplates, TenantSettings and CustomFields (definitions) are cached
//   for KARBON_CACHE_TTL_HOURS (default 24); a write to one of them clears it.

import fs from "fs";
import path from "path";
import { AsyncLocalStorage } from "async_hooks";

export const BASE = "https://api.karbonhq.com/v3";
const API_ORIGIN = new URL(BASE).origin;
const TOKEN = process.env.KARBON_ACCESS_KEY ?? "";
const GB_KEY = process.env.KARBON_GB_KEY ?? "";

export const PAGE_SIZE = 100;
const MAX_ATTEMPTS = 5; // so at most 4 retries, for 429 and for 5xx
const MAX_CONFLICT_RETRIES = 2;
const MAX_IN_FLIGHT = 3;

export type Rec = Record<string, unknown>;

const envNum = (v: string | undefined, dflt: number) => (v !== undefined && v.trim() !== "" && Number.isFinite(Number(v)) ? Number(v) : dflt);

// Overridable so tests don't wait out real delays.
// sleep: 429 and 5xx waits. spacingSleep: the gap between requests (minIntervalMs).
export const clientConfig = {
  sleep: (ms: number) => new Promise<void>(r => setTimeout(r, ms)),
  spacingSleep: (ms: number) => new Promise<void>(r => setTimeout(r, ms)),
  minIntervalMs: envNum(process.env.KARBON_MIN_INTERVAL_MS, 250),
  cacheTtlMs: envNum(process.env.KARBON_CACHE_TTL_HOURS, 24) * 3_600_000,
  random: Math.random,
};

export class KarbonError extends Error {
  constructor(message: string, readonly status: number, readonly code: string | null = null, readonly body: unknown = null) {
    super(message);
  }
}

export type KarbonResponse = { status: number; body: unknown; headers: Headers };

// Path relative to BASE, or an absolute URL already pointing at the Karbon API
// (an @odata.nextLink or OData-EntityId). Absolute URLs elsewhere are refused so
// the credentials are never sent to another host.
function resolveUrl(pathOrUrl: string): string {
  if (!/^https?:\/\//i.test(pathOrUrl)) return `${BASE}${pathOrUrl}`;
  if (new URL(pathOrUrl).origin !== API_ORIGIN) throw new KarbonError(`Refusing to call non-Karbon URL: ${pathOrUrl}`, 0);
  return pathOrUrl;
}

// Delay Karbon asked for on a 429: the longer of "Try again in N seconds" in the
// body and the Retry-After header (seconds or an HTTP date). null when neither is given.
export function rateLimitDelayMs(body: string, retryAfter: string | null, now = Date.now()): number | null {
  const found: number[] = [];
  const m = body.match(/(\d+(?:\.\d+)?)\s*sec/i);
  if (m) found.push(Math.round(Number(m[1]) * 1000));
  if (retryAfter !== null && retryAfter.trim() !== "") {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs)) found.push(Math.max(0, secs * 1000));
    else if (Number.isFinite(Date.parse(retryAfter))) found.push(Math.max(0, Date.parse(retryAfter) - now));
  }
  return found.length ? Math.max(...found) : null;
}

// Backoff when Karbon gives no delay: 2s, 4s, 8s, 16s for retries 1–4, plus up to 25% jitter.
export function backoffDelayMs(retry: number, random: () => number = clientConfig.random): number {
  const base = 2000 * 2 ** Math.max(0, retry - 1);
  return Math.round(base + base * 0.25 * random());
}

// ── Request counter (per Sydney day, per source) ─────────────────────────────

const sourceStore = new AsyncLocalStorage<string>();

// Tag every Karbon request made inside fn (and anything it awaits) with `source`,
// e.g. 'upload-watch', 'mention-watch', 'tool:list_work'. Untagged requests count as 'other'.
export function withKarbonSource<T>(source: string, fn: () => T): T {
  return sourceStore.run(source, fn);
}

export function currentKarbonSource(): string {
  return sourceStore.getStore() ?? "other";
}

export type DayStats = { day: string; total: number; bySource: Record<string, number> };

const STATS_KEEP_DAYS = 60;
const STATS_LOG_MS = 3_600_000;
const STATS_SAVE_MS = 60_000;

const sydneyDayFmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" });
export const sydneyDay = (d: Date = new Date()) => sydneyDayFmt.format(d);

// KARBON_STATS_FILE, else /data/karbon-requests.json when /data exists (the Railway
// volume), else counts are kept in memory only. "none" turns the file off.
function defaultStatsFile(): string | null {
  const env = process.env.KARBON_STATS_FILE;
  if (env !== undefined && env.trim() !== "") return env.trim().toLowerCase() === "none" ? null : env.trim();
  try { return fs.statSync("/data").isDirectory() ? "/data/karbon-requests.json" : null; } catch { return null; }
}

const stats: { file: string | null; days: Map<string, DayStats>; today: string | null; dirty: boolean; timers: boolean } = {
  file: defaultStatsFile(), days: new Map(), today: null, dirty: false, timers: false,
};

function loadStats() {
  if (!stats.file) return;
  try {
    const raw = JSON.parse(fs.readFileSync(stats.file, "utf8")) as { days?: DayStats[] };
    for (const d of raw.days ?? []) {
      if (d && typeof d.day === "string") stats.days.set(d.day, { day: d.day, total: Number(d.total) || 0, bySource: { ...(d.bySource ?? {}) } });
    }
  } catch { /* no file yet */ }
}
loadStats();

function keptDays(): DayStats[] {
  return [...stats.days.values()].sort((a, b) => b.day.localeCompare(a.day)).slice(0, STATS_KEEP_DAYS);
}

function saveStats() {
  if (!stats.file || !stats.dirty) return;
  try {
    const keep = keptDays();
    stats.days = new Map(keep.map(d => [d.day, d]));
    fs.mkdirSync(path.dirname(stats.file), { recursive: true });
    const tmp = `${stats.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ days: keep }, null, 2));
    fs.renameSync(tmp, stats.file);
    stats.dirty = false;
  } catch (e) {
    console.log(JSON.stringify({ karbonRequests: "save failed", error: (e as Error).message }));
  }
}

function dayStats(day: string): DayStats {
  let d = stats.days.get(day);
  if (!d) { d = { day, total: 0, bySource: {} }; stats.days.set(day, d); }
  return d;
}

function logStats(d: DayStats, final = false) {
  console.log(JSON.stringify({ karbonRequests: { day: d.day, total: d.total, bySource: d.bySource, ...(final ? { final: true } : {}) } }));
}

// When the Sydney day changes, log the finished day's final total once.
function rollDay(now: Date) {
  const day = sydneyDay(now);
  if (stats.today && stats.today !== day) {
    logStats(dayStats(stats.today), true);
    stats.dirty = true;
    saveStats();
  }
  stats.today = day;
}

function startStatsTimers() {
  if (stats.timers) return;
  stats.timers = true;
  setInterval(() => { rollDay(new Date()); logStats(dayStats(stats.today!)); saveStats(); }, STATS_LOG_MS).unref();
  setInterval(saveStats, STATS_SAVE_MS).unref();
  process.once("exit", saveStats);
}

// Count one outgoing HTTP request.
export function recordKarbonRequest(source: string = currentKarbonSource(), now: Date = new Date()) {
  rollDay(now);
  const d = dayStats(stats.today!);
  d.total++;
  d.bySource[source] = (d.bySource[source] ?? 0) + 1;
  stats.dirty = true;
  startStatsTimers();
}

// Today's counts, and every day kept (newest first, up to 60).
export function karbonRequestStats(now: Date = new Date()): { today: DayStats; days: DayStats[] } {
  const day = sydneyDay(now);
  const t = stats.days.get(day) ?? { day, total: 0, bySource: {} };
  return { today: { ...t, bySource: { ...t.bySource } }, days: keptDays().map(d => ({ ...d, bySource: { ...d.bySource } })) };
}

// Tests: point the counter at a file (or none) and reload from it.
export function resetKarbonRequestStats(file: string | null = null) {
  stats.file = file; stats.days = new Map(); stats.today = null; stats.dirty = false;
  loadStats();
}
export function flushKarbonRequestStats() { stats.dirty = true; saveStats(); }

// ── Shared limiter: 3 in flight, minIntervalMs apart, global 429 cooldown ────

let inFlight = 0;
const slotWaiters: (() => void)[] = [];
let nextStartAt = 0;
let cooldown: { until: number; done: Promise<void> } | null = null;
const activeCooldown = () => cooldown;

function startCooldown(ms: number): Promise<void> {
  const until = Date.now() + ms;
  if (cooldown && cooldown.until >= until) return cooldown.done;
  const c: { until: number; done: Promise<void> } = { until, done: Promise.resolve() };
  c.done = clientConfig.sleep(ms).then(() => { if (cooldown === c) cooldown = null; });
  cooldown = c;
  return c.done;
}

async function acquireSlot(): Promise<void> {
  for (;;) {
    for (let c = activeCooldown(); c; c = activeCooldown()) await c.done;
    if (inFlight < MAX_IN_FLIGHT) break;
    await new Promise<void>(r => slotWaiters.push(r));
  }
  inFlight++;
  const now = Date.now();
  const startAt = Math.max(now, nextStartAt);
  nextStartAt = startAt + Math.max(0, clientConfig.minIntervalMs);
  if (startAt > now) await clientConfig.spacingSleep(startAt - now);
  // A 429 elsewhere while we waited for our turn: hold until it's over.
  for (let c = activeCooldown(); c; c = activeCooldown()) await c.done;
}

function releaseSlot() {
  inFlight--;
  slotWaiters.shift()?.();
}

// ── Cache for rarely-changing data ───────────────────────────────────────────

// GETs on these collections are cached for clientConfig.cacheTtlMs (default 24 h).
// Any POST/PUT/PATCH/DELETE on the same collection clears that collection's entries.
// /CustomFields is the definitions; /CustomFieldValues doesn't match and isn't cached.
// A redeploy clears everything.
const CACHEABLE = /^\/(Users|WorkTemplates|TenantSettings|CustomFields)(?=\/|\?|$)/i;
const cache = new Map<string, { at: number; status: number; body: unknown; headers: Headers }>();

function cacheRoot(url: string): string | null {
  const m = new URL(url).pathname.replace(/^\/v3/i, "").match(CACHEABLE);
  return m ? m[1].toLowerCase() : null;
}

// Clear cached responses for one collection ("Users", "WorkTemplates",
// "TenantSettings", "CustomFields"), or all of them.
export function clearKarbonCache(collection?: string) {
  if (!collection) { cache.clear(); return; }
  const root = collection.replace(/^\//, "").toLowerCase();
  for (const k of [...cache.keys()]) if (cacheRoot(k) === root) cache.delete(k);
}

const clone = <T>(v: T): T => (v === null || typeof v !== "object" ? v : structuredClone(v));

function parseBody(text: string): unknown {
  if (!text.trim()) return null;
  try { return JSON.parse(text); } catch { return text; }
}

function errorDetails(body: unknown): { code: string | null; message: string | null } {
  const err = (body as { error?: { code?: unknown; message?: unknown } } | null)?.error;
  if (err && typeof err === "object") return { code: err.code != null ? String(err.code) : null, message: err.message != null ? String(err.message) : null };
  const msg = (body as { message?: unknown } | null)?.message;
  return { code: null, message: typeof msg === "string" ? msg : null };
}

export async function karbonRequest(pathOrUrl: string, opts: RequestInit = {}): Promise<KarbonResponse> {
  const url = resolveUrl(pathOrUrl);
  const method = (opts.method ?? "GET").toUpperCase();
  const root = cacheRoot(url);
  const cacheable = !!root && method === "GET" && clientConfig.cacheTtlMs > 0;
  if (root && method !== "GET") clearKarbonCache(root);
  if (cacheable) {
    const hit = cache.get(url);
    if (hit && Date.now() - hit.at < clientConfig.cacheTtlMs) return { status: hit.status, body: clone(hit.body), headers: hit.headers };
  }
  let rateLimited = 0;
  for (let attempt = 1; ; attempt++) {
    await acquireSlot();
    let res: Response;
    let text: string;
    try {
      recordKarbonRequest();
      res = await fetch(url, {
        ...opts,
        headers: { "Content-Type": "application/json", Accept: "application/json", AccessKey: TOKEN, Authorization: `Bearer ${GB_KEY}`, ...(opts.headers ?? {}) },
      });
      text = await res.text();
    } finally {
      releaseSlot();
    }
    if (res.status === 429 && attempt < MAX_ATTEMPTS) {
      rateLimited++;
      const wait = rateLimitDelayMs(text, res.headers.get("retry-after")) ?? backoffDelayMs(rateLimited);
      console.log(JSON.stringify({ karbon429: { source: currentKarbonSource(), retry: rateLimited, waitMs: wait } }));
      await startCooldown(wait);
      continue;
    }
    if (res.status >= 500 && attempt < MAX_ATTEMPTS) {
      await clientConfig.sleep(Math.min(500 * 2 ** (attempt - 1), 8_000));
      continue;
    }
    const body = parseBody(text);
    if (!res.ok) {
      const { code, message } = errorDetails(body);
      throw new KarbonError(`Karbon ${res.status}${code ? ` (${code})` : ""}: ${message ?? text}`, res.status, code, body);
    }
    if (cacheable) cache.set(url, { at: Date.now(), status: res.status, body: clone(body), headers: res.headers });
    return { status: res.status, body, headers: res.headers };
  }
}

export async function kget(pathOrUrl: string): Promise<unknown> {
  return (await karbonRequest(pathOrUrl)).body;
}

export async function ksend(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<KarbonResponse> {
  return karbonRequest(path, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

export function qs(params: Record<string, string | number | boolean | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

// OData string literal: single quotes are doubled.
export const odataString = (s: string) => `'${s.replace(/'/g, "''")}'`;

// ── Paging ───────────────────────────────────────────────────────────────────

export type Page = { value: Rec[]; nextLink: string | null; count: number | null };

// Fetch pages by following @odata.nextLink until there are none left or at least
// maxRecords rows have been read. Whole pages are kept (a partial page would make
// the returned nextLink skip rows), so the result can exceed maxRecords by up to
// one page. Pass `from` (a nextLink from an earlier call) to continue.
//
// skipFallback: for endpoints that return @odata.count but no @odata.nextLink
// (GET /v3/WorkTemplates), step $skip forward until count is reached. The links
// it builds are returned as nextLink too, so callers continue the same way.
export async function pageAll(path: string, params: Record<string, string | number | boolean | undefined> = {}, opts: { maxRecords?: number; pageSize?: number; from?: string; skipFallback?: boolean } = {}): Promise<Page> {
  const maxRecords = opts.maxRecords ?? Infinity;
  const pageSize = Math.max(1, Math.min(opts.pageSize ?? PAGE_SIZE, PAGE_SIZE, Number.isFinite(maxRecords) ? maxRecords : PAGE_SIZE));
  let url: string | null = opts.from ?? `${path}${qs({ ...params, $top: pageSize })}`;
  const value: Rec[] = [];
  let count: number | null = null;
  while (url) {
    const body = (await kget(url) ?? {}) as Rec;
    if (count === null && typeof body["@odata.count"] === "number") count = body["@odata.count"] as number;
    // GET /v3/Payments documents its array as "values" (its example uses "value").
    const rows = (body.value ?? body.values) as Rec[] | undefined ?? [];
    value.push(...rows);
    const current: string = url;
    url = typeof body["@odata.nextLink"] === "string" ? body["@odata.nextLink"] as string : null;
    if (!url && opts.skipFallback && rows.length && typeof body["@odata.count"] === "number") {
      const next = new URL(/^https?:\/\//i.test(current) ? current : `${BASE}${current}`);
      const skip = Number(next.searchParams.get("$skip") ?? 0) + rows.length;
      if (skip < (body["@odata.count"] as number)) {
        next.searchParams.set("$skip", String(skip));
        url = next.toString();
      }
    }
    if (value.length >= maxRecords) break;
  }
  return { value, nextLink: url, count };
}

// The shape list tools return: OData-style so existing callers keep working.
export function pageResult(p: Page): Rec {
  return {
    ...(p.count !== null ? { "@odata.count": p.count } : {}),
    returned: p.value.length,
    value: p.value,
    ...(p.nextLink ? { "@odata.nextLink": p.nextLink, more: "More records exist: call again with nextLink set to @odata.nextLink." } : {}),
  };
}

// Run fn over items with at most `limit` in flight, keeping input order.
export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// ── PrimaryStatus ────────────────────────────────────────────────────────────

export const PRIMARY_STATUSES = ["Planned", "Ready To Start", "In Progress", "Waiting", "Completed"] as const;
export type PrimaryStatus = typeof PRIMARY_STATUSES[number];

const statusId = (s: string) => s.replace(/\s+/g, "").toLowerCase();
const SPACED = new Map(PRIMARY_STATUSES.map(s => [statusId(s), s]));

// "InProgress" / "in progress" / "In Progress" → "In Progress". Unknown values pass through.
export function toSpacedStatus<T>(s: T): T | PrimaryStatus {
  if (typeof s !== "string") return s;
  return SPACED.get(statusId(s)) ?? s;
}

// Compare PrimaryStatus values from any endpoint (list = spaced, single GET/PUT = no-space).
export function sameStatus(a: unknown, b: unknown): boolean {
  return typeof a === "string" && typeof b === "string" && statusId(a) === statusId(b);
}

// Rewrite PrimaryStatus values inside a $filter to the spaced form: the no-space
// form isn't rejected, it silently matches nothing.
export function normalizeStatusFilter(filter: string): string {
  return filter.replace(/(PrimaryStatus\s+eq\s+')((?:[^']|'')*)(')/gi, (_m, pre: string, val: string, post: string) => `${pre}${toSpacedStatus(val)}${post}`);
}

// ── Tenant settings (cached) ─────────────────────────────────────────────────

type TenantSettings = Rec & { WorkStatuses?: Rec[]; WorkTypes?: Rec[] };

// Cached with the other rarely-changing data (see clearKarbonCache). refresh re-reads it.
export async function getTenantSettings(refresh = false): Promise<TenantSettings> {
  if (refresh) clearTenantCache();
  return (await kget("/TenantSettings") ?? {}) as TenantSettings;
}

export function clearTenantCache() { clearKarbonCache("TenantSettings"); }

const lc = (v: unknown) => (typeof v === "string" ? v.trim().toLowerCase() : "");

// Secondary statuses Karbon will keep for this PrimaryStatus AND this WorkType.
// TenantSettings lists secondaries under each primary (WorkStatuses[].Children) and,
// separately, the secondary status keys each WorkType allows
// (WorkTypes[].AvailableStatuses.secondary). A value has to be in both.
export function validSecondaryStatuses(ts: TenantSettings, primary: string, workType: unknown): { names: string[]; workTypeFound: boolean } {
  const primaryEntry = (ts.WorkStatuses ?? []).find(ws => sameStatus(ws.Name, primary));
  const children = ((primaryEntry?.Children as Rec[] | undefined) ?? []).filter(c => typeof c.Name === "string");
  const wt = (ts.WorkTypes ?? []).find(w => lc(w.Name) === lc(workType) && lc(workType) !== "");
  if (!wt) return { names: children.map(c => c.Name as string), workTypeFound: false };
  const avail = (wt.AvailableStatuses ?? {}) as Rec;
  const allowed = new Set(((avail.secondary ?? avail.Secondary ?? []) as unknown[]).map(v => String(v)));
  const names = children.filter(c => allowed.has(String(c.WorkStatusKey)) || allowed.has(String(c.Name))).map(c => c.Name as string);
  return { names, workTypeFound: true };
}

// ── Writes: conflict retry + read-back verification ──────────────────────────

export type WriteRequest = { method: "POST" | "PUT" | "PATCH" | "DELETE"; path: string; body?: unknown };

export type VerifiedWrite = {
  ok: boolean;
  verified: boolean;
  status: number | null;
  conflictRetries: number;
  before: Rec;
  after: Rec | null;
  failures: string[];
  error?: string;
  code?: string | null;
};

// Read current state, build the write from it, send it, then read back and check.
// On 409 (code 4020) the whole read → build → write cycle is repeated, up to
// MAX_CONFLICT_RETRIES more times. Success is reported only when `verify` finds
// no failures in the read-back, whatever the write itself returned.
export async function verifiedWrite(opts: {
  tool: string;
  reason: string;
  read: () => Promise<Rec>;
  build: (current: Rec) => WriteRequest;
  readBack?: (res: KarbonResponse, before: Rec) => Promise<Rec>;
  verify: (after: Rec, before: Rec) => string[];
}): Promise<VerifiedWrite> {
  let before: Rec = {};
  for (let attempt = 0; ; attempt++) {
    before = await opts.read();
    const req = opts.build(before);
    let res: KarbonResponse;
    try {
      res = await ksend(req.method, req.path, req.body);
    } catch (e) {
      if (e instanceof KarbonError && e.status === 409) {
        if (attempt < MAX_CONFLICT_RETRIES) continue;
        return { ok: false, verified: false, status: 409, conflictRetries: attempt, before, after: null, failures: [], code: e.code,
          error: `Karbon reported a concurrency conflict (409${e.code ? ` code ${e.code}` : ""}) on ${attempt + 1} attempts: someone else is editing this record. Nothing was changed by this call; try again shortly.` };
      }
      if (e instanceof KarbonError) {
        return { ok: false, verified: false, status: e.status, conflictRetries: attempt, before, after: null, failures: [], code: e.code, error: e.message };
      }
      throw e;
    }
    const after = opts.readBack ? await opts.readBack(res, before) : await opts.read();
    const failures = opts.verify(after, before);
    const ok = failures.length === 0;
    console.log(JSON.stringify({ audit: opts.tool, path: req.path, method: req.method, status: res.status, verified: ok, failures, reason: opts.reason, at: new Date().toISOString() }));
    return {
      ok, verified: ok, status: res.status, conflictRetries: attempt, before, after, failures,
      ...(ok ? {} : { error: `Karbon returned ${res.status} but the change did not read back: ${failures.join("; ")}` }),
    };
  }
}

// ── Comparison helpers for verify() ──────────────────────────────────────────

export const day = (v: unknown): string | null => (typeof v === "string" && v ? v.slice(0, 10) : null);

export function expectEqual(failures: string[], field: string, expected: unknown, actual: unknown, cmp: (a: unknown, b: unknown) => boolean = (a, b) => a === b) {
  if (!cmp(expected, actual)) failures.push(`${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual ?? null)}`);
}

export const eqCaseless = (a: unknown, b: unknown) => (a ?? null) === (b ?? null) || (typeof a === "string" && typeof b === "string" && a.trim().toLowerCase() === b.trim().toLowerCase());
export const eqDay = (a: unknown, b: unknown) => day(a) === day(b);
export const eqMoney = (a: unknown, b: unknown) => (a ?? null) === (b ?? null) || (typeof a === "number" && typeof b === "number" && Math.abs(a - b) < 0.005);

// Fields that must not move as a side effect of a whole-resource PUT.
export function expectUnchanged(failures: string[], before: Rec, after: Rec, fields: string[]) {
  for (const f of fields) {
    if (JSON.stringify(before[f] ?? null) !== JSON.stringify(after[f] ?? null)) {
      failures.push(`${f} changed unexpectedly: was ${JSON.stringify(before[f] ?? null)}, now ${JSON.stringify(after[f] ?? null)}`);
    }
  }
}

// Body for a WorkItem PUT: the current item with OData annotations removed, the
// key in PascalCase, and PrimaryStatus in the spaced form (accepted in bodies).
// The whole item is sent back so nothing we didn't mean to touch is wiped.
export function workItemPutBody(current: Rec, workItemKey: string): Rec {
  const body: Rec = {};
  for (const [k, v] of Object.entries(current)) if (!k.startsWith("@odata")) body[k] = v;
  body.WorkItemKey = workItemKey;
  if (body.PrimaryStatus !== undefined) body.PrimaryStatus = toSpacedStatus(body.PrimaryStatus);
  return body;
}

export const WORK_ITEM_STABLE_FIELDS = ["Title", "ClientKey", "ClientType", "AssigneeEmailAddress", "StartDate", "DueDate", "DeadlineDate", "WorkType"];

export const text = (o: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(o, null, 2) }] });
