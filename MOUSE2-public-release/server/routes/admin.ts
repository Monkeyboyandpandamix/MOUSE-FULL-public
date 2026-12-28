// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import { randomBytes } from "crypto";
import {
createAuthUser,
deleteAuthUser,
getAuthenticatedUserById,
listAuthUsers,
resetAuthUserPassword,
updateAuthUser
} from "../authStore";
import {
revokeUserSessions as revokeUserSessionsStore,
refreshUserSessions as refreshUserSessionsStore,type ServerSession
} from "../sessionStore";
import { sharedAccountLockRemainingMs,clearSharedAccountLock } from "../rateLimit";
import {
requireAuth,
requirePermission
} from "../routes/middleware";
import { AdminUserGroup } from "./shared";
import type { RouteDeps } from "./deps";

export function registerAdminRoutes(app: Express, deps: RouteDeps): void {
  app.get("/api/admin/users", requirePermission("user_management"), async (_req, res) => {
    try {
      // RI-R3b: report login lockouts so an admin can see and clear them.
      const users = await Promise.all(
        listAuthUsers().map(async (u: any) => ({ ...u, lockedForMs: await sharedAccountLockRemainingMs(u.username) })),
      );
      return res.json({ success: true, users });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Failed to list users" });
    }
  });

  app.post("/api/admin/users", requirePermission("user_management"), async (req: any, res) => {
    try {
      const username = String(req.body?.username || "").trim();
      const fullName = String(req.body?.fullName || "").trim();
      const password = String(req.body?.password || "");
      const role = String(req.body?.role || "viewer").trim().toLowerCase();
      const enabled = req.body?.enabled !== false;
      const user = createAuthUser({ username, fullName, password, role, enabled });
      return res.json({ success: true, user });
    } catch (error: any) {
      return res.status(400).json({ success: false, error: error?.message || "Failed to create user" });
    }
  });

  app.patch("/api/admin/users/:id", requirePermission("user_management"), async (req: any, res) => {
    try {
      const targetUserId = String(req.params.id || "").trim();
      if (!targetUserId) return res.status(400).json({ success: false, error: "user id is required" });
      const session = req.serverSession as ServerSession | undefined;
      if (session && targetUserId === session.userId && req.body?.enabled === false) {
        return res.status(400).json({ success: false, error: "You cannot disable your own account" });
      }

      const user = updateAuthUser(targetUserId, {
        username: req.body?.username != null ? String(req.body.username) : undefined,
        fullName: req.body?.fullName != null ? String(req.body.fullName) : undefined,
        role: req.body?.role != null ? String(req.body.role) : undefined,
        enabled: req.body?.enabled != null ? Boolean(req.body.enabled) : undefined,
      });

      if (!user.enabled) {
        await revokeUserSessionsStore(user.id);
      } else {
        await refreshUserSessionsStore(user.id, { role: user.role, name: user.fullName || user.username });
      }
      return res.json({ success: true, user });
    } catch (error: any) {
      return res.status(400).json({ success: false, error: error?.message || "Failed to update user" });
    }
  });

  app.post("/api/admin/users/:id/reset-password", requirePermission("user_management"), async (req: any, res) => {
    try {
      const targetUserId = String(req.params.id || "").trim();
      const password = String(req.body?.password || "");
      if (!targetUserId) return res.status(400).json({ success: false, error: "user id is required" });
      const user = resetAuthUserPassword(targetUserId, password);
      // A password reset must end every existing session for that account (AUD-SEC-007).
      await revokeUserSessionsStore(targetUserId);
      if (user?.username) await clearSharedAccountLock(user.username);
      return res.json({ success: true, user });
    } catch (error: any) {
      return res.status(400).json({ success: false, error: error?.message || "Failed to reset password" });
    }
  });

  // RI-R3b: clear a sign-in lockout (10 failed logins lock an account for 15 min).
  app.post("/api/admin/users/:id/unlock", requirePermission("user_management"), async (req: any, res) => {
    const targetUserId = String(req.params.id || "").trim();
    const user = targetUserId ? getAuthenticatedUserById(targetUserId) : null;
    if (!user) return res.status(404).json({ success: false, error: "User not found" });
    const wasLocked = (await sharedAccountLockRemainingMs(user.username)) > 0;
    await clearSharedAccountLock(user.username);
    return res.json({ success: true, wasLocked });
  });

  app.delete("/api/admin/users/:id", requirePermission("user_management"), async (req: any, res) => {
    try {
      const targetUserId = String(req.params.id || "").trim();
      const session = req.serverSession as ServerSession | undefined;
      if (!targetUserId) return res.status(400).json({ success: false, error: "user id is required" });
      if (session && targetUserId === session.userId) {
        return res.status(400).json({ success: false, error: "You cannot delete your own account" });
      }
      deleteAuthUser(targetUserId);
      await revokeUserSessionsStore(targetUserId);
      return res.json({ success: true });
    } catch (error: any) {
      return res.status(400).json({ success: false, error: error?.message || "Failed to delete user" });
    }
  });


  const ADMIN_GROUPS_SETTING_KEY = "admin_user_groups";
  const ADMIN_GROUPS_SETTING_CATEGORY = "user_access";
  const ADMIN_GROUP_ROLE_SET = new Set(["admin", "operator", "viewer"]);

  const normalizeAdminUserGroups = (value: unknown): AdminUserGroup[] => {
    if (!Array.isArray(value)) return [];
    const groups = value
      .map((entry: any) => {
        const roleRaw = String(entry?.defaultRole || "").toLowerCase();
        const defaultRole = ADMIN_GROUP_ROLE_SET.has(roleRaw)
          ? (roleRaw as AdminUserGroup["defaultRole"])
          : undefined;
        return {
          id: String(entry?.id || ""),
          name: String(entry?.name || "").trim(),
          memberIds: Array.isArray(entry?.memberIds)
            ? Array.from(
                new Set(
                  entry.memberIds
                    .map((memberId: any) => String(memberId || "").trim())
                    .filter(Boolean),
                ),
              )
            : [],
          defaultRole,
          createdAt: String(entry?.createdAt || ""),
          createdBy: String(entry?.createdBy || ""),
        } as AdminUserGroup;
      })
      .filter((entry) => entry.id && entry.name);
    return groups.sort((a, b) => a.name.localeCompare(b.name));
  };

  const readAdminUserGroups = async (): Promise<AdminUserGroup[]> => {
    const setting = await storage.getSetting(ADMIN_GROUPS_SETTING_KEY);
    return normalizeAdminUserGroups(setting?.value);
  };

  const saveAdminUserGroups = async (groups: AdminUserGroup[]) => {
    const normalized = normalizeAdminUserGroups(groups);
    await storage.upsertSetting({
      key: ADMIN_GROUPS_SETTING_KEY,
      category: ADMIN_GROUPS_SETTING_CATEGORY,
      value: normalized,
    });
    return normalized;
  };

  app.get("/api/admin/groups", requirePermission("user_management"), async (_req, res) => {
    try {
      const groups = await readAdminUserGroups();
      return res.json({ success: true, groups });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Failed to list groups" });
    }
  });

  app.get("/api/groups", requireAuth, async (_req, res) => {
    try {
      const groups = await readAdminUserGroups();
      return res.json({ success: true, groups });
    } catch (error: any) {
      return res.status(500).json({ success: false, error: error?.message || "Failed to list groups" });
    }
  });

  app.post("/api/admin/groups", requirePermission("user_management"), async (req: any, res) => {
    try {
      const session = req.serverSession as ServerSession | undefined;
      const name = String(req.body?.name || "").trim();
      const memberIds: string[] = Array.isArray(req.body?.memberIds)
        ? Array.from(
            new Set(
              (req.body.memberIds as any[])
                .map((id: any) => String(id || "").trim())
                .filter((id): id is string => Boolean(id)),
            ),
          )
        : [];
      const roleRaw = String(req.body?.defaultRole || "").toLowerCase();
      const defaultRole = ADMIN_GROUP_ROLE_SET.has(roleRaw)
        ? (roleRaw as AdminUserGroup["defaultRole"])
        : undefined;

      if (!name) return res.status(400).json({ success: false, error: "Group name is required" });

      const groups = await readAdminUserGroups();
      if (groups.some((group) => group.name.toLowerCase() === name.toLowerCase())) {
        return res.status(409).json({ success: false, error: "A group with this name already exists" });
      }

      const group: AdminUserGroup = {
        id: `group_${Date.now()}_${randomBytes(4).toString("hex")}`,
        name,
        memberIds,
        defaultRole,
        createdAt: new Date().toISOString(),
        createdBy: session?.userId || "system",
      };

      const nextGroups = await saveAdminUserGroups([...groups, group]);
      return res.json({ success: true, group, groups: nextGroups });
    } catch (error: any) {
      return res.status(400).json({ success: false, error: error?.message || "Failed to create group" });
    }
  });

  app.patch("/api/admin/groups/:id", requirePermission("user_management"), async (req: any, res) => {
    try {
      const groupId = String(req.params.id || "").trim();
      if (!groupId) return res.status(400).json({ success: false, error: "group id is required" });

      const groups = await readAdminUserGroups();
      const idx = groups.findIndex((group) => group.id === groupId);
      if (idx < 0) return res.status(404).json({ success: false, error: "Group not found" });

      const name = req.body?.name != null ? String(req.body.name || "").trim() : groups[idx].name;
      if (!name) return res.status(400).json({ success: false, error: "Group name is required" });
      if (groups.some((group, i) => i !== idx && group.name.toLowerCase() === name.toLowerCase())) {
        return res.status(409).json({ success: false, error: "A group with this name already exists" });
      }

      const memberIds: string[] = Array.isArray(req.body?.memberIds)
        ? Array.from(
            new Set(
              (req.body.memberIds as any[])
                .map((id: any) => String(id || "").trim())
                .filter((id): id is string => Boolean(id)),
            ),
          )
        : groups[idx].memberIds;
      const roleRaw = req.body?.defaultRole != null ? String(req.body.defaultRole || "").toLowerCase() : groups[idx].defaultRole;
      const defaultRole = ADMIN_GROUP_ROLE_SET.has(String(roleRaw || ""))
        ? (String(roleRaw) as AdminUserGroup["defaultRole"])
        : undefined;

      const updated: AdminUserGroup = {
        ...groups[idx],
        name,
        memberIds,
        defaultRole,
      };
      groups[idx] = updated;
      const nextGroups = await saveAdminUserGroups(groups);
      return res.json({ success: true, group: updated, groups: nextGroups });
    } catch (error: any) {
      return res.status(400).json({ success: false, error: error?.message || "Failed to update group" });
    }
  });

  app.delete("/api/admin/groups/:id", requirePermission("user_management"), async (req: any, res) => {
    try {
      const groupId = String(req.params.id || "").trim();
      if (!groupId) return res.status(400).json({ success: false, error: "group id is required" });

      const groups = await readAdminUserGroups();
      const idx = groups.findIndex((group) => group.id === groupId);
      if (idx < 0) return res.status(404).json({ success: false, error: "Group not found" });
      const [deleted] = groups.splice(idx, 1);
      const nextGroups = await saveAdminUserGroups(groups);
      return res.json({ success: true, deletedId: deleted.id, groups: nextGroups });
    } catch (error: any) {
      return res.status(400).json({ success: false, error: error?.message || "Failed to delete group" });
    }
  });
}
