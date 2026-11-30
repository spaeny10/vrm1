// ============================================================
// Help desk storage: requests (tickets) and their message threads.
// ============================================================
import { pool } from './core.js';

const SELECT = `
    SELECT t.*, js.name AS job_site_name, CASE WHEN lower(js.odoo_job_name) = lower(js.name) THEN NULL ELSE js.odoo_job_name END AS job_site_job, c.name AS company_name, u.display_name AS assignee_name,
           (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id)::int AS message_count,
           (SELECT m.body FROM ticket_messages m
             WHERE m.ticket_id = t.id AND NOT m.internal AND m.author_role <> 'system'
             ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_public_message
      FROM tickets t
      LEFT JOIN job_sites js ON js.id = t.job_site_id
      LEFT JOIN companies c ON c.id = t.company_id
      LEFT JOIN users u ON u.id = t.assignee_id`;

// Unanswered customers first, then unassigned, then the most recently touched
const ORDER = `ORDER BY (t.status = 'resolved'), t.awaiting_reply DESC, (t.priority = 'urgent') DESC, t.updated_at DESC`;

const TICKET_FIELDS = [
    'subject', 'status', 'priority', 'source', 'customer_visible', 'job_site_id', 'company_id',
    'trailer_id', 'site_id', 'trailer_unit', 'requester_user_id', 'requester_name', 'requester_email',
    'requester_phone', 'assignee_id', 'maintenance_log_id', 'awaiting_reply', 'customer_unread',
    'created_by', 'first_response_at', 'resolved_at', 'updated_at',
    'external_source', 'external_id', 'external_url',
];

export async function insertTicket(t) {
    if (!pool) return null;
    const now = t.created_at || Date.now();
    const row = { status: 'new', priority: 'normal', source: 'staff', ...t, updated_at: now };
    const cols = TICKET_FIELDS.filter(k => row[k] !== undefined);
    const result = await pool.query(
        `INSERT INTO tickets (${cols.join(', ')}, created_at)
         VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}, $${cols.length + 1}) RETURNING id`,
        [...cols.map(k => row[k]), now]
    );
    return getTicket(result.rows[0].id);
}

export async function getTicket(id) {
    if (!pool) return null;
    const result = await pool.query(`${SELECT} WHERE t.id = $1`, [id]);
    return result.rows[0] || null;
}

// Open requests, plus ones resolved recently enough to still be looked up
export async function listTickets({ resolvedSince = Date.now() - 60 * 86400000, limit = 300 } = {}) {
    if (!pool) return [];
    const result = await pool.query(
        `${SELECT} WHERE t.status <> 'resolved' OR t.resolved_at >= $1 OR t.resolved_at IS NULL ${ORDER} LIMIT $2`,
        [resolvedSince, limit]
    );
    return result.rows;
}

// What a customer may see: requests they raised, and requests raised for them on their sites.
// Requests imported from another help desk are left out: whoever raised those (a monitoring
// partner, say) is not necessarily the site's customer.
export async function listTicketsForCustomer(userId, jobSiteIds = []) {
    if (!pool) return [];
    const result = await pool.query(
        `${SELECT} WHERE t.requester_user_id = $1
            OR (t.customer_visible AND t.external_source IS NULL AND t.job_site_id = ANY($2::int[]))
         ORDER BY (t.status = 'resolved'), t.updated_at DESC LIMIT 200`,
        [userId, jobSiteIds]
    );
    return result.rows;
}

export async function updateTicket(id, patch) {
    if (!pool) return null;
    const cols = TICKET_FIELDS.filter(k => patch[k] !== undefined);
    if (cols.length === 0) return getTicket(id);
    if (!cols.includes('updated_at')) { cols.push('updated_at'); patch = { ...patch, updated_at: Date.now() }; }
    await pool.query(
        `UPDATE tickets SET ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE id = $1`,
        [id, ...cols.map(k => patch[k])]
    );
    return getTicket(id);
}

export async function insertTicketMessage(ticketId, m) {
    if (!pool) return null;
    const result = await pool.query(
        `INSERT INTO ticket_messages (ticket_id, author_user_id, author_name, author_role, body, internal, created_at, external_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (ticket_id, external_id) WHERE external_id IS NOT NULL DO NOTHING
         RETURNING *`,
        [ticketId, m.author_user_id ?? null, m.author_name || null, m.author_role || 'staff', m.body, !!m.internal, m.created_at || Date.now(), m.external_id ?? null]
    );
    // An imported message that is already here comes back as null
    return result.rows[0] || null;
}

