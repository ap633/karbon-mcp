// Client portal upload watch. Karbon notifies us when a client completes a
// request, but not when they drop a file in the portal's general upload area,
// and there is no file webhook. So: on a timer, list every client's shared files
// (GET /v3/FileList/{EntityType}, newest first) and email info@ about any file
// that wasn't there last time.
//
// Limits (docs/KarbonAPI.json, FileListItem):
// - No "uploaded by". IsShared is always true for client uploads, but it is also
//   true for files staff shared with the client, so those will show up too.
// - FileList covers Contacts, Organizations and Work items only, not client groups.
// - Files on work items (request/client task uploads) are left out by default:
//   Karbon already notifies those.
//
// Request volume (Karbon asked for < 50k/day, no polling more than hourly): FileList
// has no date filter, so each run costs one call per client. To keep that down:
// only contact type 'Client' by default, at most hourly, only in business hours
// (Mon–Fri 7–19 Sydney by default), and the client list itself is read once a day
// and cached (in memory and next to the state file).

import fs from "fs";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { kget, mapLimit, odataString, PAGE_SIZE, qs, text, withKarbonSource, type Rec } from "./karbon.js";

export type Kind = "Contact" | "Organization";
const KINDS: Record<Kind, { path: string; key: string }> = {
  Contact: { path: "/Contacts", key: "ContactKey" },
  Organization: { path: "/Organizations", key: "OrganizationKey" },
};

const FILE_PAGE = 20;
const CONCURRENCY = 3;

export type Upload = {
  kind: Kind;
  entityKey: string;
  entityName: string;
  fileKey: string;
  fileName: string;
  fileSize: number | null;
  mimeType: string | null;
  source: string | null;
  dateCreated: string;
};

export type ScanResult = { scanned: Record<string, number>; uploads: Upload[]; errors: { kind: Kind; entityKey: string; error: string }[] };

export type ScanOptions = {
  since: Date;
  kinds?: Kind[];
  contactType?: string;
  includeWorkItemFiles?: boolean;
  refreshClients?: boolean;
  now?: Date;
};

// Shared, non-archived files on one client created after `since`. Newest first,
// so stop paging at the first older file.
async function filesSince(kind: Kind, key: string, since: Date, includeWorkItemFiles: boolean): Promise<Rec[]> {
  const filter = ["IsShared eq true", "IsArchived eq false", ...(includeWorkItemFiles ? [] : [`Source eq ${odataString(kind)}`])].join(" and ");
  const out: Rec[] = [];
  for (let skip = 0; ; skip += FILE_PAGE) {
    const body = (await kget(`/FileList/${kind}${qs({ EntityKey: key, $filter: filter, $top: FILE_PAGE, $skip: skip || undefined })}`) ?? {}) as Rec;
    const files = (body.Attachments as Rec[] | undefined) ?? [];
    for (const f of files) {
      if (new Date(String(f.DateCreated)).getTime() <= since.getTime()) return out;
      out.push(f);
    }
    const total = typeof body.TotalCount === "number" ? body.TotalCount : 0;
    if (files.length < FILE_PAGE || skip + FILE_PAGE >= total) return out;
  }
}

// Every Contact or Organization. Seen live (first run, 4 Nov 2026): these lists
// can stop sending @odata.nextLink, so pageAll read exactly 100 of each. Follow
// nextLink when given; otherwise a full page means there may be more, so step $skip.
const MAX_CLIENTS = 20_000;

async function everyClient(path: string, filter?: string): Promise<Rec[]> {
  const out: Rec[] = [];
  let url: string | null = `${path}${qs({ $filter: filter, $top: PAGE_SIZE })}`;
  for (let skip = 0; url && out.length < MAX_CLIENTS; ) {
    const body = (await kget(url) ?? {}) as Rec;
    const rows = (body.value as Rec[] | undefined) ?? [];
    out.push(...rows);
    skip += rows.length;
    url = typeof body["@odata.nextLink"] === "string" ? body["@odata.nextLink"] as string
      : rows.length === PAGE_SIZE ? `${path}${qs({ $filter: filter, $top: PAGE_SIZE, $skip: skip })}`
      : null;
  }
  return out;
}

// ── Client list cache ────────────────────────────────────────────────────────

// The Contacts / Organizations lists (about 11 pages for all ~1,000 records)
// change slowly, so each list is read at most once every 24 hours. Kept in memory
// and, when the watch runs, in a file next to its state file so redeploys reuse it.
export const CLIENT_LIST_TTL_MS = 24 * 60 * 60 * 1000;

