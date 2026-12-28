/**
 * Google modules over HTTP through createApp(): OAuth account management
 * (server/googleAuth.ts), Drive (server/googleDrive.ts), Sheets backup
 * (server/googleSheets.ts) and their routes (server/routes/google.ts).
 *
 * Nothing reaches the network. Google API calls go to a fake transport
 * (google.options({ adapter }), which every googleapis client uses); the two
 * OAuth calls that use their own transport (code exchange, token refresh) are
 * replaced on the OAuth2 client prototype; and any other outbound HTTP(S)
 * request or fetch to a non-loopback host is refused and fails the run.
 *
 * The OAuth client id/secret and tokens are made-up per-run values.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { google } from "googleapis";
import { useRouteHarness } from "./support/routeHarness";

// --- Network guard ----------------------------------------------------------
const blocked: string[] = [];
const isLoopback = (host: string) => /^(127\.|localhost$|\[?::1\]?$)/.test(host);
for (const mod of [http, https] as any[]) {
  for (const fn of ["request", "get"]) {
    const real = mod[fn];
    mod[fn] = function (...args: any[]) {
      const a = args[0];
      const host = typeof a === "string" || a instanceof URL ? new URL(String(a)).hostname : String(a?.hostname || a?.host || "");
      if (!isLoopback(host)) {
        blocked.push(`${fn} ${host}`);
        throw new Error(`test network guard: refused ${host}`);
      }
      return real.apply(this, args);
    };
  }
}
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init?: any) => {
  const host = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url).hostname;
  if (!isLoopback(host)) {
    blocked.push(`fetch ${host}`);
    throw new Error(`test network guard: refused ${host}`);
  }
  return realFetch(input, init);
}) as typeof fetch;

// --- Fake Google ------------------------------------------------------------
const run = randomBytes(6).toString("hex");
const CLIENT_ID = `test-${run}.apps.googleusercontent.com`;
const tok = (label: string) => `fake-${label}-${run}`;
interface ApiCall { method: string; url: string; auth: string; body: any }
const apiCalls: ApiCall[] = [];
let driveFiles: Array<{ id: string; name: string; webViewLink?: string; size?: string; modifiedTime?: string }> = [];
let failApi: RegExp | null = null;
let profile = { id: `g-${run}`, email: `pilot-${run}@example.test`, name: "Test Pilot" };

google.options({
  adapter: async (opts: any) => {
    const url = new URL(opts.url);
    const method = String(opts.method || "GET").toUpperCase();
    const headers = opts.headers || {};
    const auth = String(headers.Authorization || headers.authorization || "");
    const body = typeof opts.data === "string" ? safeJson(opts.data) : opts.data && typeof opts.data.pipe !== "function" ? opts.data : null;
    apiCalls.push({ method, url: url.href, auth, body });
    const reply = (status: number, data: unknown) => ({ config: opts, data, headers: {}, status, statusText: status < 300 ? "OK" : "Error", request: { responseURL: opts.url } });
    if (failApi?.test(`${method} ${url.pathname}`)) {
      const err: any = new Error(`fake Google: ${method} ${url.pathname} failed`);
      err.response = reply(500, { error: { message: "backend error" } });
      throw err;
    }
    const p = url.pathname;
    if (p === "/oauth2/v2/userinfo") return reply(200, profile);
    if (p === "/drive/v3/about") return reply(200, { user: { emailAddress: profile.email } });
    if (p === "/drive/v3/files" && method === "GET") {
      const q = url.searchParams.get("q") || "";
      if (q.includes("MOUSE_GCS_Footage")) return reply(200, { files: [{ id: "folder-1", name: "MOUSE_GCS_Footage" }] });
      if (q.includes("M.O.U.S.E GCS Backup")) return reply(200, { files: [{ id: `sheet-${run}`, name: "M.O.U.S.E GCS Backup" }] });
      if (q.includes("'folder-1' in parents")) return reply(200, { files: driveFiles });
      return reply(200, { files: [] });
    }
    if ((p === "/drive/v3/files" || p === "/upload/drive/v3/files") && method === "POST") {
      const id = `file-${apiCalls.length}`;
      driveFiles.unshift({ id, name: "uploaded", webViewLink: `https://drive.example.test/${id}` });
      return reply(200, { id, webViewLink: `https://drive.example.test/${id}` });
    }
    const del = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
    if (del && method === "DELETE") {
      const before = driveFiles.length;
      driveFiles = driveFiles.filter((f) => f.id !== decodeURIComponent(del[1]));
      if (driveFiles.length === before) {
        const err: any = new Error("File not found");
        err.response = reply(404, { error: { message: "File not found" } });
        throw err;
      }
      return reply(204, "");
    }
    if (p.startsWith("/v4/spreadsheets")) return reply(200, {});
    return reply(404, { error: `fake Google: no route for ${method} ${p}` });
  },
} as any);
function safeJson(s: string) {
  try { return JSON.parse(s); } catch { return s; }
}

// The code exchange and refresh use the OAuth client's own transport.
const OAuth2 = (google.auth as any).OAuth2;
let nextTokens: Record<string, unknown> = {};
const exchanged: string[] = [];
OAuth2.prototype.getToken = async function (code: string) {
  exchanged.push(code);
  if (code !== "good-code") throw new Error("invalid_grant");
  return { tokens: { ...nextTokens }, res: null };
};
// Both explicit refreshes and the client's own refresh of an expired token end here.
let refreshCount = 0;
OAuth2.prototype.refreshTokenNoCache = async function (refreshToken: string) {
  refreshCount++;
  if (!String(refreshToken || "").startsWith("fake-refresh")) throw new Error("invalid_grant");
  return { tokens: { access_token: tok("refreshed"), refresh_token: refreshToken, expiry_date: Date.now() + 3600_000 }, res: null };
};

delete process.env.REPLIT_CONNECTORS_HOSTNAME;
delete process.env.ADMIN_API_KEY;
const h = useRouteHarness({
  GOOGLE_CLIENT_ID: CLIENT_ID,
  GOOGLE_CLIENT_SECRET: `secret-${randomBytes(12).toString("hex")}`,
  GOOGLE_AUTH_ENCRYPTION_KEY: randomBytes(24).toString("hex"),
});


const ROUTES: Array<[string, string, unknown?]> = [
  ["GET", "/api/google/status"],
  ["GET", "/api/google/auth-url"],
  ["GET", "/api/google/accounts"],
  ["POST", "/api/google/switch", { accountId: "x" }],
  ["DELETE", "/api/google/accounts/x"],
  ["GET", "/api/google/configured"],
  ["GET", "/api/drive/status"],
  ["GET", "/api/drive/files"],
  ["POST", "/api/drive/upload", { fileName: "a.txt", data: "aGk=" }],
  ["DELETE", "/api/drive/files/x"],
  ["POST", "/api/backup/google-sheets", {}],
  ["GET", "/api/backup/google-sheets/status"],
  ["POST", "/api/backup/gui-config", { theme: "dark" }],
  ["GET", "/api/integrations/verify"],
];

/** Signs a Google account in through the real callback route; returns the Location header. */
async function connectAccount(code = "good-code"): Promise<{ status: number; location: string }> {
  const url = await h.call("GET", "/api/google/auth-url", { role: "admin" });
  assert.equal(url.status, 200, url.text);
  const r = await fetch(`${h.base}/api/google/callback?code=${encodeURIComponent(code)}&state=${url.json.state}`, { redirect: "manual" });
  return { status: r.status, location: r.headers.get("location") || "" };
}

