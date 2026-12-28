import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { isAppUrl, classifyUrl } = require("../../electron/urlPolicy.cjs");

test("electron: only the shell's own origin counts as the app", () => {
  assert.equal(isAppUrl("http://127.0.0.1:5000/", 5000), true);
  assert.equal(isAppUrl("http://localhost:5000/settings", 5000), true);
  // Another local service must not get the preload's electronAPI.
  assert.equal(isAppUrl("http://127.0.0.1:8080/", 5000), false);
  assert.equal(isAppUrl("http://localhost/", 5000), false);
  assert.equal(isAppUrl("https://127.0.0.1:5000/", 5000), false);
  assert.equal(isAppUrl("http://127.0.0.1.evil.example:5000/", 5000), false);
  assert.equal(isAppUrl("http://evil.example/?u=http://127.0.0.1:5000", 5000), false);
  assert.equal(isAppUrl("not a url", 5000), false);
});

test("electron: other web URLs go to the system browser, other schemes are refused", () => {
  assert.equal(classifyUrl("http://127.0.0.1:5000/x", 5000), "app");
  assert.equal(classifyUrl("http://127.0.0.1:9999/", 5000), "external");
  assert.equal(classifyUrl("https://www.faa.gov/uas", 5000), "external");
  for (const bad of ["file:///etc/passwd", "javascript:alert(1)", "smb://host/share", "data:text/html,x", ""]) {
    assert.equal(classifyUrl(bad, 5000), "deny", bad);
  }
});
