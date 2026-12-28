/**
 * Loads tesseract.js only when plate OCR is actually used (RI-SEC9b).
 *
 * It used to be a <script> in index.html on every page: a floating
 * `tesseract.js@5` URL with no Subresource Integrity, whose UMD bundle also
 * runs a `Function(...)` shim at load time (the only script-src `eval`
 * violation the CSP reports in production). Loading on demand from an exact
 * version with an SRI hash means a CDN change cannot run code in the app, and
 * pages that never scan plates never evaluate it.
 */
export const TESSERACT_VERSION = "5.1.1";
export const TESSERACT_URL = `https://cdn.jsdelivr.net/npm/tesseract.js@${TESSERACT_VERSION}/dist/tesseract.min.js`;
export const TESSERACT_SRI = "sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F";

export interface OcrEngine {
  recognize(image: unknown, lang: string): Promise<{ data?: { text?: string } }>;
}

let pending: Promise<OcrEngine | null> | null = null;

export function loadOcrEngine(doc: Document = document): Promise<OcrEngine | null> {
  const existing = (globalThis as any).Tesseract as OcrEngine | undefined;
  if (existing?.recognize) return Promise.resolve(existing);
  if (pending) return pending;
  pending = new Promise<OcrEngine | null>((resolve) => {
    const script = doc.createElement("script");
    script.src = TESSERACT_URL;
    script.integrity = TESSERACT_SRI;
    script.crossOrigin = "anonymous";
    script.async = true;
    script.onload = () => {
      const engine = (globalThis as any).Tesseract as OcrEngine | undefined;
      resolve(engine?.recognize ? engine : null);
    };
    script.onerror = () => {
      // Blocked, offline, or the integrity check failed: allow a later retry.
      pending = null;
      script.remove();
      resolve(null);
    };
    doc.head.appendChild(script);
  });
  return pending;
}

export function __resetOcrLoaderForTests(): void {
  pending = null;
}