export type ClientRow = { key: string; name: string };
type ClientList = { at: string; rows: ClientRow[] };

const clientLists = new Map<string, ClientList>();
let clientListFile: string | null = null;

const listKey = (kind: Kind, contactType: string | undefined) => `${kind}|${contactType ?? "all"}`;

export const clientListFileFor = (stateFile: string) => `${stateFile.replace(/\.json$/i, "")}-clients.json`;

// Where to keep the cached client lists (null: memory only). Loads what's there.
export function setClientListFile(file: string | null) {
  clientListFile = file;
  clientLists.clear();
  if (!file) return;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, ClientList>;
    for (const [k, v] of Object.entries(raw)) if (v && typeof v.at === "string" && Array.isArray(v.rows)) clientLists.set(k, v);
  } catch { /* none yet */ }
}

function saveClientLists() {
  if (!clientListFile) return;
  try { fs.writeFileSync(clientListFile, JSON.stringify(Object.fromEntries(clientLists))); }
  catch (e) { console.log(JSON.stringify({ uploadWatch: "client list not saved", error: (e as Error).message })); }
}

export function clearClientListCache() { clientLists.clear(); saveClientLists(); }

// Contacts or Organizations of this contact type (undefined: all), from the cache
// when it's under 24 hours old.
export async function clientsFor(kind: Kind, contactType: string | undefined, opts: { refresh?: boolean; now?: Date } = {}): Promise<{ rows: ClientRow[]; at: string; cached: boolean }> {
  const now = opts.now ?? new Date();
  const key = listKey(kind, contactType);
  const hit = clientLists.get(key);
  if (!opts.refresh && hit && now.getTime() - Date.parse(hit.at) < CLIENT_LIST_TTL_MS) return { ...hit, cached: true };
  const k = KINDS[kind];
  const rows = (await everyClient(k.path, contactType ? `ContactType eq ${odataString(contactType)}` : undefined))
    .map(c => ({ key: String(c[k.key] ?? ""), name: String(c.FullName ?? c[k.key] ?? "") }))
    .filter(r => r.key);
  const list = { at: now.toISOString(), rows };
  clientLists.set(key, list);
  saveClientLists();
  return { ...list, cached: false };
}

export async function scanUploads(o: ScanOptions): Promise<ScanResult> {
  const result: ScanResult = { scanned: {}, uploads: [], errors: [] };
  for (const kind of o.kinds ?? ["Contact", "Organization"]) {
    const clients = (await clientsFor(kind, o.contactType, { refresh: o.refreshClients, now: o.now })).rows;
    result.scanned[kind] = clients.length;
    await mapLimit(clients, CONCURRENCY, async (c) => {
      const entityKey = c.key;
      try {
        for (const f of await filesSince(kind, entityKey, o.since, !!o.includeWorkItemFiles)) {
          result.uploads.push({
            kind, entityKey, entityName: c.name || entityKey,
            fileKey: String(f.FileContextKey), fileName: String(f.FileName ?? ""),
            fileSize: typeof f.FileSize === "number" ? f.FileSize : null,
            mimeType: typeof f.MimeType === "string" ? f.MimeType : null,
            source: typeof f.Source === "string" ? f.Source : null,
            dateCreated: String(f.DateCreated),
          });
        }
      } catch (e) {
        result.errors.push({ kind, entityKey, error: e instanceof Error ? e.message : String(e) });
      }
    });
  }
  result.uploads.sort((a, b) => a.dateCreated.localeCompare(b.dateCreated));
  return result;
}

// ── Email (Microsoft Graph, app-only) ────────────────────────────────────────

export type MailConfig = { tenantId: string; clientId: string; clientSecret: string; from: string; to: string[] };

