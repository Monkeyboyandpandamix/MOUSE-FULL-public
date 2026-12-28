/**
 * TLS to the onboard follow daemon (server/services/companionTransport.ts via
 * followService.companionRequest): a local HTTPS server with a throw-away
 * self-signed certificate (openssl, key 0600 in a temp dir) stands in for the
 * companion. The bearer token is random per run and never printed.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import https from "node:https";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { X509Certificate, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { companionRequest, FollowError } from "../../server/services/followService";
import { normalizeFingerprint, parseCompanionTarget } from "../../server/services/companionTransport";
import { followActuationAllowed } from "../../server/actuationInterlock";

const ENV_KEYS = ["MOUSE_FOLLOW_COMPANION_URL", "MOUSE_FOLLOW_COMPANION_CERT_SHA256", "MOUSE_FOLLOW_COMPANION_CA", "MOUSE_FOLLOW_TOKEN"];
const saved: Record<string, string | undefined> = {};
const token = randomBytes(24).toString("hex");
let dir = "";
let haveOpenssl = true;
const certs: Record<string, { cert: string; key: string; fp: string; certPath: string }> = {};
let httpsServer: https.Server;
let plainServer: http.Server;
let httpsPort = 0;
let plainPort = 0;
let seen: Array<{ path: string; authorized: boolean }> = [];

function makeCert(name: string) {
  const keyPath = path.join(dir, `${name}-key.pem`);
  const certPath = path.join(dir, `${name}-cert.pem`);
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", keyPath, "-out", certPath, "-days", "2", "-subj", `/CN=${name}`,
    "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
  ], { stdio: "ignore" });
  const cert = readFileSync(certPath, "utf8");
  certs[name] = { cert, key: readFileSync(keyPath, "utf8"), fp: new X509Certificate(cert).fingerprint256, certPath };
  assert.equal(statSync(keyPath).mode & 0o077, 0, "test key must not be group/other readable");
}

const handler = (req: http.IncomingMessage, res: http.ServerResponse) => {
  const authorized = req.headers.authorization === `Bearer ${token}`;
  seen.push({ path: String(req.url), authorized });
  res.writeHead(authorized ? 200 : 401, { "content-type": "application/json" });
  res.end(JSON.stringify(authorized ? { success: true, running: false, status: null } : { success: false }));
};

function setEnv(v: Partial<Record<string, string>>) {
  for (const k of ENV_KEYS) delete process.env[k];
  process.env.MOUSE_FOLLOW_TOKEN = token;
  Object.assign(process.env, v);
}

before(async () => {
  for (const k of ENV_KEYS) saved[k] = process.env[k];
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
  } catch {
    haveOpenssl = false;
    return;
  }
  dir = mkdtempSync(path.join(tmpdir(), "follow-tls-"));
  makeCert("companion");
  makeCert("other");
  httpsServer = https.createServer({ key: certs.companion.key, cert: certs.companion.cert, minVersion: "TLSv1.2" }, handler);
  plainServer = http.createServer(handler);
  await new Promise<void>((r) => httpsServer.listen(0, "127.0.0.1", r));
  await new Promise<void>((r) => plainServer.listen(0, "127.0.0.1", r));
  httpsPort = (httpsServer.address() as AddressInfo).port;
  plainPort = (plainServer.address() as AddressInfo).port;
});

after(async () => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  await new Promise<void>((r) => (httpsServer ? httpsServer.close(() => r()) : r()));
  await new Promise<void>((r) => (plainServer ? plainServer.close(() => r()) : r()));
  if (dir) rmSync(dir, { recursive: true, force: true });
});

async function refused(re: RegExp, status: number) {
  await assert.rejects(companionRequest("GET", "/status"), (err: any) => {
    assert.ok(err instanceof FollowError, String(err));
    assert.equal(err.status, status);
    assert.match(err.message, re);
    return true;
  });
}

test("https with the right fingerprint: request goes through with the token", async (t) => {
  if (!haveOpenssl) return t.skip("openssl not installed");
  seen = [];
  setEnv({ MOUSE_FOLLOW_COMPANION_URL: `https://127.0.0.1:${httpsPort}`, MOUSE_FOLLOW_COMPANION_CERT_SHA256: certs.companion.fp });
  const r = await companionRequest("GET", "/status");
  assert.equal(r.status, 200);
  assert.equal(r.json.success, true);
  assert.deepEqual(seen, [{ path: "/status", authorized: true }]);
  // fingerprint without colons / lower case is the same pin
  process.env.MOUSE_FOLLOW_COMPANION_CERT_SHA256 = certs.companion.fp.replace(/:/g, "").toLowerCase();
  assert.equal((await companionRequest("POST", "/stop", {})).status, 200);
});

test("https with a wrong fingerprint is refused before the token is sent", async (t) => {
  if (!haveOpenssl) return t.skip("openssl not installed");
  seen = [];
  setEnv({ MOUSE_FOLLOW_COMPANION_URL: `https://127.0.0.1:${httpsPort}`, MOUSE_FOLLOW_COMPANION_CERT_SHA256: certs.other.fp });
  await refused(/does not match MOUSE_FOLLOW_COMPANION_CERT_SHA256/, 502);
  assert.deepEqual(seen, [], "the companion stand-in must not have received any request");
});

test("https with a CA file: trusted certificate accepted, another refused", async (t) => {
  if (!haveOpenssl) return t.skip("openssl not installed");
  seen = [];
  setEnv({ MOUSE_FOLLOW_COMPANION_URL: `https://127.0.0.1:${httpsPort}`, MOUSE_FOLLOW_COMPANION_CA: certs.companion.certPath });
  assert.equal((await companionRequest("GET", "/status")).status, 200);
  setEnv({ MOUSE_FOLLOW_COMPANION_URL: `https://127.0.0.1:${httpsPort}`, MOUSE_FOLLOW_COMPANION_CA: certs.other.certPath });
  await refused(/certificate/, 502);
  setEnv({ MOUSE_FOLLOW_COMPANION_URL: `https://127.0.0.1:${httpsPort}`, MOUSE_FOLLOW_COMPANION_CA: path.join(dir, "missing.pem") });
  await refused(/MOUSE_FOLLOW_COMPANION_CA/, 502);
  assert.equal(seen.length, 1);
});

test("https without a pin or CA is a clear configuration error", async () => {
  setEnv({ MOUSE_FOLLOW_COMPANION_URL: "https://10.0.0.2:8765" });
  await refused(/not pinned.*MOUSE_FOLLOW_COMPANION_CERT_SHA256/, 503);
  setEnv({ MOUSE_FOLLOW_COMPANION_URL: "https://10.0.0.2:8765", MOUSE_FOLLOW_COMPANION_CERT_SHA256: "abc" });
  await refused(/64 hex/, 503);
});

test("plain http is refused for any host but 127.0.0.1 / [::1]", async (t) => {
  for (const url of ["http://10.0.0.2:8765", "http://192.168.1.20:8765", "http://companion.local:8765", "http://localhost:8765", "http://127.0.0.2:8765"]) {
    setEnv({ MOUSE_FOLLOW_COMPANION_URL: url });
    await refused(/plain http/, 503);
  }
  assert.throws(() => parseCompanionTarget({ MOUSE_FOLLOW_COMPANION_URL: "ftp://10.0.0.2:21" }), /https:\/\/host:port/);
  assert.equal(parseCompanionTarget({ MOUSE_FOLLOW_COMPANION_URL: "http://[::1]:8765" }).host, "::1");
  if (!haveOpenssl) return t.skip("openssl not installed");
  seen = [];
  setEnv({ MOUSE_FOLLOW_COMPANION_URL: `http://127.0.0.1:${plainPort}` });
  assert.equal((await companionRequest("GET", "/status")).status, 200);
  assert.deepEqual(seen, [{ path: "/status", authorized: true }]);
});

test("fingerprint normalisation and the interlock's loopback rule", () => {
  const fp = "AB:".repeat(31) + "AB";
  assert.equal(normalizeFingerprint(fp), "AB".repeat(32));
  assert.equal(normalizeFingerprint("ab".repeat(32)), "AB".repeat(32));
  assert.equal(normalizeFingerprint("AB".repeat(31)), null);
  assert.equal(followActuationAllowed("companion", "", { MOUSE_FOLLOW_COMPANION_URL: "https://127.0.0.1:8765" }).allowed, true);
  assert.equal(followActuationAllowed("companion", "", { MOUSE_FOLLOW_COMPANION_URL: "https://10.0.0.2:8765" }).allowed, false);
});
