import { describe, expect, it } from "vitest";
import {
  DEFAULT_TERMINAL_COMMANDS,
  describeTerminalResult,
  isBackendSupportedTerminalCommand,
  isTerminalParameterCommand,
  mergeWithBuiltInPresets,
  presetsForUser,
} from "./TerminalCommandsPanel";
import { parseTerminalCommand } from "@shared/terminalCommands";

describe("terminal presets the backend can run", () => {
  it("includes the EKF source-set switch (GPS-denied navigation)", () => {
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'ekf source set 1'")).toBe(true);
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'ekf source set 2'")).toBe(true);
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'ekf source set 4'")).toBe(false);
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'ekf source set ${set}'")).toBe(false);
  });

  it("refuses commands with no backend implementation", () => {
    expect(isBackendSupportedTerminalCommand("python3 /opt/mouse/nav/failsafe.py --min-gps 1")).toBe(false);
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'mode loiter' | tee x")).toBe(false);
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'status gps'")).toBe(false);
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'param save'")).toBe(false);
    // A chain runs only its first command, so only cosmetic tails (sleep, echo) are allowed.
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'mode loiter' && rm -rf /")).toBe(false);
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'servo set 9 2000' && sleep 2 && echo 'done'")).toBe(true);
  });

  it("supports one param set NAME VALUE and param show NAME", () => {
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'param set AVOID_ENABLE 3'")).toBe(true);
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'param set avoid_enable -1.5e2'")).toBe(true);
    expect(isBackendSupportedTerminalCommand("mavlink_shell 'param show RNGFND1_TYPE'")).toBe(true);
    expect(isTerminalParameterCommand("mavlink_shell 'param show RNGFND1_TYPE'")).toBe(true);
    expect(isTerminalParameterCommand("mavlink_shell 'mode rtl'")).toBe(false);
    const set = parseTerminalCommand("mavlink_shell 'param set avoid_enable 3'");
    expect(set).toMatchObject({ ok: true, type: "param_set", payload: { name: "AVOID_ENABLE", value: 3 }, readOnly: false });
    const show = parseTerminalCommand("mavlink_shell 'param show FENCE_ENABLE'");
    expect(show).toMatchObject({ ok: true, type: "param_show", payload: { name: "FENCE_ENABLE" }, readOnly: true });
  });

  it("refuses parameter commands it cannot run exactly", () => {
    for (const cmd of [
      "mavlink_shell 'param set AVOID_DIST_MAX ${distance}'", // placeholder
      "mavlink_shell 'param set ${param_name} ${value}'",
      "mavlink_shell 'param set AVOID_ENABLE'", // no value
      "mavlink_shell 'param set AVOID_ENABLE abc'",
      "mavlink_shell 'param set AVOID_ENABLE 0x10'",
      "mavlink_shell 'param set AVOID_ENABLE Infinity'",
      "mavlink_shell 'param set AVOID_ENABLE NaN'",
      "mavlink_shell 'param set NAME_LONGER_THAN_16 1'",
      "mavlink_shell 'param set BAD-NAME 1'",
      "mavlink_shell 'param show RNGFND1*'", // wildcard
      "mavlink_shell 'param show'", // whole list: the parameter panel does that
      "mavlink_shell 'param show AVOID_ENABLE 1'",
      // A chain of writes would run only the first: refused outright.
      "mavlink_shell 'param set RNGFND1_TYPE 8' && mavlink_shell 'param set PRX1_TYPE 4'",
      "mavlink_shell 'param set AVOID_ENABLE 1' && sleep 1",
      "mavlink_shell 'mode guided' && mavlink_shell 'param set AVOID_ENABLE 1'",
    ]) {
      expect(isBackendSupportedTerminalCommand(cmd), cmd).toBe(false);
    }
  });
});

describe("built-in presets", () => {
  it("are all runnable: no hidden or fake presets", () => {
    expect(DEFAULT_TERMINAL_COMMANDS.length).toBeGreaterThan(0);
    for (const c of DEFAULT_TERMINAL_COMMANDS) {
      expect(isBackendSupportedTerminalCommand(c.command), `${c.id}: ${c.command}`).toBe(true);
      expect(c.command, c.id).not.toMatch(/\$\{/);
    }
    expect(new Set(DEFAULT_TERMINAL_COMMANDS.map((c) => c.id)).size).toBe(DEFAULT_TERMINAL_COMMANDS.length);
  });

  it("include parameter writes and reads", () => {
    const commands = DEFAULT_TERMINAL_COMMANDS.map((c) => c.command);
    expect(commands).toContain("mavlink_shell 'param set AVOID_ENABLE 3'");
    expect(commands).toContain("mavlink_shell 'param set AVOID_ENABLE 0'");
    expect(commands).toContain("mavlink_shell 'param show AVOID_ENABLE'");
    expect(DEFAULT_TERMINAL_COMMANDS.filter((c) => isTerminalParameterCommand(c.command)).length).toBeGreaterThanOrEqual(5);
  });

  it("hide parameter presets from a user without the parameter panel's permissions", () => {
    const all = presetsForUser(DEFAULT_TERMINAL_COMMANDS, true);
    const limited = presetsForUser(DEFAULT_TERMINAL_COMMANDS, false);
    expect(all).toHaveLength(DEFAULT_TERMINAL_COMMANDS.length);
    expect(limited.some((c) => isTerminalParameterCommand(c.command))).toBe(false);
    expect(limited.some((c) => c.id === "arm_system")).toBe(true);
  });

  it("are added to a saved list that predates them, and unsupported saved commands are dropped", () => {
    const saved = [
      { id: "arm_system", name: "Arm (renamed)", description: "", category: "arming" as const, command: "mavlink_shell 'arm throttle'" },
      { id: "custom_1", name: "Old", description: "", category: "system" as const, command: "mavlink_shell 'status all'" },
    ];
    const merged = mergeWithBuiltInPresets(saved);
    expect(merged.find((c) => c.id === "arm_system")?.name).toBe("Arm (renamed)");
    expect(merged.some((c) => c.id === "custom_1")).toBe(false);
    expect(merged.some((c) => c.id === "avoidance_enable")).toBe(true);
    expect(merged.filter((c) => c.id === "arm_system")).toHaveLength(1);
  });

  it("show a parameter command's value", () => {
    expect(describeTerminalResult({ name: "AVOID_ENABLE", value: 3 })).toBe("AVOID_ENABLE = 3");
    expect(describeTerminalResult({ ack: 0 })).toBeUndefined();
    expect(describeTerminalResult(null)).toBeUndefined();
  });
});