test("every Google route needs a session, and a viewer may use none of them", async () => {
  const before = apiCalls.length;
  for (const [method, p, body] of ROUTES) {
    assert.equal((await h.call(method, p, { body })).status, 401, `${method} ${p} without a session`);
    const viewer = await h.call(method, p, { role: "viewer", body });
    assert.equal(viewer.status, 403, `${method} ${p} as viewer: ${viewer.text}`);
    assert.match(viewer.json.error, /system_settings/);
  }
  assert.equal(apiCalls.length, before, "nothing reached Google");
});

test("with no account connected, nothing is sent to Google and the routes say so", async () => {
  const before = apiCalls.length;
  const status = await h.call("GET", "/api/google/status", { role: "operator" });
  assert.equal(status.status, 200);
  assert.deepEqual({ mode: status.json.mode, connected: status.json.connected, accounts: status.json.accounts }, { mode: "standalone", connected: false, accounts: [] });
  assert.deepEqual((await h.call("GET", "/api/google/configured", { role: "operator" })).json, { configured: true });

  const drive = await h.call("GET", "/api/drive/status", { role: "operator" });
  assert.equal(drive.json.connected, false);
  assert.match(drive.json.error, /No Google account connected/);
  const files = await h.call("GET", "/api/drive/files", { role: "operator" });
  assert.equal(files.json.success, false);
  const backup = await h.call("POST", "/api/backup/google-sheets", { role: "operator", body: {} });
  assert.equal(backup.status, 500);
  assert.match(backup.json.message, /No Google account connected/);
  const sheet = await h.call("GET", "/api/backup/google-sheets/status", { role: "operator" });
  assert.equal(sheet.json.connected, false);
  assert.equal(apiCalls.length, before);
});

