// Loopback ports that carry a real vehicle and are shared by design: a
// remote-link relay port (REMOTE-LINK-1) or a local link share (RI-S5b).
// Several programs may use them at once (telemetry stream, manual session), and
// the actuation interlocks must never mistake them for a simulator.
import { isSharedRemoteLinkConnection } from "./remoteLink";
import { isLinkSharePort } from "./linkShareRegistry";

export function isSharedVehicleLink(validated: string): boolean {
  return isSharedRemoteLinkConnection(validated) || isLinkSharePort(validated);
}
