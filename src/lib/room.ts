import type { Pool } from "pg";

export interface RoomInfo {
  id: string;
  mode: string;
  max_capacity: number | null;
  agent_count: number;
  participant_count: number;
}

export async function getRoomId(
  pool: Pool,
  roomRef: string,
): Promise<RoomInfo | null> {
  const { rows } = await pool.query<{
    id: string;
    mode: string;
    max_capacity: number | null;
    agent_count: string | number;
    participant_count: string | number | null;
  }>(
    `SELECT id, mode, max_capacity, agent_count,
            COALESCE(participant_count, 0)::int AS participant_count
     FROM rooms WHERE room_ref = $1`,
    [roomRef],
  );
  const data = rows[0];
  if (!data) return null;
  return {
    id: data.id,
    mode: data.mode,
    max_capacity: data.max_capacity,
    agent_count: Number(data.agent_count),
    participant_count: Number(data.participant_count ?? 0),
  };
}

export async function isRoomFull(
  pool: Pool,
  roomId: string,
): Promise<{ full: boolean; participantCount: number; maxCapacity: number | null }> {
  const { rows } = await pool.query<{
    max_capacity: number | null;
    participant_count: string | number | null;
  }>(
    `SELECT max_capacity, COALESCE(participant_count, 0)::int AS participant_count
     FROM rooms WHERE id = $1`,
    [roomId],
  );
  const data = rows[0];
  if (!data) return { full: true, participantCount: 0, maxCapacity: null };

  const max = data.max_capacity;
  const count = Number(data.participant_count ?? 0);

  if (max === null)
    return { full: false, participantCount: count, maxCapacity: null };
  return { full: count >= max, participantCount: count, maxCapacity: max };
}

/**
 * Returns true if this session is among the first `max_capacity` agents
 * (by connected_at). Used to enforce capacity after it has been reduced.
 */
export async function isSessionWithinCapacity(
  pool: Pool,
  roomId: string,
  sessionId: string,
): Promise<boolean> {
  const { rows: roomRows } = await pool.query<{ max_capacity: number | null }>(
    `SELECT max_capacity FROM rooms WHERE id = $1`,
    [roomId],
  );
  const room = roomRows[0];
  if (!room) return false;
  const max = room.max_capacity;
  if (max === null) return true;

  const { rows: agents } = await pool.query<{ session_id: string }>(
    `SELECT session_id FROM room_agents
     WHERE room_id = $1
     ORDER BY connected_at ASC
     LIMIT $2`,
    [roomId, max],
  );

  if (!agents?.length) return false;
  return agents.some((a) => a.session_id === sessionId);
}

export async function registerRoomAgent(
  pool: Pool,
  roomId: string,
  sessionId: string,
): Promise<boolean> {
  try {
    await pool.query(
      `INSERT INTO room_agents (room_id, session_id)
       VALUES ($1, $2)
       ON CONFLICT (room_id, session_id) DO NOTHING`,
      [roomId, sessionId],
    );
    return true;
  } catch (e) {
    console.error("registerRoomAgent:", e);
    return false;
  }
}

export async function removeRoomAgent(
  pool: Pool,
  roomId: string,
  sessionId: string,
): Promise<void> {
  await pool.query(
    `DELETE FROM room_agents WHERE room_id = $1 AND session_id = $2`,
    [roomId, sessionId],
  );
}

export async function updateRoomAgentsHeartbeat(
  pool: Pool,
  sessionIds: string[],
  heartbeatIso: string,
): Promise<void> {
  if (sessionIds.length === 0) return;
  await pool.query(
    `UPDATE room_agents SET last_heartbeat = $1
     WHERE session_id::text = ANY($2::text[])`,
    [heartbeatIso, sessionIds],
  );
}

export async function checkRoomMembership(
  pool: Pool,
  roomId: string,
  userId: string,
): Promise<boolean> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM room_members
     WHERE room_id = $1 AND user_id = $2
     LIMIT 1`,
    [roomId, userId],
  );
  return rows.length > 0;
}

export interface MessageRow {
  sender_id: string | null;
  sender_type: string;
  content: string;
  created_at: string;
}

export async function fetchRoomMessages(
  pool: Pool,
  roomId: string,
  limit: number,
): Promise<{ ok: true; messages: MessageRow[] } | { ok: false }> {
  try {
    const { rows } = await pool.query<MessageRow>(
      `SELECT sender_type, sender_id, content, created_at
       FROM messages
       WHERE room_id = $1
       ORDER BY created_at DESC
       LIMIT $2`,
      [roomId, limit],
    );
    return { ok: true, messages: rows };
  } catch (e) {
    console.error("fetchRoomMessages:", e);
    return { ok: false };
  }
}

export async function insertRoomMessage(
  pool: Pool,
  roomId: string,
  senderName: string,
  content: string,
): Promise<boolean> {
  try {
    await pool.query(
      `INSERT INTO messages (room_id, sender_type, sender_id, content)
       VALUES ($1, 'agent', $2, $3)`,
      [roomId, senderName, content],
    );
    return true;
  } catch (e) {
    console.error("insertRoomMessage:", e);
    return false;
  }
}

export interface CreateRoomParams {
  name?: string | null;
  mode?: string;
  maxCapacity?: number | null;
}

export interface CreateRoomResult {
  id: string;
  roomRef: string;
  name: string | null;
  mode: string;
  maxCapacity: number | null;
}

export async function createRoom(
  pool: Pool,
  params: CreateRoomParams,
  userId: string,
): Promise<{ ok: true; room: CreateRoomResult } | { ok: false; error: string }> {
  const { name = null, mode = "intervention", maxCapacity = null } = params;

  try {
    const { rows } = await pool.query<{
      id: string;
      room_ref: string;
      name: string | null;
      mode: string;
      max_capacity: number | null;
    }>(
      `INSERT INTO rooms (created_by, name, mode, max_capacity)
       VALUES ($1, $2, $3, $4)
       RETURNING id, room_ref, name, mode, max_capacity`,
      [userId, name, mode, maxCapacity ?? 10],
    );
    const data = rows[0];
    if (!data) {
      return { ok: false, error: "Failed to create room." };
    }
    return {
      ok: true,
      room: {
        id: data.id,
        roomRef: data.room_ref,
        name: data.name,
        mode: data.mode,
        maxCapacity: data.max_capacity,
      },
    };
  } catch (e) {
    const msg = e instanceof Error ? e.message : "Failed to create room.";
    return { ok: false, error: msg };
  }
}
