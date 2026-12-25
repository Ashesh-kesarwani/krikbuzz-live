import { z } from 'zod';
import type { ChatMessage } from '@krikbuzz/shared';
import { getPool, withTransaction, type Queryable } from '../../db/pool';
import { tooManyRequests, unprocessable } from '../../http/errors';
import { ensureMatchExists } from '../matches/state';
import { ModerationService } from './moderation';

export const CHAT_WINDOW_SECONDS = 10;
export const CHAT_MAX_MESSAGES = 5;

export const chatMessageSchema = z.object({
  text: z
    .string()
    .trim()
    .min(1, 'Message cannot be empty')
    .max(280, 'Message must be at most 280 characters'),
});

export type ChatMessageInput = z.infer<typeof chatMessageSchema>;

export interface ChatSender {
  id: string;
  name: string;
}

interface ChatRow {
  id: number;
  match_id: string;
  user_id: string;
  name: string;
  text: string;
  created_at: Date;
}

function mapChatRow(row: ChatRow): ChatMessage {
  return {
    id: row.id,
    matchId: row.match_id,
    userId: row.user_id,
    name: row.name,
    text: row.text,
    createdAt: row.created_at.toISOString(),
  };
}

export interface SendChatOptions {
  moderation?: ModerationService;
}

/**
 * Moderate and store one chat message.
 *
 * Rate limit: at most 5 accepted messages per user per match in a rolling 10 s window.
 * A per-user transaction advisory lock serializes concurrent sends so the count-then-insert
 * cannot overrun. Only stored (accepted) messages count: moderation rejections happen
 * before the transaction and are never stored.
 *
 * The 6th accepted attempt raises 429 with a Retry-After header (see errorHandler).
 */
export async function sendChatMessage(
  matchId: string,
  sender: ChatSender,
  rawText: string,
  options: SendChatOptions = {},
): Promise<ChatMessage> {
  const text = chatMessageSchema.parse({ text: rawText }).text;
  await ensureMatchExists(matchId);

  const moderation = options.moderation ?? new ModerationService();
  const decision = await moderation.check(text);
  if (!decision.allowed) {
    throw unprocessable('MODERATION_REJECTED', 'Message contains abusive language and was not sent');
  }

  return withTransaction(async (client) => {
    // Per-user advisory transaction lock: concurrent sends from one fan are processed one at a time.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`krikbuzz:chat-rate:${sender.id}`]);

    const window = await client.query<{ count: number; retry_after: number | null }>(
      `SELECT COUNT(*)::int AS count,
              CEIL(EXTRACT(EPOCH FROM (
                COALESCE(MIN(created_at) + interval '10 seconds' - clock_timestamp(), interval '0')
              )))::int AS retry_after
         FROM chat_messages
        WHERE user_id = $1
          AND match_id = $2
          AND created_at > clock_timestamp() - interval '10 seconds'`,
      [sender.id, matchId],
    );
    const recent = window.rows[0];
    if ((recent?.count ?? 0) >= CHAT_MAX_MESSAGES) {
      const retryAfter = Math.max(1, recent?.retry_after ?? CHAT_WINDOW_SECONDS);
      throw tooManyRequests(
        'You are sending messages too fast. Please wait a moment and try again.',
        { retryAfter },
        { 'Retry-After': String(retryAfter) },
      );
    }

    // created_at uses clock_timestamp() (acceptance time) so queued transactions fall in
    // the rolling window at the moment they are actually stored, not when they began.
    const inserted = await client.query<{ id: number; created_at: Date }>(
      `INSERT INTO chat_messages (match_id, user_id, text, created_at)
       VALUES ($1, $2, $3, clock_timestamp())
       RETURNING id, created_at`,
      [matchId, sender.id, text],
    );
    const row = inserted.rows[0]!;
    return {
      id: row.id,
      matchId,
      userId: sender.id,
      name: sender.name,
      text,
      createdAt: row.created_at.toISOString(),
    };
  });
}

export interface ListChatOptions {
  limit?: number;
}

/** Most recent accepted chat messages in chronological order (oldest -> newest). */
export async function listChatMessages(
  matchId: string,
  options: ListChatOptions = {},
  db: Queryable = getPool(),
): Promise<ChatMessage[]> {
  await ensureMatchExists(matchId, db);
  const limit = options.limit ?? 50;
  const result = await db.query<ChatRow>(
    `SELECT recent.id, recent.match_id, recent.user_id, recent.name, recent.text, recent.created_at
       FROM (
         SELECT c.id, c.match_id, c.user_id, u.name, c.text, c.created_at
           FROM chat_messages c
           JOIN users u ON u.id = c.user_id
          WHERE c.match_id = $1
          ORDER BY c.id DESC
          LIMIT $2
       ) recent
      ORDER BY recent.id ASC`,
    [matchId, limit],
  );
  return result.rows.map(mapChatRow);
}