test("OAuth callback: the state must be one this server issued, unexpired and unused", async () => {
  const noCode = await fetch(`${h.base}/api/google/callback?state=abc`, { redirect: "manual" });
  assert.equal(noCode.status, 400);
  const noState = await fetch(`${h.base}/api/google/callback?code=good-code`, { redirect: "manual" });
  assert.equal(noState.status, 400);
  const forged = await fetch(`${h.base}/api/google/callback?code=good-code&state=${randomBytes(16).toString("hex")}`, { redirect: "manual" });
  assert.equal(forged.status, 400);
  assert.match(await forged.text(), /Invalid or expired OAuth state/);

  // An issued state older than 10 minutes is refused.
  const issued = await h.call("GET", "/api/google/auth-url", { role: "operator" });
  const { oauthStateStore } = await import("../../server/routes/shared");
  oauthStateStore.get(issued.json.state)!.createdAt -= 11 * 60 * 1000;
  const stale = await fetch(`${h.base}/api/google/callback?code=good-code&state=${issued.json.state}`, { redirect: "manual" });
  assert.equal(stale.status, 400);

  // A failed code exchange reports the error and burns the state.
  const url = await h.call("GET", "/api/google/auth-url", { role: "operator" });
  const bad = await fetch(`${h.base}/api/google/callback?code=bad-code&state=${url.json.state}`, { redirect: "manual" });
  assert.equal(bad.status, 302);
  assert.match(bad.headers.get("location") || "", /^\/\?google_auth=error&message=invalid_grant$/);
  const replay = await fetch(`${h.base}/api/google/callback?code=good-code&state=${url.json.state}`, { redirect: "manual" });
  assert.equal(replay.status, 400, "a state works once");
  assert.ok(!exchanged.includes("good-code"), "no forged, stale or replayed state reached the code exchange");
  assert.equal((await h.call("GET", "/api/google/accounts", { role: "admin" })).json.length, 0);
});

test("auth-url asks Google for offline access to app files and sheets only", async () => {
  const r = await h.call("GET", "/api/google/auth-url", { role: "operator" });
  assert.equal(r.status, 200, r.text);
  const u = new URL(r.json.url);
  assert.equal(u.hostname, "accounts.google.com");
  assert.equal(u.searchParams.get("client_id"), CLIENT_ID);
  assert.equal(u.searchParams.get("state"), r.json.state);
  assert.equal(u.searchParams.get("access_type"), "offline");
  const scopes = (u.searchParams.get("scope") || "").split(" ").sort();
  assert.deepEqual(scopes, [
    "https://www.googleapis.com/auth/drive.file",
    "https://www.googleapis.com/auth/spreadsheets",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
  ]);
  assert.match(r.json.state, /^[0-9a-f]{32}$/);
});

