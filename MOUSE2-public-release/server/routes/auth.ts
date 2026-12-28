// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import {
authenticateWithPassword,getAuthenticatedUserById
} from "../authStore";
import {
appendCloudDocument,logCloudErr
} from "../cloudSync";
import {
getSession,
setSession,
deleteSession,type ServerSession
} from "../sessionStore";
import { rateLimitLoginMiddleware,sharedAccountLockRemainingMs,recordSharedLoginFailure,clearSharedAccountLock } from "../rateLimit";
import { ROLE_PERMISSIONS } from "@shared/permissions";
import {
requireAuth
} from "../routes/middleware";
import { generateSessionToken } from "./shared";
import type { RouteDeps } from "./deps";

export function registerAuthRoutes(app: Express, deps: RouteDeps): void {
  // Authentication: Create server-side session from server-validated credentials.
  app.post("/api/auth/login", rateLimitLoginMiddleware, async (req, res) => {
    try {
      const username = String(req.body?.username || "").trim();
      const password = String(req.body?.password || "");
      if (!username || !password) {
        return res.status(400).json({ success: false, error: "username and password are required" });
      }

      const lockMs = await sharedAccountLockRemainingMs(username);
      if (lockMs > 0) {
        res.setHeader("Retry-After", String(Math.ceil(lockMs / 1000)));
        return res.status(429).json({
          success: false,
          error: "Too many failed sign-in attempts for this account. Try again later or ask an admin to reset the password.",
        });
      }

      const authenticated = authenticateWithPassword(username, password);
      if (!authenticated) {
        await recordSharedLoginFailure(username);
        return res.status(401).json({ success: false, error: "Invalid username or password" });
      }
      await clearSharedAccountLock(username);

      const sessionToken = generateSessionToken();
      await setSession(sessionToken, {
        userId: authenticated.id,
        role: authenticated.role,
        name: authenticated.fullName || authenticated.username,
        createdAt: Date.now(),
      });

      void appendCloudDocument("operator_actions", {
        action: "login",
        userId: authenticated.id,
        username: authenticated.username,
        role: authenticated.role,
        at: new Date().toISOString(),
      }, {
        session: { userId: authenticated.id, role: authenticated.role, name: authenticated.fullName || authenticated.username },
        visibility: "admin",
      }).catch(logCloudErr);

      console.log(`User ${authenticated.fullName} (${authenticated.id}) logged in with role: ${authenticated.role}`);

      res.json({
        success: true,
        sessionToken,
        user: authenticated,
        message: "Login successful",
      });
    } catch (error) {
      res.status(500).json({ error: "Login failed" });
    }
  });

  app.get("/api/auth/session", requireAuth, async (req: any, res) => {
    const session = req.serverSession as ServerSession;
    if (!session) {
      return res.status(401).json({ success: false, error: "Authentication required" });
    }
    const fullUser = getAuthenticatedUserById(session.userId);
    if (!fullUser) {
      return res.status(401).json({ success: false, error: "Session user no longer exists" });
    }
    return res.json({
      success: true,
      user: fullUser,
      permissions: ROLE_PERMISSIONS[String(fullUser.role || "viewer").toLowerCase()] || [],
      session: {
        userId: session.userId,
        role: session.role,
        name: session.name,
      },
    });
  });

  // Authentication: Logout - invalidate session
  app.post("/api/auth/logout", async (req, res) => {
    try {
      const sessionToken = req.headers['x-session-token'] as string;
      const session = sessionToken ? await getSession(sessionToken) : null;
      if (sessionToken) {
        await deleteSession(sessionToken);
      }
      if (session) {
        void appendCloudDocument("operator_actions", {
          action: "logout",
          userId: session.userId,
          role: session.role || "viewer",
          at: new Date().toISOString(),
        }, {
          session,
          visibility: "admin",
        }).catch(logCloudErr);
      }
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Logout failed" });
    }
  });
}
