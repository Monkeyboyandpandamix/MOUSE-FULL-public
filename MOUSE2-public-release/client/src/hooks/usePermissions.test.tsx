import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderHook } from "@testing-library/react";
import { ROLE_PERMISSIONS } from "@shared/permissions";

const { state } = vi.hoisted(() => ({ state: { session: { user: null, isLoggedIn: false } as any } }));
vi.mock("@/contexts/AppStateContext", () => ({ useAppState: () => ({ session: state.session }) }));

import { usePermissions } from "./usePermissions";

const user = (role: string, permissions?: string[]) => ({ id: "u1", username: role, fullName: role, role, enabled: true, permissions });
const hook = () => renderHook(() => usePermissions()).result.current;

beforeEach(() => {
  state.session = { user: null, isLoggedIn: false };
});

describe("usePermissions", () => {
  it("a logged-out session has no permissions, no role flags and cannot control", () => {
    const p = hook();
    expect(p.hasPermission("view_map")).toBe(false);
    expect(p.canControl()).toBe(false);
    expect(p.isAdmin()).toBe(false);
    expect(p.isOperator()).toBe(false);
    expect(p.getRole()).toBeNull();
    expect(p.getUserPermissions()).toEqual([]);
    expect(p.isLoggedIn).toBe(false);
  });

  it("a stored user that is not logged in gets nothing, even as admin", () => {
    state.session = { user: user("admin"), isLoggedIn: false };
    const p = hook();
    expect(p.hasPermission("arm_disarm")).toBe(false);
    expect(p.isAdmin()).toBe(false);
  });

  it("falls back to the role's permissions", () => {
    state.session = { user: user("viewer"), isLoggedIn: true };
    let p = hook();
    expect(p.isViewer()).toBe(true);
    expect(p.canControl()).toBe(false);
    expect(p.hasPermission("arm_disarm")).toBe(false);
    expect(p.getUserPermissions()).toEqual(ROLE_PERMISSIONS.viewer);
    expect(p.hasAllPermissions(ROLE_PERMISSIONS.viewer)).toBe(true);

    state.session = { user: user("operator"), isLoggedIn: true };
    p = hook();
    expect(p.isOperator()).toBe(true);
    expect(p.canControl()).toBe(true);
    expect(p.hasAnyPermission(["user_management", "flight_control"])).toBe(true);
    expect(p.hasAllPermissions(["user_management", "flight_control"])).toBe(false);
  });

  it("explicit server-issued permissions replace the role defaults (a restricted operator)", () => {
    state.session = { user: user("operator", ["view_map"]), isLoggedIn: true };
    const p = hook();
    expect(p.hasPermission("flight_control")).toBe(false);
    expect(p.canControl()).toBe(false);
    expect(p.getUserPermissions()).toEqual(["view_map"]);
    expect(p.getRole()).toBe("operator");
  });

  it("an unknown role has no permissions", () => {
    state.session = { user: user("intruder"), isLoggedIn: true };
    const p = hook();
    expect(p.getUserPermissions()).toEqual([]);
    expect(p.hasPermission("view_map")).toBe(false);
  });

  it("admin role", () => {
    state.session = { user: user("admin"), isLoggedIn: true };
    const p = hook();
    expect(p.isAdmin()).toBe(true);
    expect(p.hasPermission("user_management")).toBe(true);
  });
});
