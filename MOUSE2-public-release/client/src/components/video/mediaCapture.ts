/**
 * Uploads a snapshot or recording from the camera panel and records it in the
 * media library, reporting honestly what was stored where.
 *
 * It used to report success whatever happened: a refused upload (for example
 * 413, a recording over the server's body limit) still created a library row
 * with nothing behind it, a 401/403 from /api/media still said "saved", and
 * when the server had already queued the file (cloud unreachable) a second row
 * and a second backlog upload were created.
 */
import { toast } from "sonner";

export interface CaptureUpload {
  filename: string;
  mimeType: string;
  /** File contents, base64 without the data: prefix. */
  base64Data: string;
  fileSize: number;
  /** Media-library fields for this capture (type, duration, position, camera mode, ...). */
  details: Record<string, unknown>;
}

export type CaptureOutcome =
  /** Uploaded and listed in the media library. */
  | { kind: "stored"; driveLink?: string; driveFileId?: string }
  /** Kept on the server and queued; it uploads to the cloud when reachable. */
  | { kind: "queued" }
  /** Never reached the server: the browser download is the only copy. */
  | { kind: "not-uploaded"; reason: string }
  /** Uploaded, but the media-library entry was refused. */
  | { kind: "not-recorded"; reason: string };

const JSON_HEADERS = { "Content-Type": "application/json" };

function uploadFailureReason(status: number, error: unknown): string {
  if (status === 413) return "the file is larger than the server accepts";
  return typeof error === "string" && error ? error : `the server refused it (HTTP ${status})`;
}

async function sendJson(url: string, method: string, body: unknown): Promise<Response | null> {
  try {
    return await fetch(url, { method, headers: JSON_HEADERS, body: JSON.stringify(body) });
  } catch {
    return null;
  }
}

export async function uploadCapture(capture: CaptureUpload): Promise<CaptureOutcome> {
  const { filename, mimeType, base64Data, fileSize, details } = capture;
  const upload = await sendJson("/api/drive/upload", "POST", { fileName: filename, mimeType, data: base64Data });
  if (!upload) return { kind: "not-uploaded", reason: "the server could not be reached" };
  const result = (await upload.json().catch(() => null)) ?? {};
  if (!upload.ok || result?.success === false) {
    return { kind: "not-uploaded", reason: uploadFailureReason(upload.status, result?.error) };
  }

  // The server already kept the file and created its library entry (queued for
  // the cloud): add this capture's details to that entry rather than a second one.
  if (result.mediaAssetId) {
    const patched = await sendJson(`/api/media/${encodeURIComponent(String(result.mediaAssetId))}`, "PATCH", details);
    if (!patched?.ok) console.warn("[media] capture details not added to", result.mediaAssetId, patched?.status);
    return { kind: "queued" };
  }

  const driveFileId: string | undefined = result.fileId || undefined;
  const driveLink: string | undefined = result.webViewLink || undefined;
  const storagePath: string | null = result.storagePath || result.localPath || result.webViewLink || null;
  const pending = Boolean(result.pending);
  const recorded = await sendJson("/api/media", "POST", {
    ...details,
    filename,
    mimeType,
    fileSize,
    storagePath,
    driveFileId,
    driveLink,
    syncStatus: !pending && (storagePath || driveFileId) ? "synced" : "pending",
    syncError: pending ? "Cloud unavailable, queued for retry" : null,
  });
  if (!recorded?.ok) {
    return { kind: "not-recorded", reason: recorded ? `HTTP ${recorded.status}` : "the server could not be reached" };
  }
  return pending ? { kind: "queued" } : { kind: "stored", driveLink, driveFileId };
}

export function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

export function openInNewTab(url: string): void {
  window.open(url, "_blank", "noopener,noreferrer");
}

/** One toast per capture that says where the file really is. */
export function reportCaptureOutcome(label: "Snapshot" | "Recording", outcome: CaptureOutcome): void {
  switch (outcome.kind) {
    case "stored": {
      const link = outcome.driveLink;
      toast.success(`${label} saved to the media library${outcome.driveFileId ? " and Google Drive" : ""}`, {
        description: link ? "Click to view" : undefined,
        action: link ? { label: "Open", onClick: () => openInNewTab(link) } : undefined,
      });
      return;
    }
    case "queued":
      toast.success(`${label} saved on the server; it uploads to the cloud when the cloud is reachable`);
      return;
    case "not-uploaded":
      toast.warning(`${label} saved to this computer only: ${outcome.reason}`);
      return;
    case "not-recorded":
      toast.warning(`${label} uploaded, but not added to the media library (${outcome.reason})`);
      return;
  }
}
