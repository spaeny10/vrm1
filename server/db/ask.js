// ============================================================
// Ask the fleet: each person's conversations with the assistant.
// A conversation belongs to one user; nobody else can read it.
// ============================================================
import { pool } from './core.js';

export async function listAskConversations(userId, limit = 100) {
    if (!pool) return [];
    const r = await pool.query(
        `SELECT c.id, c.title, c.created_at, c.updated_at,
                (SELECT COUNT(*) FROM ask_messages m WHERE m.conversation_id = c.id AND m.role = 'user')::int AS questions
           FROM ask_conversations c WHERE c.user_id = $1 ORDER BY c.updated_at DESC LIMIT $2`,
        [userId, limit]
    );
    return r.rows.map(c => ({ ...c, created_at: Number(c.created_at), updated_at: Number(c.updated_at) }));
}

export async function getAskConversation(id, userId) {
    if (!pool || !Number.isInteger(id)) return null;
    const r = await pool.query(`SELECT id, title, created_at, updated_at FROM ask_conversations WHERE id = $1 AND user_id = $2`, [id, userId]);
    const c = r.rows[0];
    return c ? { ...c, created_at: Number(c.created_at), updated_at: Number(c.updated_at) } : null;
}

export async function getAskMessages(conversationId) {
    if (!pool) return [];
    const r = await pool.query(`SELECT id, role, content, sql, data, note, created_at FROM ask_messages WHERE conversation_id = $1 ORDER BY id`, [conversationId]);
    return r.rows;
}

export async function createAskConversation(userId, title, now = Date.now()) {
    const r = await pool.query(
        `INSERT INTO ask_conversations (user_id, title, created_at, updated_at) VALUES ($1, $2, $3, $3) RETURNING id, title, created_at, updated_at`,
        [userId, title, now]
    );
    return { ...r.rows[0], created_at: now, updated_at: now };
}

// A question and its answer go in together, in order. Returns the two rows.
export async function addAskExchange(conversationId, { question, answer, sql = null, data = null, note = null }, now = Date.now()) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const q = await client.query(
            `INSERT INTO ask_messages (conversation_id, role, content, created_at) VALUES ($1, 'user', $2, $3) RETURNING *`,
            [conversationId, question, now]
        );
        const a = await client.query(
            `INSERT INTO ask_messages (conversation_id, role, content, sql, data, note, created_at) VALUES ($1, 'assistant', $2, $3, $4, $5, $6) RETURNING *`,
            [conversationId, answer, sql, data == null ? null : JSON.stringify(data), note, now + 1]
        );
        await client.query(`UPDATE ask_conversations SET updated_at = $2 WHERE id = $1`, [conversationId, now + 1]);
        await client.query('COMMIT');
        return [q.rows[0], a.rows[0]];
    } catch (err) {
        await client.query('ROLLBACK').catch(() => { });
        throw err;
    } finally {
        client.release();
    }
}

export async function deleteAskConversation(id, userId) {
    if (!pool || !Number.isInteger(id)) return false;
    const r = await pool.query(`DELETE FROM ask_conversations WHERE id = $1 AND user_id = $2`, [id, userId]);
    return r.rowCount > 0;
}