test("connecting an account stores its tokens encrypted and never returns them", async () => {
  nextTokens = { access_token: tok("access"), refresh_token: tok("refresh"), expiry_date: Date.now() + 3600_000 };
  const r = await connectAccount();
  assert.equal(r.status, 302);
  assert.equal(r.location, "/?google_auth=success");

  const accounts = await h.call("GET", "/api/google/accounts", { role: "operator" });
  assert.equal(accounts.json.length, 1);
  assert.equal(accounts.json[0].email, profile.email);
  assert.equal(accounts.json[0].accessToken, "");
  assert.equal(accounts.json[0].refreshToken, undefined);
  assert.ok(!accounts.text.includes(tok("access")) && !accounts.text.includes(tok("refresh")));

  const file = path.join(h.dataDir, "google_auth.json");
  assert.ok(existsSync(file));
  const raw = readFileSync(file, "utf-8");
  assert.ok(!raw.includes(tok("access")) && !raw.includes(tok("refresh")), "tokens are not stored in plain text");
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);

  const status = await h.call("GET", "/api/google/status", { role: "operator" });
  assert.equal(status.json.connected, true);
  assert.equal(status.json.email, profile.email);
  assert.equal(status.json.error, undefined);
});

test("Drive: status, listing, upload and delete use the connected account's token", async () => {
  driveFiles = [{ id: "f1", name: "flight1.mp4", webViewLink: "https://drive.example.test/f1", size: "10", modifiedTime: "2026-12-01T00:00:00Z" }];
  const before = apiCalls.length;
  const status = await h.call("GET", "/api/drive/status", { role: "operator" });
  assert.deepEqual(status.json, { connected: true, email: profile.email });
  assert.equal(apiCalls[before].auth, `Bearer ${tok("access")}`);

  const list = await h.call("GET", "/api/drive/files", { role: "operator" });
  assert.equal(list.json.success, true);
  assert.deepEqual(list.json.files.map((f: any) => f.id), ["f1"]);

  const missing = await h.call("POST", "/api/drive/upload", { role: "operator", body: { fileName: "x.txt" } });
  assert.equal(missing.status, 400);
  // A recording longer than a few seconds is over the 2 MB general body limit.
  const clip = { fileName: "clip.webm", mimeType: "video/webm", data: Buffer.alloc(3 * 1024 * 1024, 7).toString("base64") };
  const anonymous = await h.call("POST", "/api/drive/upload", { body: clip });
  assert.equal(anonymous.status, 401, "a large body is refused before it is read");
  const big = await h.call("POST", "/api/drive/upload", { role: "operator", body: clip });
  assert.equal(big.status, 200, big.text);
  const up = await h.call("POST", "/api/drive/upload", { role: "operator", body: { fileName: "note.txt", mimeType: "text/plain", data: Buffer.from("hello").toString("base64") } });
  assert.equal(up.status, 200, up.text);
  assert.equal(up.json.provider, "google-drive", "Firebase is not configured, so Drive is the fallback");
  assert.equal(up.json.success, true);
  assert.ok(apiCalls.some((c) => c.method === "POST" && c.url.includes("/upload/drive/v3/files")));

  const del = await h.call("DELETE", `/api/drive/files/${up.json.fileId}`, { role: "operator" });
  assert.deepEqual(del.json, { success: true });
  const gone = await h.call("DELETE", "/api/drive/files/nope", { role: "operator" });
  assert.equal(gone.json.success, false);
  assert.ok(apiCalls.slice(before).every((c) => c.auth === `Bearer ${tok("access")}`), "every call carries the account's token");
});