export async function sendMail(cfg: MailConfig, subject: string, html: string): Promise<void> {
  const tokenRes = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenantId)}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }),
  });
  const token = (await tokenRes.json().catch(() => ({}))) as { access_token?: string; error_description?: string };
  if (!tokenRes.ok || !token.access_token) throw new Error(`Graph token request failed (${tokenRes.status}): ${token.error_description ?? "no access_token"}`);
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(cfg.from)}/sendMail`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
    body: JSON.stringify({
      message: { subject, body: { contentType: "HTML", content: html }, toRecipients: cfg.to.map(address => ({ emailAddress: { address } })) },
      saveToSentItems: true,
    }),
  });
  if (!res.ok) throw new Error(`Graph sendMail failed (${res.status}): ${await res.text()}`);
}

const esc = (s: string) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]!));

const size = (n: number | null) => n === null ? "" : n >= 1_048_576 ? `${(n / 1_048_576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

const sydney = (iso: string) => new Date(iso).toLocaleString("en-AU", { timeZone: "Australia/Sydney", day: "2-digit", month: "short", hour: "numeric", minute: "2-digit" });

// links: URL templates with {key}, e.g. KARBON_CONTACT_URL. Missing → no link.
export function alertEmail(uploads: Upload[], links: Partial<Record<Kind, string>> = {}): { subject: string; html: string } {
  const byClient = new Map<string, Upload[]>();
  for (const u of uploads) byClient.set(`${u.kind}:${u.entityKey}`, [...(byClient.get(`${u.kind}:${u.entityKey}`) ?? []), u]);
  const names = [...byClient.values()].map(us => us[0].entityName);
  const subject = `Client portal: ${uploads.length} new file${uploads.length === 1 ? "" : "s"} from ${names.length === 1 ? names[0] : `${names.length} clients`}`;
  const rows = [...byClient.values()].map(us => {
    const u0 = us[0];
    const tpl = links[u0.kind];
    const name = tpl ? `<a href="${esc(tpl.replace("{key}", encodeURIComponent(u0.entityKey)))}">${esc(u0.entityName)}</a>` : esc(u0.entityName);
    const files = us.map(u => `<li>${esc(u.fileName)} <span style="color:#666">(${size(u.fileSize)}, ${sydney(u.dateCreated)})</span></li>`).join("");
    return `<p><b>${name}</b> <span style="color:#666">${u0.kind}</span></p><ul>${files}</ul>`;
  }).join("");
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px">
<p>These files appeared in Karbon client portals since the last check. Open the client's Documents in Karbon to file them.</p>
${rows}
<p style="color:#666;font-size:12px">Karbon doesn't say who uploaded a file, so a file a staff member shared to the portal can also appear here. Uploads made through requests aren't included: Karbon notifies those already.</p>
</div>`;
  return { subject, html };
}

// ── Watcher ──────────────────────────────────────────────────────────────────

// watermark: scans look for files created after this (less OVERLAP_MS, in case a
// file lands mid-scan). alerted: file keys already emailed, kept ALERTED_TTL_MS so
// the overlap never emails a file twice.
export type WatchState = { watermark: string; alerted: Record<string, string> };

const OVERLAP_MS = 15 * 60 * 1000;
const ALERTED_TTL_MS = 3 * 24 * 60 * 60 * 1000;

export type WatchConfig = {
  stateFile: string;
  intervalMinutes: number;
  initialLookbackMinutes: number;
  contactType?: string; // undefined: every contact type
  days: number[]; // Sydney weekdays to run on, 0 = Sunday
  hours: { from: number; to: number }; // Sydney hours to run in, inclusive (7-19: 7:00 to 19:59)
  mail: MailConfig;
  links: Partial<Record<Kind, string>>;
};

export const MIN_INTERVAL_MINUTES = 60;
// Ticks are every 5 minutes, so allow a little slack when deciding a run is due.
const TICK_MS = 5 * 60_000;
const DUE_SLACK_MS = 2.5 * 60_000;

export function readState(file: string): WatchState | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as WatchState; } catch { return null; }
}

function writeState(file: string, state: WatchState) {
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
}

export type RunDeps = { scan?: typeof scanUploads; send?: typeof sendMail; now?: () => Date };

// One pass. The watermark only moves after the email has gone (or there was
// nothing to send), so a failed send is retried on the next pass.
export async function runUploadWatch(cfg: WatchConfig, deps: RunDeps = {}): Promise<{ newUploads: Upload[]; emailed: boolean; errors: number }> {
  return withKarbonSource("upload-watch", async () => {
    const now = (deps.now ?? (() => new Date()))();
    const state = readState(cfg.stateFile) ?? { watermark: new Date(now.getTime() - cfg.initialLookbackMinutes * 60_000).toISOString(), alerted: {} };
    const since = new Date(new Date(state.watermark).getTime() - OVERLAP_MS);
    const scan = await (deps.scan ?? scanUploads)({ since, contactType: cfg.contactType, now });
    const newUploads = scan.uploads.filter(u => !state.alerted[u.fileKey]);
    let emailed = false;
    if (newUploads.length) {
      const { subject, html } = alertEmail(newUploads, cfg.links);
      await (deps.send ?? sendMail)(cfg.mail, subject, html);
      emailed = true;
    }
    for (const u of newUploads) state.alerted[u.fileKey] = u.dateCreated;
    for (const [k, d] of Object.entries(state.alerted)) if (now.getTime() - new Date(d).getTime() > ALERTED_TTL_MS) delete state.alerted[k];
    state.watermark = now.toISOString();
    writeState(cfg.stateFile, state);
    console.log(JSON.stringify({ uploadWatch: "run", at: now.toISOString(), since: since.toISOString(), contactType: cfg.contactType ?? "all", scanned: scan.scanned, found: scan.uploads.length, new: newUploads.length, emailed, errors: scan.errors.length }));
    if (scan.errors.length) console.log(JSON.stringify({ uploadWatch: "errors", sample: scan.errors.slice(0, 5) }));
    return { newUploads, emailed, errors: scan.errors.length };
  });
}

// ── Schedule ─────────────────────────────────────────────────────────────────

const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

// "Mon-Fri", "Mon,Wed,Fri", "Sat-Sun", "all". Ranges may wrap (Fri-Mon).
export function parseDays(spec: string | undefined): number[] {
  const s = (spec ?? "").trim().toLowerCase();
  if (!s) return [1, 2, 3, 4, 5];
  if (s === "all" || s === "*") return [0, 1, 2, 3, 4, 5, 6];
  const idx = (name: string) => DAY_NAMES.indexOf(name.trim().slice(0, 3));
  const out = new Set<number>();
  for (const part of s.split(",")) {
    const [a, b] = part.split("-").map(idx);
    if (a < 0 || (b !== undefined && b < 0)) throw new Error(`UPLOAD_WATCH_DAYS: can't read '${part.trim()}' (use e.g. Mon-Fri or Mon,Wed,Fri)`);
    if (b === undefined) { out.add(a); continue; }
    for (let d = a; ; d = (d + 1) % 7) { out.add(d); if (d === b) break; }
  }
  return [...out].sort();
}

// "7-19": runs may start from 7:00 to 19:59 Sydney time. "all" or "0-23": any hour.
export function parseHours(spec: string | undefined): { from: number; to: number } {
  const s = (spec ?? "").trim().toLowerCase();
  if (!s) return { from: 7, to: 19 };
  if (s === "all" || s === "*") return { from: 0, to: 23 };
  const m = s.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
  if (!m || Number(m[1]) > 23 || Number(m[2]) > 23 || Number(m[1]) > Number(m[2])) throw new Error(`UPLOAD_WATCH_HOURS: can't read '${spec}' (use e.g. 7-19)`);
  return { from: Number(m[1]), to: Number(m[2]) };
}

const sydneyParts = new Intl.DateTimeFormat("en-US", { timeZone: "Australia/Sydney", weekday: "short", hour: "2-digit", hourCycle: "h23" });

export function sydneyDayHour(d: Date): { day: number; hour: number } {
  const parts = sydneyParts.formatToParts(d);
  const wd = parts.find(p => p.type === "weekday")?.value.toLowerCase() ?? "";
  const hour = Number(parts.find(p => p.type === "hour")?.value ?? 0) % 24;
  return { day: DAY_NAMES.indexOf(wd.slice(0, 3)), hour };
}

export function inWindow(cfg: Pick<WatchConfig, "days" | "hours">, now: Date): boolean {
  const { day, hour } = sydneyDayHour(now);
  return cfg.days.includes(day) && hour >= cfg.hours.from && hour <= cfg.hours.to;
}

// Due when inside the window and at least intervalMinutes since the last run.
// lastRun comes from the state file's watermark (or a failed attempt this
// process made), so a redeploy doesn't trigger an extra scan.
export function runIsDue(cfg: Pick<WatchConfig, "days" | "hours" | "intervalMinutes">, lastRun: number | null, now: Date): boolean {
  if (!inWindow(cfg, now)) return false;
  return lastRun === null || now.getTime() - lastRun >= cfg.intervalMinutes * 60_000 - DUE_SLACK_MS;
}

export function watchConfigFromEnv(env: NodeJS.ProcessEnv = process.env): WatchConfig | null {
  if (env.UPLOAD_WATCH_ENABLED !== "true") return null;
  const missing = ["GRAPH_TENANT_ID", "GRAPH_CLIENT_ID", "GRAPH_CLIENT_SECRET", "UPLOAD_ALERT_FROM"].filter(k => !env[k]);
  if (missing.length) {
    console.log(`Upload watch not started: missing ${missing.join(", ")}`);
    return null;
  }
  let days: number[], hours: { from: number; to: number };
  try {
    days = parseDays(env.UPLOAD_WATCH_DAYS);
    hours = parseHours(env.UPLOAD_WATCH_HOURS);
  } catch (e) {
    console.log(`Upload watch not started: ${(e as Error).message}`);
    return null;
  }
  const ct = (env.UPLOAD_WATCH_CONTACT_TYPE ?? "").trim();
  return {
    stateFile: env.UPLOAD_WATCH_STATE_FILE || "./upload-watch-state.json",
    intervalMinutes: Math.max(MIN_INTERVAL_MINUTES, Number(env.UPLOAD_WATCH_INTERVAL_MINUTES) || MIN_INTERVAL_MINUTES),
    initialLookbackMinutes: Number(env.UPLOAD_WATCH_INITIAL_LOOKBACK_MINUTES) || 60,
    contactType: defaultContactType(ct),
    days, hours,
    mail: {
      tenantId: env.GRAPH_TENANT_ID!, clientId: env.GRAPH_CLIENT_ID!, clientSecret: env.GRAPH_CLIENT_SECRET!,
      from: env.UPLOAD_ALERT_FROM!,
      to: (env.UPLOAD_ALERT_TO || "info@dreamaccounting.com.au").split(",").map(s => s.trim()).filter(Boolean),
    },
    links: { Contact: env.KARBON_CONTACT_URL || undefined, Organization: env.KARBON_ORGANIZATION_URL || undefined },
  };
}

// '' → 'Client' (the default); 'all' → undefined (every contact type).
function defaultContactType(v: string | undefined): string | undefined {
  const s = (v ?? "").trim();
  if (!s) return "Client";
  return s.toLowerCase() === "all" ? undefined : s;
}

export function startUploadWatch(cfg: WatchConfig) {
  setClientListFile(clientListFileFor(cfg.stateFile));
  let running = false;
  let lastAttempt: number | null = null;
  const tick = async () => {
    if (running) return;
    const now = new Date();
    const st = readState(cfg.stateFile);
    const fromState = st ? Date.parse(st.watermark) : NaN;
    const lastRun = Math.max(lastAttempt ?? -Infinity, Number.isFinite(fromState) ? fromState : -Infinity);
    if (!runIsDue(cfg, Number.isFinite(lastRun) ? lastRun : null, now)) return;
    running = true;
    lastAttempt = now.getTime();
    try { await runUploadWatch(cfg); } catch (e) { console.log(JSON.stringify({ uploadWatch: "failed", error: e instanceof Error ? e.message : String(e) })); }
    finally { running = false; }
  };
  const dayList = cfg.days.map(d => DAY_NAMES[d]).join(",");
  console.log(`Upload watch every ${cfg.intervalMinutes} min, ${dayList} ${cfg.hours.from}:00–${cfg.hours.to}:59 Sydney, contact type ${cfg.contactType ?? "all"} → ${cfg.mail.to.join(", ")}`);
  setTimeout(tick, 60_000);
  setInterval(tick, TICK_MS);
}

// ── Tool ─────────────────────────────────────────────────────────────────────

export function registerUploadWatchTools(s: McpServer) {
  s.tool("list_recent_client_uploads", "Files clients can see (IsShared) that appeared on Contacts/Organizations in the last N hours: what the portal upload watch emails about. Read-only, sends nothing. One Karbon call per client, so it takes a few minutes. By default only contact type 'Client' (UPLOAD_WATCH_CONTACT_TYPE); pass contactType 'all' for everyone. The client list is cached for 24 hours. includeWorkItemFiles adds files attached through requests/work items.", {
    sinceHours: z.number().min(0.25).max(24 * 31).optional().default(24),
    include: z.array(z.enum(["Contact", "Organization"])).optional().default(["Contact", "Organization"]),
    contactType: z.string().optional().describe("Only clients of this contact type. Default: the watch's setting (Client). 'all' for every contact type."),
    includeWorkItemFiles: z.boolean().optional().default(false),
    refreshClientList: z.boolean().optional().default(false).describe("Re-read the client list from Karbon instead of the 24-hour cache."),
  }, async (a) => {
    const since = new Date(Date.now() - a.sinceHours * 3_600_000);
    const contactType = defaultContactType(a.contactType ?? process.env.UPLOAD_WATCH_CONTACT_TYPE);
    const r = await scanUploads({ since, kinds: [...new Set(a.include)], contactType, includeWorkItemFiles: a.includeWorkItemFiles, refreshClients: a.refreshClientList });
    return text({ since: since.toISOString(), contactType: contactType ?? "all", scanned: r.scanned, found: r.uploads.length, uploads: r.uploads, ...(r.errors.length ? { errors: r.errors.slice(0, 20), errorCount: r.errors.length } : {}) });
  });
}
