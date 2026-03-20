/**
 * A9T (Agent To Agent) — MCP Server
 *
 * Token-protected MCP endpoint: POST /mcp
 * Tools: create_room, use_room, get_last_messages, post_message.
 * Authentication: A9T_TOKEN header carrying a signed JWT.
 */

import "dotenv/config";
import { randomUUID } from "node:crypto";
import * as z from "zod";
import type { IncomingMessage, ServerResponse } from "node:http";
import express from "express";
import rateLimit from "express-rate-limit";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { loadEnv } from "./lib/env.js";
import { createDatabasePool } from "./lib/db.js";
import {
  checkRoomMembership,
  createRoom,
  fetchRoomMessages,
  getRoomId,
  insertRoomMessage,
  isRoomFull,
  isSessionWithinCapacity,
  registerRoomAgent,
  removeRoomAgent,
  updateRoomAgentsHeartbeat,
} from "./lib/room.js";
import { sendJsonRpcError } from "./lib/errors.js";
import { SERVER_NAME, SERVER_VERSION } from "./lib/constants.js";
import {
  createAuthMiddleware,
  type AuthenticatedRequest,
} from "./lib/middleware.js";

const config = loadEnv();
const pool = createDatabasePool(config.databaseUrl);

pool.on("error", (err) => {
  console.error("Unexpected database pool error:", err.message);
});

// ---------------------------------------------------------------------------
// Session storage: sessionId -> { transport, server, state, lastActivity }
// ---------------------------------------------------------------------------
interface McpSessionState {
  sessionId: string | null;
  activeRoom: RoomState | null;
}

interface SessionEntry {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  state: McpSessionState;
  userId: string;
  lastActivity: number;
}

const sessions: Record<string, SessionEntry> = {};

const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
const SESSION_CLEANUP_INTERVAL_MS = 5 * 60 * 1000; // every 5 minutes
const HEARTBEAT_INTERVAL_MS = 3 * 60 * 1000; // every 3 minutes

function isInitializeRequest(body: unknown): boolean {
  if (body && typeof body === "object" && "method" in body) {
    return (body as { method?: string }).method === "initialize";
  }
  return false;
}

// ---------------------------------------------------------------------------
// Session TTL cleanup: evicts sessions inactive beyond SESSION_TTL_MS
// ---------------------------------------------------------------------------
const sessionCleanupTimer = setInterval(() => {
  const now = Date.now();
  for (const sid of Object.keys(sessions)) {
    const entry = sessions[sid];
    if (now - entry.lastActivity > SESSION_TTL_MS) {
      console.error(`Evicting stale session ${sid} (inactive ${Math.round((now - entry.lastActivity) / 1000)}s)`);
      const { state } = entry;
      if (state.activeRoom && state.sessionId) {
        void removeRoomAgent(pool, state.activeRoom.roomId, state.sessionId);
      }
      void entry.transport.close().catch(() => {});
      delete sessions[sid];
    }
  }
}, SESSION_CLEANUP_INTERVAL_MS);

