/**
 * MAVLink frame splitter for the remote-link relay (REMOTE-LINK-1).
 *
 * The relay forwards bytes between a drone (over the WebSocket) and several
 * local bridges (each on its own TCP connection). Bytes from two bridges must
 * not interleave inside one frame, and a slow bridge must lose whole frames, not
 * half of one, so every stream is cut into whole MAVLink v1/v2 frames here.
 *
 * Frames are passed on unchanged, signature included (MAVLink2 signing is end
 * to end between the bridges and the vehicle). The CRC is not checked: that
 * needs each message's CRC_EXTRA, and both ends check it anyway. Bytes that do
 * not start a frame are skipped and counted.
 */

export const MAVLINK_V1_STX = 0xfe;
export const MAVLINK_V2_STX = 0xfd;
const V1_HEADER = 6;
const V2_HEADER = 10;
const CRC_LEN = 2;
const SIGNATURE_LEN = 13;
const MAVLINK_IFLAG_SIGNED = 0x01;
/** Largest possible frame: v2 header + 255 payload + CRC + signature. */
export const MAX_FRAME_LEN = V2_HEADER + 255 + CRC_LEN + SIGNATURE_LEN;

/** Total length of the frame starting at buf[off], 0 if not a frame start, -1 if more bytes are needed. */
function frameLength(buf: Buffer, off: number): number {
  const stx = buf[off];
  if (stx !== MAVLINK_V1_STX && stx !== MAVLINK_V2_STX) return 0;
  if (buf.length - off < 3) return -1;
  const len = buf[off + 1];
  if (stx === MAVLINK_V1_STX) return V1_HEADER + len + CRC_LEN;
  const incompat = buf[off + 2];
  // Only the signing flag is defined; anything else is not a real frame start.
  if ((incompat & ~MAVLINK_IFLAG_SIGNED) !== 0) return 0;
  return V2_HEADER + len + CRC_LEN + (incompat & MAVLINK_IFLAG_SIGNED ? SIGNATURE_LEN : 0);
}

export class MavlinkFramer {
  private pending: Buffer = Buffer.alloc(0);
  /** Bytes skipped because they did not start a frame. */
  skippedBytes = 0;
  frames = 0;

  /** Feed bytes; returns the complete frames they finish (possibly none). */
  push(chunk: Buffer): Buffer[] {
    const buf = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk;
    const out: Buffer[] = [];
    let off = 0;
    while (off < buf.length) {
      const n = frameLength(buf, off);
      if (n === 0) {
        // Resync: skip to the next possible start byte.
        let next = off + 1;
        while (next < buf.length && buf[next] !== MAVLINK_V1_STX && buf[next] !== MAVLINK_V2_STX) next++;
        this.skippedBytes += next - off;
        off = next;
        continue;
      }
      if (n < 0 || buf.length - off < n) break;
      out.push(Buffer.from(buf.subarray(off, off + n)));
      off += n;
    }
    this.frames += out.length;
    // At most one partial frame is kept, so this is bounded by MAX_FRAME_LEN.
    this.pending = off >= buf.length ? Buffer.alloc(0) : Buffer.from(buf.subarray(off));
    return out;
  }

  /** Drop any partial frame (e.g. when the link restarts). */
  reset(): void {
    this.pending = Buffer.alloc(0);
  }

  get pendingBytes(): number {
    return this.pending.length;
  }
}

/** MAVLink system id of a frame (for status display only). */
export function frameSystemId(frame: Buffer): number | null {
  if (frame[0] === MAVLINK_V1_STX && frame.length >= V1_HEADER) return frame[3];
  if (frame[0] === MAVLINK_V2_STX && frame.length >= V2_HEADER) return frame[5];
  return null;
}

/** MAVLink message id of a frame. */
export function frameMessageId(frame: Buffer): number | null {
  if (frame[0] === MAVLINK_V1_STX && frame.length >= V1_HEADER) return frame[5];
  if (frame[0] === MAVLINK_V2_STX && frame.length >= V2_HEADER) return frame[7] | (frame[8] << 8) | (frame[9] << 16);
  return null;
}

/** MAVLink component id of a frame. */
export function frameComponentId(frame: Buffer): number | null {
  if (frame[0] === MAVLINK_V1_STX && frame.length >= V1_HEADER) return frame[4];
  if (frame[0] === MAVLINK_V2_STX && frame.length >= V2_HEADER) return frame[6];
  return null;
}

/**
 * MAV_TYPE and MAV_AUTOPILOT of a HEARTBEAT frame (message 0), or null.
 * Payload: custom_mode u32, type u8, autopilot u8, ... MAVLink2 trims trailing
 * zero bytes, so a missing byte reads as 0.
 */
export function heartbeatTypeAutopilot(frame: Buffer): { type: number; autopilot: number } | null {
  if (frameMessageId(frame) !== 0) return null;
  const v1 = frame[0] === MAVLINK_V1_STX;
  const start = v1 ? V1_HEADER : V2_HEADER;
  const len = frame[1];
  const at = (i: number) => (i < len && start + i < frame.length ? frame[start + i] : 0);
  return { type: at(4), autopilot: at(5) };
}
