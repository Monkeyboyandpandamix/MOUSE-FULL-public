import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FollowStatusBox } from "./FollowStatusBox";
import { buildFollowStartBody, followStateLabel, formatMinSec, type FollowSession } from "@/lib/followApi";

const base = (over: Partial<FollowSession>): FollowSession => ({
  sessionId: "s1",
  mode: "ground",
  connectionString: "tcp:127.0.0.1:5763",
  running: true,
  state: "following",
  last: {},
  ...over,
});
const noop = () => undefined;

describe("follow video loss (owner decision 2026-12-08)", () => {
  it("says hovering and the RTL countdown in m:ss", () => {
    expect(formatMinSec(300)).toBe("5:00");
    expect(formatMinSec(61.2)).toBe("1:02");
    expect(formatMinSec(-3)).toBe("0:00");
    const last = { videoLost: { forS: 12, rtlAfterS: 300, rtlInS: 288, rtlCancelled: false } };
    expect(followStateLabel("target_lost", "video_lost", last).text).toBe("Video lost — hovering, RTL in 4:48");
    expect(followStateLabel("target_lost", "video_lost", { videoLost: { rtlInS: null, rtlCancelled: true } }).text).toMatch(/RTL cancelled/);
    expect(buildFollowStartBody({ mode: "ground", cameraSource: "0", targetClass: "any", standoffM: 12, videoLostRtlS: 60 }).videoLostRtlS).toBe(60);
  });

  it("the Tracking panel shows the countdown and keeps the operator's Stop / RTL / Land", async () => {
    const onLost = vi.fn();
    render(
      <FollowStatusBox
        session={base({ state: "target_lost", reason: "video_lost", last: { hovering: true, videoLost: { forS: 30, rtlInS: 270, rtlCancelled: false } } })}
        onSelect={noop}
        onLostAction={onLost}
        canFly
      />,
    );
    expect(screen.getByText("Video lost — hovering, RTL in 4:30")).toBeTruthy();
    expect(screen.getByTestId("follow-video-lost").textContent).toMatch(/returns to launch in 4:30 unless the video comes back/);
    await userEvent.click(screen.getByTestId("button-follow-lost-rtl"));
    expect(onLost).toHaveBeenCalledWith("rtl");
  });
});

describe("PX4 COM_OBL_RC_ACT -> Hold (owner decision 2026-12-08)", () => {
  const refused = base({
    running: false,
    state: "stopped",
    reason: "setup_failed",
    last: {
      error: "PX4: COM_OBL_RC_ACT = 0 (Position mode): ...",
      px4OffboardLoss: { param: "COM_OBL_RC_ACT", current: 0, currentName: "Position mode", fixValue: 5, fixName: "Hold" },
    },
  });

  it("offers one click only to System Settings; nothing is written without it", async () => {
    const set = vi.fn().mockResolvedValue(true);
    const restart = vi.fn();
    const { rerender } = render(<FollowStatusBox session={refused} onSelect={noop} onLostAction={noop} canFly onSetPx4Hold={set} onRestart={restart} />);
    expect(screen.getByTestId("follow-px4-offboard-loss").textContent).toMatch(/Position mode/);
    expect(screen.queryByTestId("button-follow-px4-hold")).toBeNull();
    expect(set).not.toHaveBeenCalled();

    rerender(<FollowStatusBox session={refused} onSelect={noop} onLostAction={noop} canFly canConfigure onSetPx4Hold={set} onRestart={restart} />);
    await userEvent.click(screen.getByRole("button", { name: "Set COM_OBL_RC_ACT to Hold" }));
    expect(set).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("follow-px4-fixed").textContent).toMatch(/now Hold \(5\)/);
    await userEvent.click(screen.getByTestId("button-follow-restart"));
    expect(restart).toHaveBeenCalled();
  });

  it("a refused write (armed, no read-back) leaves the button, and other refusals offer nothing", async () => {
    const set = vi.fn().mockResolvedValue(false);
    const { rerender } = render(<FollowStatusBox session={refused} onSelect={noop} onLostAction={noop} canFly canConfigure onSetPx4Hold={set} />);
    await userEvent.click(screen.getByTestId("button-follow-px4-hold"));
    expect(screen.queryByTestId("follow-px4-fixed")).toBeNull();
    expect(screen.getByTestId("button-follow-px4-hold")).toBeTruthy();
    const other = base({ running: false, state: "stopped", reason: "setup_failed", last: { error: "MAV_FWDEXTSP = 0" } });
    rerender(<FollowStatusBox session={other} onSelect={noop} onLostAction={noop} canFly canConfigure onSetPx4Hold={set} />);
    expect(screen.queryByTestId("follow-px4-offboard-loss")).toBeNull();
    expect(screen.getByText(/Not started: MAV_FWDEXTSP = 0/)).toBeTruthy();
  });
});