test("a Drive upload that fails is kept locally and queued for the backlog sync", async () => {
  failApi = /^POST \/upload\/drive\/v3\/files$/;
  try {
    const up = await h.call("POST", "/api/drive/upload", { role: "operator", body: { fileName: "clip.mp4", mimeType: "video/mp4", data: Buffer.from("x").toString("base64") } });
    assert.equal(up.status, 200, up.text);
    assert.equal(up.json.provider, "local-backlog");
    assert.equal(up.json.pending, true);
    assert.ok(up.json.mediaAssetId, "a media record is created");
    const backlog = await h.call("GET", "/api/backlog", { role: "admin" });
    assert.equal(backlog.status, 200, backlog.text);
    const items = Array.isArray(backlog.json) ? backlog.json : backlog.json.items ?? backlog.json.backlog ?? [];
    assert.ok(items.some((b: any) => b.dataType === "media" && b.data?.mediaAssetId === up.json.mediaAssetId), "queued for retry");
  } finally {
    failApi = null;
  }
});

test("Sheets backup writes missions and GUI config to the backup spreadsheet", async () => {
  const mission = await h.call("POST", "/api/missions", { role: "operator", body: { name: "Survey", homeLatitude: 29.7, homeLongitude: -95.4 } });
  assert.equal(mission.status, 200, mission.text);
  const before = apiCalls.length;
  const backup = await h.call("POST", "/api/backup/google-sheets", { role: "operator", body: {} });
  assert.equal(backup.status, 200, backup.text);
  assert.equal(backup.json.success, true);
  assert.match(backup.json.spreadsheetUrl, new RegExp(`sheet-${run}`));
  assert.ok(backup.json.syncedTables.includes("Missions"), JSON.stringify(backup.json.syncedTables));
  const missionsWrite = apiCalls.slice(before).find((c) => c.method === "PUT" && decodeURIComponent(c.url).includes("Missions!A2"));
  assert.ok(missionsWrite, "the missions range was written");
  assert.equal(missionsWrite!.body?.values?.[0]?.[1], "Survey");
  const sheetCalls = apiCalls.slice(before).filter((c) => c.url.includes("sheets.googleapis.com"));
  assert.ok(sheetCalls.length > 0);
  assert.ok(sheetCalls.every((c) => c.url.includes(`/v4/spreadsheets/sheet-${run}/`)), "writes go to the found spreadsheet only");

  const gui = await h.call("POST", "/api/backup/gui-config", { role: "operator", body: { tabs: [], panels: [], widgets: [], theme: "dark" } });
  assert.equal(gui.status, 200, gui.text);
  assert.deepEqual(gui.json.syncedTables, ["GUIConfig"]);

  const status = await h.call("GET", "/api/backup/google-sheets/status", { role: "operator" });
  assert.equal(status.json.connected, true);

  failApi = /^PUT \/v4\/spreadsheets/;
  try {
    const failed = await h.call("POST", "/api/backup/google-sheets", { role: "operator", body: {} });
    assert.equal(failed.status, 500);
    assert.equal(failed.json.error, "Failed to backup to Google Sheets");
  } finally {
    failApi = null;
  }
});