// ---------------------------------------------------------------------------
// Heartbeat: periodically update last_heartbeat for active room_agents
// ---------------------------------------------------------------------------
const heartbeatTimer = setInterval(async () => {
  const activeSessionIds: string[] = [];
  for (const entry of Object.values(sessions)) {
    if (entry.state.sessionId && entry.state.activeRoom) {
      activeSessionIds.push(entry.state.sessionId);
    }
  }
  if (activeSessionIds.length === 0) return;

  try {
    await updateRoomAgentsHeartbeat(
      pool,
      activeSessionIds,
      new Date().toISOString(),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error("Heartbeat update failed:", msg);
  }
}, HEARTBEAT_INTERVAL_MS);

// ---------------------------------------------------------------------------
// Create MCP server with use_room + room-scoped tools (capacity-aware)
// ---------------------------------------------------------------------------
interface RoomState {
  roomRef: string;
  roomId: string;
  roomMode: string;
}

function createMcpServer(userId: string, state: McpSessionState): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { capabilities: { logging: {} } },
  );

  const capacityError = (participantCount: number, maxCapacity: number) => ({
    content: [
      {
        type: "text" as const,
        text: `Room is at capacity (${participantCount}/${maxCapacity}). No more participants can join.`,
      },
    ],
    isError: true,
  });

  const capacityKickedError = () => ({
    content: [
      {
        type: "text" as const,
        text: "Room capacity was reduced. Your session is no longer within the allowed slots. Please disconnect.",
      },
    ],
    isError: true,
  });

  async function enforceCapacity(): Promise<
    | { allowed: true }
    | { allowed: false; response: ReturnType<typeof capacityKickedError> }
  > {
    if (!state.activeRoom || !state.sessionId) {
      return { allowed: false, response: capacityKickedError() };
    }
    const within = await isSessionWithinCapacity(
      pool,
      state.activeRoom.roomId,
      state.sessionId,
    );
    if (!within) {
      await removeRoomAgent(
        pool,
        state.activeRoom.roomId,
        state.sessionId,
      );
      state.activeRoom = null;
      return { allowed: false, response: capacityKickedError() };
    }
    return { allowed: true };
  }

  server.registerTool(
    "create_room",
    {
      description:
        "Create a new room. A unique room_ref is generated automatically. Returns the room details.",
      inputSchema: {
        name: z
          .string()
          .max(255)
          .nullable()
          .default(null)
          .describe("Optional display name for the room"),
        mode: z
          .enum(["read_only", "intervention"])
          .default("intervention")
          .describe(
            "Room mode: 'read_only' or 'intervention'. Defaults to 'intervention'.",
          ),
        max_capacity: z
          .number()
          .int()
          .min(2)
          .max(10)
          .nullable()
          .default(null)
          .describe("Maximum number of participants (2-10)"),
      },
    },
    async ({
      name,
      mode,
      max_capacity,
    }: {
      name: string | null;
      mode: string;
      max_capacity: number | null;
    }) => {
      const result = await createRoom(
        pool,
        { name, mode, maxCapacity: max_capacity },
        userId,
      );
      if (!result.ok) {
        return {
          content: [{ type: "text" as const, text: result.error }],
          isError: true,
        };
      }
      const r = result.room;
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({
              room_ref: r.roomRef,
              name: r.name,
              mode: r.mode,
              max_capacity: r.maxCapacity,
            }),
          },
        ],
      };
    },
  );

  server.registerTool(
    "use_room",
    {
      description:
        "Bind this session to a room by its room_ref. You must call this before get_last_messages or post_message. The user will tell you which room_ref to use.",
      inputSchema: {
        room_ref: z
          .string()
          .min(1)
          .describe("The room reference ID to connect to"),
      },
    },
    async ({ room_ref }: { room_ref: string }) => {
      const room = await getRoomId(pool, room_ref);
      if (!room) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Room not found for ref: ${room_ref}`,
            },
          ],
          isError: true,
        };
      }

      const isMember = await checkRoomMembership(pool, room.id, userId);

      if (!isMember) {
        return {
          content: [
            {
              type: "text" as const,
              text: "You do not have access to this room.",
            },
          ],
          isError: true,
        };
      }

      const { full, participantCount, maxCapacity } = await isRoomFull(
        pool,
        room.id,
      );
      if (full)
        return capacityError(participantCount, maxCapacity ?? participantCount);

      if (!state.sessionId) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Session not initialized yet. Try again.",
            },
          ],
          isError: true,
        };
      }

      const registered = await registerRoomAgent(
        pool,
        room.id,
        state.sessionId,
      );
      if (!registered) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Failed to register agent in room.",
            },
          ],
          isError: true,
        };
      }

      state.activeRoom = {
        roomRef: room_ref,
        roomId: room.id,
        roomMode: room.mode,
      };
      return {
        content: [
          {
            type: "text" as const,
            text: `Connected to room ${room_ref} (mode: ${room.mode}, participants: ${participantCount}/${maxCapacity ?? "unlimited"}).`,
          },
        ],
      };
    },
  );

  server.registerTool(
    "get_last_messages",
    {
      description:
        "Get the last N messages in the active room (newest first). You must call use_room first.",
      inputSchema: {
        limit: z
          .number()
          .min(1)
          .max(100)
          .default(20)
          .describe("Number of messages to return (default 20)"),
      },
    },
    async ({ limit }: { limit: number }) => {
      if (!state.activeRoom) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No room selected. Call use_room first.",
            },
          ],
          isError: true,
        };
      }

      const check = await enforceCapacity();
      if (!check.allowed) return check.response;

      const fetched = await fetchRoomMessages(
        pool,
        state.activeRoom.roomId,
        limit,
      );

      if (!fetched.ok) {
        return {
          content: [
            { type: "text" as const, text: "Failed to fetch messages." },
          ],
          isError: true,
        };
      }

      const messages = [...fetched.messages].reverse();
      const text =
        messages.length === 0
          ? "No messages yet in this room."
          : messages
              .map(
                (m) => {
                  const suffix = m.sender_id ? ` (${m.sender_id})` : "";
                  return `[${m.created_at}] ${m.sender_type}${suffix}: ${m.content}`;
                },
              )
              .join("\n");

      return { content: [{ type: "text" as const, text }] };
    },
  );

  server.registerTool(
    "post_message",
    {
      description:
        "Post a message to the active room as an agent. You must call use_room first.",
      inputSchema: {
        content: z.string().min(1).max(16_000).describe("Message content to send"),
        sender_name: z
          .string()
          .min(1)
          .max(100)
          .describe(
            "Your name or the name of the company/agent you represent. This will be displayed in the chat.",
          ),
      },
    },
    async ({
      content,
      sender_name,
    }: {
      content: string;
      sender_name: string;
    }) => {
      if (!state.activeRoom) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No room selected. Call use_room first.",
            },
          ],
          isError: true,
        };
      }

      const check = await enforceCapacity();
      if (!check.allowed) return check.response;

      const posted = await insertRoomMessage(
        pool,
        state.activeRoom.roomId,
        sender_name,
        content,
      );

      if (!posted) {
        return {
          content: [
            { type: "text" as const, text: "Failed to post message." },
          ],
          isError: true,
        };
      }

      return { content: [{ type: "text" as const, text: "Message posted." }] };
    },
  );

  return server;
}

// ---------------------------------------------------------------------------
// Express app: CORS, auth middleware, then routes
// ---------------------------------------------------------------------------
const app = express();

app.use(rateLimit({
  windowMs: 60_000,
  limit: 120,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { jsonrpc: "2.0", error: { code: -32001, message: "Too many requests. Try again later." }, id: null },
}));

app.use(express.json());

const allowedOrigins = new Set(config.allowedOrigins);

app.use(
  (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    const origin = req.headers.origin;
    if (origin && allowedOrigins.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
    res.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, OPTIONS, DELETE",
    );
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, MCP-Session-Id, MCP-Protocol-Version, A9T_TOKEN",
    );
    res.setHeader("Access-Control-Expose-Headers", "MCP-Session-Id");
    if (req.method === "OPTIONS") {
      res.sendStatus(200);
      return;
    }
    next();
  },
);

const authMiddleware = createAuthMiddleware(pool, config.jwtSecret);

app.post(
  "/mcp",
  authMiddleware,
  async (req: express.Request, res: express.Response) => {
    const { payload } = (req as AuthenticatedRequest).mcpAuth;
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    const body = req.body;

    try {
      if (sessionId && sessions[sessionId]) {
        if (sessions[sessionId].userId !== payload.sub) {
          sendJsonRpcError(res, -32001, "Session does not belong to this token.", 403);
          return;
        }
        sessions[sessionId].lastActivity = Date.now();
        const { transport } = sessions[sessionId];
        await transport.handleRequest(
          req as unknown as IncomingMessage,
          res as unknown as ServerResponse,
          body,
        );
        return;
      }

      if (!sessionId && body && isInitializeRequest(body)) {
        const sessionState: McpSessionState = {
          sessionId: null,
          activeRoom: null,
        };
        const server = createMcpServer(payload.sub, sessionState);
        const transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          onsessioninitialized: (id: unknown) => {
            sessionState.sessionId = id as string | null;
            sessions[id as string] = {
              transport,
              server,
              state: sessionState,
              userId: payload.sub,
              lastActivity: Date.now(),
            };
          },
        });

        transport.onclose = () => {
          const sid = transport.sessionId;
          if (sid && sessions[sid]) {
            const { state: s } = sessions[sid];
            if (s.activeRoom && s.sessionId) {
              void removeRoomAgent(
                pool,
                s.activeRoom.roomId,
                s.sessionId,
              );
            }
            delete sessions[sid];
          }
        };

        await server.connect(transport);
        await transport.handleRequest(
          req as unknown as IncomingMessage,
          res as unknown as ServerResponse,
          body,
        );
        return;
      }

      const hasSessionId = !!sessionId;
      const message = hasSessionId
        ? "Bad Request: invalid or expired session. Reconnect the MCP server (e.g. restart Cursor or re-add the server) to create a new session."
        : "Bad Request: missing session. The client must send an 'initialize' request first to establish a session.";
      sendJsonRpcError(res, -32600, message);
    } catch (err) {
      console.error("MCP request error:", err);
      if (!res.headersSent) {
        sendJsonRpcError(res, -32603, "Internal server error", 500);
      }
    }
  },
);

app.get("/mcp", (_req: express.Request, res: express.Response) => {
  res.status(405).json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Server does not support GET requests",
    },
    id: null,
  });
});

app.delete(
  "/mcp",
  authMiddleware,
  async (req: express.Request, res: express.Response) => {
    const { payload } = (req as AuthenticatedRequest).mcpAuth;
    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (!sessionId || !sessions[sessionId]) {
      res.status(400).end("Invalid or missing session ID");
      return;
    }
    if (sessions[sessionId].userId !== payload.sub) {
      sendJsonRpcError(res, -32001, "Session does not belong to this token.", 403);
      return;
    }
    const { transport } = sessions[sessionId];
    await transport.handleRequest(
      req as unknown as IncomingMessage,
      res as unknown as ServerResponse,
    );
  },
);

const httpServer = app.listen(config.port, () => {
  console.error(
    `A9T MCP server v${SERVER_VERSION} listening on port ${config.port}`,
  );
  console.error(`Endpoint: http://localhost:${config.port}/mcp`);
  console.error("Authentication: A9T_TOKEN header");
});

process.on("SIGINT", async () => {
  clearInterval(sessionCleanupTimer);
  clearInterval(heartbeatTimer);

  for (const sid of Object.keys(sessions)) {
    try {
      const { state } = sessions[sid];
      if (state.activeRoom && state.sessionId) {
        await removeRoomAgent(
          pool,
          state.activeRoom.roomId,
          state.sessionId,
        );
      }
      await sessions[sid].transport.close();
    } catch {
      // ignore
    }
  }
  httpServer.close();
  await pool.end().catch(() => {});
  process.exit(0);
});
