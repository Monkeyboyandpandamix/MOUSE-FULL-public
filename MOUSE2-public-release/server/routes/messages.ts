// Routes moved out of server/routes.ts (registerRoutes) by script/extract-routes.ts.
import type { Express } from "express";
import { storage } from "../storage";
import { WebSocket } from "ws";
import {
deleteCloudDocument,logCloudErr,syncCloudDocument
} from "../cloudSync";
import { getFirebaseAdminRtdb } from "../firebaseAdmin";
import {
type ServerSession
} from "../sessionStore";
import { bearerMatches } from "../redact";
import {
hasServerPermission
} from "../routes/middleware";
import type { RouteDeps } from "./deps";

// The text a message had before it was edited or deleted is kept for admins
// (GET /api/messages/history). Everyone else gets the message without it;
// before, the normal list and the edit broadcast carried it to every recipient,
// so "deleting" a message hid nothing from them.
export function withoutHistory<T extends Record<string, any>>(message: T): Omit<T, "originalContent" | "deletedBy"> {
  const { originalContent: _original, deletedBy: _deletedBy, ...rest } = message;
  return rest;
}

export function registerMessageRoutes(app: Express, deps: RouteDeps): void {
  // Send to specific users only (for DMs)
  const sendToUsers = (type: string, data: any, userIds: string[]) => {
    const message = JSON.stringify({ type, data });
    deps.clients.forEach((clientInfo) => {
      if (clientInfo.ws.readyState === WebSocket.OPEN && 
          clientInfo.authenticated &&
          clientInfo.userId && 
          userIds.includes(clientInfo.userId)) {
        clientInfo.ws.send(message);
      }
    });
  };

  // Smart broadcast - handles DMs privately, broadcasts public messages
  const smartBroadcast = (type: string, data: any) => {
    const recipients = Array.isArray(data?.recipients)
      ? data.recipients
          .filter((r: any) => r?.type === "user" && String(r?.id || "").trim())
          .map((r: any) => String(r.id))
      : [];
    const legacyRecipient = String(data?.recipientId || "").trim();
    const isDirect = Boolean(legacyRecipient || recipients.length > 0);

    if (isDirect) {
      const targetUsers = Array.from(
        new Set([String(data?.senderId || "").trim(), legacyRecipient, ...recipients].filter(Boolean)),
      );
      sendToUsers(type, data, targetUsers);
    } else {
      deps.broadcast(type, data);
    }
  };

  // User Messages API (Team Communication)
  app.get("/api/messages", async (req, res) => {
    try {
      const session = (req as any).serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ error: "Authentication required" });

      const isAdmin = String(session.role || "").toLowerCase() === "admin";
      const scopeAll = isAdmin && String(req.query.scope || "").toLowerCase() === "all";
      const requestedUserId = String(req.query.userId || "").trim();

      const messages = scopeAll
        ? await storage.getAllMessages()
        : await storage.getMessagesForUser(requestedUserId && isAdmin ? requestedUserId : session.userId);
      res.json(messages.map(withoutHistory));
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch messages" });
    }
  });

  app.get("/api/chat-users", async (req, res) => {
    try {
      const users = await storage.getChatUsers();
      res.json(users);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch users" });
    }
  });

  // Admin endpoint: Get all messages with full history (including original content)
  // Security: Validates admin role from server-side session store
  app.get("/api/messages/history", async (req, res) => {
    try {
      const session = (req as any).serverSession as ServerSession | undefined;
      let isAdmin = session?.role === "admin";
      
      // Also allow if ADMIN_API_KEY is provided (for API access)
      const adminKey = process.env.ADMIN_API_KEY;
      if (bearerMatches(req.headers.authorization, adminKey)) {
        isAdmin = true;
      }
      
      if (!isAdmin) {
        return res.status(403).json({ error: "Admin access required" });
      }
      
      const messages = await storage.getAllMessagesWithHistory();
      res.json(messages);
    } catch (error) {
      res.status(500).json({ error: "Failed to fetch message history" });
    }
  });

  app.post("/api/messages", async (req, res) => {
    try {
      const session = (req as any).serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ error: "Authentication required" });

      const content = String(req.body?.content || "").trim();
      if (!content) {
        return res.status(400).json({ error: "Missing required fields" });
      }

      const rawRecipients = Array.isArray(req.body?.recipients) ? req.body.recipients : [];
      const normalizedRecipients = rawRecipients
        .map((entry: any) => ({
          id: String(entry?.id || "").trim(),
          name: String(entry?.name || entry?.id || "").trim(),
          type: String(entry?.type || "user") === "group" ? "group" : "user",
        }))
        .filter((entry: any) => entry.id && entry.type === "user" && entry.id !== session.userId);

      const legacyRecipientId = String(req.body?.recipientId || "").trim();
      const legacyRecipientName = String(req.body?.recipientName || legacyRecipientId || "").trim();
      if (legacyRecipientId && !normalizedRecipients.some((entry: any) => entry.id === legacyRecipientId)) {
        normalizedRecipients.push({ id: legacyRecipientId, name: legacyRecipientName || legacyRecipientId, type: "user" });
      }

      const recipients = normalizedRecipients.length ? normalizedRecipients : null;
      const recipientId = recipients && recipients.length === 1 ? recipients[0].id : null;
      const recipientName = recipients && recipients.length === 1 ? recipients[0].name : null;

      const message = await storage.createMessage({
        senderId: session.userId,
        senderName: session.name,
        senderRole: session.role,
        content,
        recipientId,
        recipientName,
        recipients,
      });
      smartBroadcast("new_message", message);
      // Communication board → Firebase Realtime DB is the primary cloud
      // datastore. Persist a canonical copy at /messages/<id> so any GCS can
      // rehydrate without hitting Postgres. Firestore is kept as a mirror
      // (see syncCloudDocument call below) for analytics/long-term audit.
      void (async () => {
        try {
          const rtdb = getFirebaseAdminRtdb();
          if (rtdb) {
            await rtdb.ref(`messages/${message.id}`).set({
              ...message,
              __syncedAt: new Date().toISOString(),
            });
          }
        } catch (err) { logCloudErr(err); }
      })();
      void syncCloudDocument("messages", message.id, message, {
        session,
        visibility: message.recipientId || (Array.isArray(message.recipients) && message.recipients.length > 0) ? "dm" : "shared",
        recipientId: message.recipientId || null,
        recipientName: message.recipientName || null,
      }).catch(logCloudErr);
      res.json(message);
      
      // Sync messages to Google Sheets in background (non-blocking)
      setImmediate(async () => {
        try {
          const allMessages = await storage.getAllMessages();
          await storage.syncMessagesToSheets(allMessages);
        } catch (err: any) {
          console.log('Background sync to Sheets failed:', err.message);
        }
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to create message" });
    }
  });

  app.patch("/api/messages/:id", async (req, res) => {
    try {
      const session = (req as any).serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ error: "Authentication required" });

      const content = String(req.body?.content || "").trim();
      if (!content) {
        return res.status(400).json({ error: "Content required" });
      }

      const existing = await storage.getMessageById(req.params.id);
      if (!existing) {
        return res.status(404).json({ error: "Message not found" });
      }
      const isAdmin = String(session.role || "").toLowerCase() === "admin";
      if (!isAdmin && existing.senderId !== session.userId) {
        return res.status(403).json({ error: "Only sender or admin can edit messages" });
      }

      const message = await storage.updateMessage(req.params.id, content);
      if (!message) {
        return res.status(404).json({ error: "Message not found" });
      }
      // Use smartBroadcast for DM privacy
      smartBroadcast("message_updated", withoutHistory(message));
      // Mirror canonical edit to RTDB primary store.
      void (async () => {
        try {
          const rtdb = getFirebaseAdminRtdb();
          if (rtdb) {
            await rtdb.ref(`messages/${message.id}`).set({
              ...message,
              __syncedAt: new Date().toISOString(),
            });
          }
        } catch (err) { logCloudErr(err); }
      })();
      void syncCloudDocument("messages", message.id, message, {
        session,
        visibility: message.recipientId || (Array.isArray(message.recipients) && message.recipients.length > 0) ? "dm" : "shared",
        recipientId: message.recipientId || null,
        recipientName: message.recipientName || null,
      }).catch(logCloudErr);
      res.json(withoutHistory(message));
      
      // Sync messages to Google Sheets in background (non-blocking)
      setImmediate(async () => {
        try {
          const allMessages = await storage.getAllMessages();
          await storage.syncMessagesToSheets(allMessages);
        } catch (err: any) {
          console.log('Background sync to Sheets failed:', err.message);
        }
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to update message" });
    }
  });

  app.delete("/api/messages/:id", async (req, res) => {
    try {
      const session = (req as any).serverSession as ServerSession | undefined;
      if (!session) return res.status(401).json({ error: "Authentication required" });

      const msg = await storage.getMessageById(req.params.id);
      if (!msg) return res.status(404).json({ error: "Message not found" });
      const isAdmin = String(session.role || "").toLowerCase() === "admin";
      if (!isAdmin && msg.senderId !== session.userId) {
        return res.status(403).json({ error: "Only sender or admin can delete messages" });
      }

      await storage.deleteMessage(req.params.id, session.userId);
      
      // Use smartBroadcast for DM privacy
      if (msg) {
        smartBroadcast("message_deleted", {
          id: req.params.id,
          senderId: msg.senderId,
          recipientId: msg.recipientId,
          recipients: Array.isArray(msg.recipients) ? msg.recipients : null,
        });
      } else {
        deps.broadcast("message_deleted", { id: req.params.id });
      }
      // Remove from RTDB primary store as well as Firestore mirror.
      void (async () => {
        try {
          const rtdb = getFirebaseAdminRtdb();
          if (rtdb) await rtdb.ref(`messages/${req.params.id}`).remove();
        } catch (err) { logCloudErr(err); }
      })();
      void deleteCloudDocument("messages", req.params.id).catch(logCloudErr);
      res.json({ success: true });
      
      // Sync messages to Google Sheets in background (non-blocking)
      setImmediate(async () => {
        try {
          const allMessages = await storage.getAllMessages();
          await storage.syncMessagesToSheets(allMessages);
        } catch (err: any) {
          console.log('Background sync to Sheets failed:', err.message);
        }
      });
    } catch (error) {
      res.status(500).json({ error: "Failed to delete message" });
    }
  });

  app.post("/api/messages/sync", async (req, res) => {
    try {
      const session = (req as any).serverSession as ServerSession | undefined;
      if (!session || !hasServerPermission(session, "user_management")) {
        return res.status(403).json({ error: "Admin or user management permissions required" });
      }
      const messages = req.body;
      if (!Array.isArray(messages)) {
        return res.status(400).json({ error: "Messages array required" });
      }
      await storage.syncMessagesToSheets(messages);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ error: "Failed to sync messages" });
    }
  });
}