export async function getTicketMessages(ticketId, { publicOnly = false } = {}) {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT * FROM ticket_messages WHERE ticket_id = $1 ${publicOnly ? 'AND NOT internal' : ''} ORDER BY created_at ASC, id ASC`,
        [ticketId]
    );
    return result.rows;
}

export async function getTicketCounts(userId) {
    const empty = { open: 0, unassigned: 0, needs_reply: 0, needs_action: 0, mine: 0, waiting: 0 };
    if (!pool) return empty;
    const result = await pool.query(
        `SELECT COUNT(*)::int AS open,
                COUNT(*) FILTER (WHERE assignee_id IS NULL)::int AS unassigned,
                COUNT(*) FILTER (WHERE awaiting_reply)::int AS needs_reply,
                COUNT(*) FILTER (WHERE awaiting_reply OR assignee_id IS NULL)::int AS needs_action,
                COUNT(*) FILTER (WHERE assignee_id = $1)::int AS mine,
                COUNT(*) FILTER (WHERE status = 'waiting')::int AS waiting
           FROM tickets WHERE status <> 'resolved'`,
        [userId ?? -1]
    );
    return result.rows[0] || empty;
}

// Requests that came from another system, with what is needed to add to them safely:
// which of its messages are already here, and whether anyone has worked the request in OMNI
export async function getExternalTickets(source) {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT t.*,
                (SELECT array_agg(m.external_id) FROM ticket_messages m WHERE m.ticket_id = t.id AND m.external_id IS NOT NULL) AS message_external_ids,
                (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id AND m.external_id IS NULL)::int AS native_messages
           FROM tickets t WHERE t.external_source = $1`,
        [source]
    );
    return result.rows;
}

// Requests about trailers that are open, or were opened or closed since `since`: enough to
// tell whether a trailer already has a request, and whether anyone has worked it
export async function getTicketRefs({ since = 0, openOnly = false } = {}) {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT t.id, t.subject, t.status, t.source, t.external_source, t.external_id, t.trailer_id, t.site_id, t.trailer_unit,
                t.assignee_id, u.display_name AS assignee_name, t.awaiting_reply, t.created_at, t.updated_at, t.resolved_at,
                (SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = t.id AND m.author_role <> 'system' AND m.external_id IS NULL)::int AS human_messages,
                (SELECT array_agg(m.external_id) FROM ticket_messages m WHERE m.ticket_id = t.id AND m.external_id IS NOT NULL) AS marks
           FROM tickets t LEFT JOIN users u ON u.id = t.assignee_id
          WHERE (t.trailer_id IS NOT NULL OR t.site_id IS NOT NULL OR t.trailer_unit IS NOT NULL)
            AND (t.status <> 'resolved' ${openOnly ? '' : 'OR t.created_at >= $1 OR t.resolved_at >= $1'})`,
        openOnly ? [] : [since]
    );
    return result.rows;
}

// Open requests nobody has tied to a trailer or a site, with the marks earlier runs left.
// Only requests the site's customer could never see in the portal: imported ones, and internal ones.
export async function getUnplacedTickets() {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT t.id, t.subject, t.company_id, t.updated_at,
                (SELECT array_agg(m.external_id) FROM ticket_messages m WHERE m.ticket_id = t.id AND m.external_id IS NOT NULL) AS marks
           FROM tickets t
          WHERE t.status <> 'resolved' AND t.job_site_id IS NULL AND t.trailer_id IS NULL AND t.site_id IS NULL AND t.trailer_unit IS NULL
            AND (t.external_source IS NOT NULL OR NOT t.customer_visible)
          ORDER BY t.id`
    );
    return result.rows;
}

// Open requests carrying a mark an earlier automatic step left (a message with that external id)
export async function getMarkedOpenTickets(mark) {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT t.id, t.subject, t.job_site_id, t.company_id, t.updated_at, c.name AS company_name
           FROM tickets t LEFT JOIN companies c ON c.id = t.company_id
          WHERE t.status <> 'resolved' AND EXISTS (SELECT 1 FROM ticket_messages m WHERE m.ticket_id = t.id AND m.external_id = $1)
          ORDER BY t.id`,
        [mark]
    );
    return result.rows;
}

// Correct how an imported requester is named, on the request and on the messages they wrote
export async function renameImportedRequester(ticketId, oldName, newName, newEmail) {
    if (!pool) return;
    await pool.query(
        `UPDATE tickets SET requester_name = $2,
                requester_email = CASE WHEN requester_email IS NULL OR requester_email LIKE '%<%' THEN $3 ELSE requester_email END
          WHERE id = $1`,
        [ticketId, newName, newEmail || null]
    );
    await pool.query(
        'UPDATE ticket_messages SET author_name = $3 WHERE ticket_id = $1 AND author_name = $2 AND external_id IS NOT NULL',
        [ticketId, oldName, newName]
    );
}

// Requests a person copied over from Odoo by hand, recognised by the note they left
export async function findHandMigratedTickets() {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT DISTINCT ON (t.id) t.id, t.updated_at, substring(m.body from 'Migrated from Odoo ticket #([0-9]+)') AS odoo_id
           FROM tickets t JOIN ticket_messages m ON m.ticket_id = t.id
          WHERE t.external_id IS NULL AND m.body ~ 'Migrated from Odoo ticket #[0-9]+'
          ORDER BY t.id, m.id`
    );
    return result.rows;
}

// The people who work requests: active admins and technicians
export async function getHelpDeskStaff() {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT id, display_name, email, role FROM users
          WHERE active IS NOT FALSE AND role IN ('admin', 'technician') ORDER BY display_name`
    );
    return result.rows;
}
