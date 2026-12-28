import test from "node:test";
import assert from "node:assert/strict";
import { redactCommand, bearerMatches } from "../../server/redact";
import { securityHeaders, SECURITY_HEADERS, fullContentSecurityPolicy, handleCspReport } from "../../server/securityHeaders";

test("AUD-SEC-005: NTRIP password redacted anywhere in a command line", () => {
  const cmd = "str2str -in ntrip://alice:S3cr3t!@caster.example:2101/MOUNT -out serial://ttyACM0:115200";
  const out = redactCommand(cmd);
  assert.equal(out.includes("S3cr3t!"), false);
  assert.ok(out.includes("ntrip://alice:****@caster.example"));
  assert.ok(out.includes("serial://ttyACM0:115200"), "non-credential parts preserved");
});

test("redactCommand handles leading URL, --password flags and empty input", () => {
  assert.equal(redactCommand("ntrip://u:p@h:1/m"), "ntrip://u:****@h:1/m");
  assert.equal(redactCommand("client --password hunter2 --host x"), "client --password **** --host x");
  assert.equal(redactCommand("client -pass=hunter2"), "client -pass=****");
  assert.equal(redactCommand(""), "");
  assert.equal(redactCommand(undefined as any), "");
  assert.equal(redactCommand("serial://ttyUSB0:57600"), "serial://ttyUSB0:57600");
});

function run(path: string, secure = false) {
  const headers: Record<string, string> = {};
  let called = false;
  securityHeaders({ path, secure } as any, { setHeader: (k: string, v: string) => (headers[k] = v) } as any, () => (called = true));
  return { headers, called };
}

test("AUD-SEC-009: baseline security headers set on every response", () => {
  const { headers, called } = run("/");
  assert.ok(called);
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) assert.equal(headers[k], v);
  assert.match(headers["Content-Security-Policy"], /frame-ancestors 'self'/);
  assert.match(headers["Content-Security-Policy"], /object-src 'none'/);
  assert.equal(headers["Strict-Transport-Security"], undefined, "no HSTS over plain HTTP");
  assert.equal(headers["Cache-Control"], undefined);
});

test("HSTS over HTTPS and no-store on API responses", () => {
  const { headers } = run("/API/drones", true);
  assert.match(headers["Strict-Transport-Security"], /max-age=31536000/);
  assert.equal(headers["Cache-Control"], "no-store");
});


test("RI-SEC5: bearer key comparison", () => {
  assert.equal(bearerMatches("Bearer s3cret-key", "s3cret-key"), true);
  assert.equal(bearerMatches("Bearer s3cret-kez", "s3cret-key"), false);
  assert.equal(bearerMatches("s3cret-key", "s3cret-key"), false);
  assert.equal(bearerMatches(undefined, "s3cret-key"), false);
  assert.equal(bearerMatches(["Bearer s3cret-key"], "s3cret-key"), false);
  assert.equal(bearerMatches("Bearer ", undefined), false, "no key configured means no access");
  assert.equal(bearerMatches("Bearer ", ""), false);
});

test("RI-SEC9: full CSP is report-only by default, enforced with CSP_ENFORCE=1, never on API responses", () => {
  const page = run("/");
  assert.match(page.headers["Content-Security-Policy-Report-Only"], /script-src 'self'/);
  assert.match(page.headers["Content-Security-Policy-Report-Only"], /report-uri \/api\/csp-report/);
  assert.match(page.headers["Content-Security-Policy"], /frame-ancestors 'self'/, "baseline still enforced");
  assert.equal(run("/api/drones").headers["Content-Security-Policy-Report-Only"], undefined);
  process.env.CSP_ENFORCE = "1";
  try {
    assert.match(run("/").headers["Content-Security-Policy"], /connect-src 'self'/);
  } finally {
    delete process.env.CSP_ENFORCE;
  }
});

test("RI-SEC9: CSP covers the inventoried origins and accepts extras", () => {
  const csp = fullContentSecurityPolicy("https://tiles.example.org");
  for (const origin of ["https://*.tile.openstreetmap.org", "wss://*.firebaseio.com", "https://api.open-meteo.com", "https://storage.googleapis.com", "https://tiles.example.org"]) {
    assert.ok(csp.includes(origin), origin);
  }
  assert.ok(!/script-src[^;]*'unsafe-eval'/.test(csp), "no unsafe-eval for scripts");
});

test("RI-SEC9: CSP report endpoint answers 204", () => {
  let status = 0;
  handleCspReport({ body: { "csp-report": { "blocked-uri": "https://evil.example", "violated-directive": "script-src" } } } as any, { status: (s: number) => ((status = s), { end: () => {} }) } as any);
  assert.equal(status, 204);
});

test("RI-SEC9b: CSP report log names the source file without its query string", () => {
  const lines: string[] = [];
  const orig = console.warn;
  console.warn = (m: string) => lines.push(m);
  try {
    handleCspReport(
      { body: { "csp-report": { "blocked-uri": "eval", "violated-directive": "script-src", "source-file": "https://app.example/assets/x.js?token=secret", "line-number": 12 } } } as any,
      { status: () => ({ end: () => {} }) } as any,
    );
  } finally {
    console.warn = orig;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /at https:\/\/app\.example\/assets\/x\.js:12$/);
  assert.doesNotMatch(lines[0], /secret/);
});
