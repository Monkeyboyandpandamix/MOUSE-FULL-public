import { useState } from "react";
import { Button } from "@/components/ui/button";
import { followIsHovering, followStateLabel, formatMinSec, type useFollowStatus } from "@/lib/followApi";

/**
 * The follow program's reported state in the Tracking panel: lost-target and
 * video-lost hover (with the RTL countdown, owner decision 2026-12-08), the
 * program's tracks to pick from, and, when PX4 refused follow because of
 * COM_OBL_RC_ACT, the one-click "Set to Hold" (owner decision 2026-12-08:
 * nothing is changed without that click).
 */
export function FollowStatusBox({
  session,
  onSelect,
  onLostAction,
  canFly,
  canConfigure = false,
  onSetPx4Hold,
  onRestart,
}: {
  session: ReturnType<typeof useFollowStatus>;
  onSelect: (trackId: number) => void;
  onLostAction: (action: "stop" | "rtl" | "land") => void;
  canFly: boolean;
  /** system_settings: may write the PX4 parameter. */
  canConfigure?: boolean;
  /** Writes COM_OBL_RC_ACT = Hold; resolves true when the read-back confirmed it. */
  onSetPx4Hold?: () => Promise<boolean>;
  /** Start following again (after the parameter was fixed). */
  onRestart?: () => void;
}) {
  const [fixing, setFixing] = useState(false);
  const [fixedFor, setFixedFor] = useState<string | null>(null);
  if (!session) return null;
  const last = session.last || {};
  const label = followStateLabel(session.state, session.reason, last);
  const tone =
    label.tone === "ok" ? "text-emerald-600 dark:text-emerald-400" : label.tone === "warn" ? "text-amber-600 dark:text-amber-400" : label.tone === "bad" ? "text-red-600 dark:text-red-400" : "text-muted-foreground";
  const tracks = (last.tracks || []).filter((t) => !t.predicted).slice(0, 6);
  const videoLost = session.state === "target_lost" && session.reason === "video_lost";
  const px4Fix = !session.running && session.reason === "setup_failed" ? last.px4OffboardLoss : undefined;
  const fixed = fixedFor === session.sessionId;
  const setHold = async () => {
    if (!onSetPx4Hold) return;
    setFixing(true);
    try {
      if (await onSetPx4Hold()) setFixedFor(session.sessionId);
    } finally {
      setFixing(false);
    }
  };
  return (
    <div className="mt-2 p-2 rounded border text-xs space-y-1" role="status" aria-live="polite" data-testid="follow-status">
      <div className={`font-medium ${tone}`}>{label.text}</div>
      {session.linkError && <div className="text-amber-600 dark:text-amber-400">{session.linkError}</div>}
      {session.running && followIsHovering(session.state) && (
        <div className="space-y-1" data-testid="follow-lost-hover">
          <div className="text-muted-foreground">
            {videoLost ? (
              <span data-testid="follow-video-lost">
                {last.videoLost?.forS != null && `Video lost for ${Math.round(last.videoLost.forS)} s. `}
                {last.videoLost?.rtlCancelled
                  ? "Hovering in place (return cancelled): stop, return or land when ready. Limited by the battery."
                  : typeof last.videoLost?.rtlInS === "number"
                    ? `Hovering in place; returns to launch in ${formatMinSec(last.videoLost.rtlInS)} unless the video comes back or you act.`
                    : "Hovering in place."}
              </span>
            ) : (
              <>
                {last.lostForS != null && `Lost for ${Math.round(last.lostForS)} s. `}
                Hovering in place; it follows again only when the same target is seen. Limited by the battery: at low
                battery it returns home.
                {last.identity?.rejected ? ` Ignored ${last.identity.rejected} other object(s).` : ""}
              </>
            )}
          </div>
          {canFly && (
            <div className="flex gap-1">
              <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={() => onLostAction("stop")}
                data-testid="button-follow-lost-stop">Stop following</Button>
              <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={() => onLostAction("rtl")}
                data-testid="button-follow-lost-rtl">Return to launch</Button>
              <Button size="sm" variant="destructive" className="h-6 px-2 text-[10px]" onClick={() => onLostAction("land")}
                data-testid="button-follow-lost-land">Land</Button>
            </div>
          )}
        </div>
      )}
      {px4Fix && (
        <div className="space-y-1" data-testid="follow-px4-offboard-loss">
          <div className="text-muted-foreground">
            PX4 would switch to {px4Fix.currentName || `action ${px4Fix.current}`} if the follow program or its link stopped
            ({px4Fix.param} = {px4Fix.current}). Hold ({px4Fix.fixValue}) makes it hover in place instead. Only changed
            while the vehicle is disarmed, then read back.
          </div>
          {fixed ? (
            <div className="flex items-center gap-1">
              <span className="text-emerald-600 dark:text-emerald-400" data-testid="follow-px4-fixed">
                {px4Fix.param} is now Hold ({px4Fix.fixValue}).
              </span>
              {onRestart && canFly && (
                <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" onClick={onRestart} data-testid="button-follow-restart">
                  Start following
                </Button>
              )}
            </div>
          ) : canConfigure ? (
            <Button size="sm" variant="outline" className="h-6 px-2 text-[10px]" disabled={fixing} onClick={() => void setHold()}
              data-testid="button-follow-px4-hold">
              {fixing ? "Setting…" : `Set ${px4Fix.param} to Hold`}
            </Button>
          ) : (
            <div className="text-muted-foreground">Ask an operator with System Settings to set it.</div>
          )}
        </div>
      )}
      <div className="text-muted-foreground font-mono">
        {session.mode === "companion" ? "onboard" : "ground station"}
        {last.distanceToTargetM != null && ` · target ${last.distanceToTargetM} m`}
        {last.distanceFromLeashCentreM != null && ` · ${last.distanceFromLeashCentreM} m from operator`}
        {last.gimbal && ` · gimbal ${last.gimbal}`}
        {last.detector && ` · ${last.detector}`}
      </div>
      {session.running && tracks.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {tracks.map((t) => (
            <Button key={t.id} size="sm" variant={last.lockedTrackId === t.id ? "default" : "outline"} className="h-6 px-2 text-[10px]"
              onClick={() => onSelect(t.id)} aria-pressed={last.lockedTrackId === t.id}>
              #{t.id} {t.label}
            </Button>
          ))}
        </div>
      )}
    </div>
  );
}
