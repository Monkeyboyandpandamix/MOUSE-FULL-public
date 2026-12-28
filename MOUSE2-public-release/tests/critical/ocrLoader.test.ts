import { test } from "node:test";
import assert from "node:assert/strict";
import { __resetOcrLoaderForTests, loadOcrEngine, TESSERACT_SRI, TESSERACT_URL } from "../../client/src/lib/ocrLoader";
import { readFileSync } from "node:fs";

function fakeDocument() {
  const appended: any[] = [];
  const doc = {
    createElement: () => {
      const el: any = { remove() { el.removed = true; } };
      return el;
    },
    head: { appendChild: (el: any) => appended.push(el) },
  };
  return { doc: doc as unknown as Document, appended };
}

test("index.html no longer loads tesseract on every page", () => {
  const html = readFileSync("client/index.html", "utf8");
  assert.doesNotMatch(html, /tesseract/i);
});

test("OCR script is pinned to an exact version with SRI and CORS", async () => {
  delete (globalThis as any).Tesseract;
  __resetOcrLoaderForTests();
  const { doc, appended } = fakeDocument();
  const p = loadOcrEngine(doc);
  assert.equal(appended.length, 1);
  const el = appended[0];
  assert.equal(el.src, TESSERACT_URL);
  assert.match(el.src, /tesseract\.js@\d+\.\d+\.\d+\//);
  assert.match(el.integrity, /^sha384-[A-Za-z0-9+/]{64}$/);
  assert.equal(el.integrity, TESSERACT_SRI);
  assert.equal(el.crossOrigin, "anonymous");
  // A second caller shares the in-flight load.
  assert.equal(loadOcrEngine(doc), p);
  (globalThis as any).Tesseract = { recognize: async () => ({ data: { text: "" } }) };
  el.onload();
  assert.ok((await p)?.recognize);
  delete (globalThis as any).Tesseract;
});

test("a failed or integrity-rejected load resolves null and can retry", async () => {
  delete (globalThis as any).Tesseract;
  __resetOcrLoaderForTests();
  const { doc, appended } = fakeDocument();
  const p = loadOcrEngine(doc);
  appended[0].onerror();
  assert.equal(await p, null);
  assert.ok(appended[0].removed);
  void loadOcrEngine(doc);
  assert.equal(appended.length, 2);
});
