import type { Request, Response, NextFunction } from "express";
import type { Pool } from "pg";
import { validateToken, type McpTokenPayload } from "./auth.js";
import { sendJsonRpcError } from "./errors.js";

export interface AuthenticatedRequest extends Request {
  mcpAuth: {
    payload: McpTokenPayload;
    tokenRowId: string | null;
  };
}

/**
 * Express middleware that validates the JWT, checks revocation against
 * mcp_tokens, and updates last_used_at. Attaches the validated payload
 * to `req.mcpAuth` for downstream handlers.
 */
export function createAuthMiddleware(pool: Pool, jwtSecret: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const auth = await validateToken(req, jwtSecret);
    if (!auth.valid) {
      sendJsonRpcError(res, -32001, auth.message ?? "Unauthorized", 401);
      return;
    }

    let tokenRowId: string | null = null;

    if (auth.payload?.jti) {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM mcp_tokens
         WHERE jti = $1 AND revoked_at IS NULL
         LIMIT 1`,
        [auth.payload.jti],
      );

      if (!rows[0]) {
        sendJsonRpcError(res, -32001, "Token has been revoked.", 401);
        return;
      }
      tokenRowId = rows[0].id;
    }

    if (tokenRowId) {
      pool
        .query(`UPDATE mcp_tokens SET last_used_at = $1 WHERE id = $2`, [
          new Date().toISOString(),
          tokenRowId,
        ])
        .catch((err: Error) => {
          console.error("Failed to update mcp_tokens last_used_at:", err.message);
        });
    }

    if (!auth.payload) {
      sendJsonRpcError(res, -32001, "Invalid token payload.", 401);
      return;
    }

    const authenticatedReq = req as AuthenticatedRequest;
    authenticatedReq.mcpAuth = {
      payload: auth.payload,
      tokenRowId,
    };

    next();
  };
}