test("an expired access token is refreshed before use; without a refresh token the session has expired", async () => {
  profile = { ...profile, id: `g2-${run}`, email: `second-${run}@example.test` };
  nextTokens = { access_token: tok("stale"), refresh_token: tok("refresh2"), expiry_date: Date.now() - 1000 };
  assert.equal((await connectAccount()).location, "/?google_auth=success");
  const accounts = (await h.call("GET", "/api/google/accounts", { role: "admin" })).json;
  assert.equal(accounts.length, 2);
  const second = accounts.find((a: any) => a.email === profile.email);
  const sw = await h.call("POST", "/api/google/switch", { role: "admin", body: { accountId: second.id } });
  assert.deepEqual(sw.json, { success: true });

  const before = apiCalls.length;
  const refreshesBefore = refreshCount;
  const status = await h.call("GET", "/api/drive/status", { role: "operator" });
  assert.equal(status.json.connected, true, status.text);
  assert.equal(refreshCount, refreshesBefore + 1);
  assert.equal(apiCalls[before].auth, `Bearer ${tok("refreshed")}`, "the stale token is not sent");

  // A third account signed in without a refresh token, whose token then expires
  // (the stored expiry is moved into the past: Google cannot be asked for a
  // profile with an expired token, so it must expire after sign-in).
  profile = { ...profile, id: `g3-${run}`, email: `third-${run}@example.test` };
  nextTokens = { access_token: tok("dead"), expiry_date: Date.now() + 3600_000 };
  assert.equal((await connectAccount()).location, "/?google_auth=success");
  const third = (await h.call("GET", "/api/google/accounts", { role: "admin" })).json.find((a: any) => a.email === profile.email);
  assert.deepEqual((await h.call("POST", "/api/google/switch", { role: "admin", body: { accountId: third.id } })).json, { success: true });
  const authFile = path.join(h.dataDir, "google_auth.json");
  const stored = JSON.parse(readFileSync(authFile, "utf-8"));
  stored.accounts.find((a: any) => a.id === third.id).expiresAt = Date.now() - 1000;
  writeFileSync(authFile, JSON.stringify(stored));
  const before3 = apiCalls.length;
  const dead = await h.call("GET", "/api/drive/status", { role: "operator" });
  assert.equal(dead.json.connected, false);
  assert.match(dead.json.error, /Session expired/);
  assert.equal(apiCalls.length, before3, "an expired token is not sent");
  const st = await h.call("GET", "/api/google/status", { role: "operator" });
  assert.equal(st.json.connected, false);
  assert.match(st.json.error, /Session expired/);
});

test("switching and removing accounts", async () => {
  assert.equal((await h.call("POST", "/api/google/switch", { role: "operator", body: {} })).status, 400);
  assert.equal((await h.call("POST", "/api/google/switch", { role: "operator", body: { accountId: "nobody" } })).status, 404);
  assert.equal((await h.call("DELETE", "/api/google/accounts/nobody", { role: "operator" })).status, 404);
  const accounts = (await h.call("GET", "/api/google/accounts", { role: "operator" })).json;
  for (const a of accounts) {
    const r = await h.call("DELETE", `/api/google/accounts/${encodeURIComponent(a.id)}`, { role: "operator" });
    assert.deepEqual(r.json, { success: true });
  }
  assert.deepEqual((await h.call("GET", "/api/google/accounts", { role: "operator" })).json, []);
  const status = await h.call("GET", "/api/google/status", { role: "operator" });
  assert.equal(status.json.connected, false);
});

test("the integrations check needs ADMIN_API_KEY outside development, on top of the session", async () => {
  const none = await h.call("GET", "/api/integrations/verify", { role: "admin" });
  assert.equal(none.status, 503);
  const key = randomBytes(18).toString("hex");
  process.env.ADMIN_API_KEY = key;
  const r = (auth?: string) =>
    fetch(`${h.base}/api/integrations/verify`, { headers: { "x-session-token": h.tokens.admin, ...(auth ? { authorization: auth } : {}) } });
  assert.equal((await r()).status, 401);
  assert.equal((await r(`Bearer ${key}x`)).status, 401);
  assert.equal((await r(`Basic ${key}`)).status, 401);
  const ok = await r(`Bearer ${key}`);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(typeof body.driveConnected, "boolean");
  assert.equal(typeof body.localDataFilesCount, "number");
  assert.ok(!JSON.stringify(body).includes(key));
  // The key does not replace the session.
  const noSession = await fetch(`${h.base}/api/integrations/verify`, { headers: { authorization: `Bearer ${key}` } });
  assert.equal(noSession.status, 401);
});

// Last: the guard refused nothing, so every Google call above went to the fake.
test("no request left the machine", () => {
  delete process.env.ADMIN_API_KEY;
  assert.deepEqual(blocked, []);
  assert.ok(apiCalls.length > 0, "the fake transport was used");
});
