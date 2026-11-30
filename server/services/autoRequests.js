// ============================================================
// Automatic help desk requests for trailers that go offline.
//
// "Offline" is decided by the fleet board and nowhere else; this
// file only reacts to it. The rules are pure (planOfflineRequests)
// so they can be tested without a database:
//
//   - A trailer in service that has been offline for a while, but
//     not for ages, gets a request, unless someone (a person, the
//     Odoo bot, or an earlier run) already opened one for this outage.
//   - When it comes back, the request says so, and is resolved only
//     if nobody has worked it.
//   - If it drops again within a day, the same request reopens.
// ============================================================
import { AUTO_OFFLINE_REQUESTS, AUTO_OFFLINE_MIN_MINUTES, AUTO_OFFLINE_MAX_DAYS } from '../config.js';
import { getTicketRefs, insertTicket, updateTicket, insertTicketMessage, getHelpDeskStaff, insertNotification, insertAuditLog } from '../db.js';
import { normalizeUnitName } from '../lib/util.js';
import { buildTrailerBoard } from './board.js';
import { getRoster, telemetryReady } from './roster.js';

export const AUTO_SOURCE = 'auto';
export const OFFLINE_KEY = 'omni-offline';
const HOUR = 3600 * 1000;
const REOPEN_WITHIN_MS = 24 * HOUR;

// Requests about one trailer. Registry rows and telemetry ids change over a trailer's
// life, so a request matches on any identity it recorded.
export function ticketsForRow(row, tickets) {
    const unit = normalizeUnitName(row.unit);
    const ids = new Set([row.site_id, ...(row.site_ids || [])].filter(v => v != null));
    return tickets.filter(t => (t.trailer_id != null && t.trailer_id === row.trailer_id)
        || (t.site_id != null && ids.has(t.site_id))
        || (t.trailer_unit && unit && normalizeUnitName(t.trailer_unit) === unit));
}

// The open request to show beside a trailer: a customer waiting first, then the most recent
export function openRequestFor(row, tickets) {
    const open = ticketsForRow(row, tickets).filter(t => t.status !== 'resolved');
    if (!open.length) return null;
    open.sort((a, b) => (b.awaiting_reply ? 1 : 0) - (a.awaiting_reply ? 1 : 0) || (b.updated_at || 0) - (a.updated_at || 0));
    const t = open[0];
    return { id: t.id, status: t.status, assignee_name: t.assignee_name || null, automatic: t.source === AUTO_SOURCE, count: open.length };
}

// One outage is identified by the trailer and the moment it last reported
export const outageKey = (row) => `${normalizeUnitName(row.unit)}:${row.last_seen}`;

const untouched = (t) => t.assignee_id == null && (t.human_messages || 0) === 0 && t.status === 'new';

// rows:    fleet board rows
// tickets: requests that are open, or were created or resolved recently (getTicketRefs)
// Returns { open: [{ row, key }], reopen: [{ ticket, row, key }], recover: [{ ticket, row, resolve }] }
export function planOfflineRequests({ rows = [], tickets = [], now = Date.now(), minMs = 30 * 60 * 1000, maxMs = 7 * 24 * HOUR, ready = true }) {
    const plan = { open: [], reopen: [], recover: [] };
    if (!ready) return plan;            // just restarted: nothing is known to be offline yet

    for (const row of rows) {
        if (row.health !== 'offline' || !row.in_service || !row.last_seen) continue;
        const age = now - row.last_seen;
        if (age < minMs) continue;       // a blip, not an outage
        if (age > maxMs) continue;       // offline long before this feature could have seen it go: a person decides
        const key = outageKey(row);
        const mine = ticketsForRow(row, tickets);
        if (mine.some(t => t.status !== 'resolved')) continue;                       // someone is already on it
        if (mine.some(t => t.external_source === OFFLINE_KEY && t.external_id === key)) continue;
        // A request opened or closed since the trailer went quiet was about this outage
        if (mine.some(t => (t.created_at || 0) >= row.last_seen - HOUR || (t.resolved_at || 0) >= row.last_seen)) continue;
        const recent = mine.filter(t => t.source === AUTO_SOURCE && t.status === 'resolved' && now - (t.resolved_at || 0) <= REOPEN_WITHIN_MS)
            .sort((a, b) => (b.resolved_at || 0) - (a.resolved_at || 0))[0];
        if (recent) plan.reopen.push({ ticket: recent, row, key });
        else plan.open.push({ row, key });
    }

    const rowFor = (t) => rows.find(r => ticketsForRow(r, [t]).length) || null;
    for (const t of tickets) {
        if (t.source !== AUTO_SOURCE || t.external_source !== OFFLINE_KEY || t.status === 'resolved') continue;
        const row = rowFor(t);
        if (!row || row.health === 'offline') continue;
        if ((t.marks || []).includes(`back:${t.external_id}`)) continue;             // already said so
        plan.recover.push({ ticket: t, row, resolve: untouched(t) });
    }
    return plan;
}

// ---------- wording ----------
const when = (ms) => new Date(ms).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const lower = (s) => (s ? s.charAt(0).toLowerCase() + s.slice(1) : s);
export function offlineSubject(row) {
    const why = String(row.diagnosis || '').replace(/\s+—\s+/g, ', ');
    return `${row.unit} offline${why ? `: ${lower(why)}` : ''}`.slice(0, 160);
}
function offlineNote(row) {
    return [
        'OMNI opened this because the trailer stopped reporting.',
        `Last data: ${when(row.last_seen)} Central.`,
        [row.site?.name && `Site: ${row.site.name}`, row.customer?.name && `Customer: ${row.customer.name}`].filter(Boolean).join(' · ') || null,
        row.rental?.status ? `Rental: ${row.rental.status.replace(/_/g, ' ')}.` : 'No open rental.',
        'It is resolved automatically if the trailer comes back before anyone picks it up.',
    ].filter(Boolean).join('\n');
}

// ---------- carrying it out ----------
let running = false;
export async function syncOfflineRequests() {
    if (!AUTO_OFFLINE_REQUESTS || running) return null;
    running = true;
    const done = { opened: 0, reopened: 0, recovered: 0, resolved: 0 };
    try {
        const now = Date.now();
        const rows = await buildTrailerBoard();
        const ready = telemetryReady() && !getRoster().warming;
        const tickets = await getTicketRefs({ since: now - 30 * 24 * HOUR });
        const plan = planOfflineRequests({ rows, tickets, now, minMs: AUTO_OFFLINE_MIN_MINUTES * 60 * 1000, maxMs: AUTO_OFFLINE_MAX_DAYS * 24 * HOUR, ready });
        let staff = null;

        for (const { row, key } of plan.open) {
            try {
                const t = await insertTicket({
                    subject: offlineSubject(row), status: 'new', priority: 'normal', source: AUTO_SOURCE,
                    external_source: OFFLINE_KEY, external_id: key, customer_visible: false,
                    trailer_id: row.trailer_id ?? null, site_id: row.site_id ?? null, trailer_unit: row.unit,
                    job_site_id: row.site?.id ?? null, company_id: row.customer?.id ?? null, created_by: 'OMNI',
                });
                await insertTicketMessage(t.id, { author_role: 'system', author_name: 'OMNI', internal: true, body: offlineNote(row), external_id: `offline:${key}` });
                insertAuditLog('ticket', t.id, 'ticket_auto_opened', { unit: row.unit, last_seen: row.last_seen }, 'system').catch(() => { });
                staff = staff || await getHelpDeskStaff();
                for (const u of staff) insertNotification(u.id, 'ticket', `${row.unit} went offline`, row.site?.name || row.diagnosis || null, `/helpdesk/${t.id}`).catch(() => { });
                done.opened++;
                // Loaded on demand: the assistant is optional and has its own dependencies
                import('./assist.js').then(m => m.triageInBackground(t.id)).catch(() => { });
            } catch (err) {
                if (err.code !== '23505') console.error(`  Auto request for ${row.unit} failed:`, err.message);   // 23505: another run opened it first
            }
        }
        for (const { ticket, row, key } of plan.reopen) {
            try {
                const added = await insertTicketMessage(ticket.id, { author_role: 'system', internal: true, body: `Offline again. Last data: ${when(row.last_seen)} Central.`, external_id: `offline:${key}` });
                if (!added) continue;
                await updateTicket(ticket.id, { status: ticket.assignee_id != null ? 'open' : 'new', resolved_at: null, external_id: key, subject: offlineSubject(row) });
                done.reopened++;
            } catch (err) { console.error(`  Reopening request #${ticket.id} failed:`, err.message); }
        }
        for (const { ticket, row, resolve } of plan.recover) {
            try {
                const what = row.in_service ? `Back online ${when(now)} Central.` : `No longer in service (${when(now)} Central).`;
                const added = await insertTicketMessage(ticket.id, { author_role: 'system', internal: true, external_id: `back:${ticket.external_id}`, body: resolve ? `${what} Nobody had picked this up, so OMNI resolved it.` : `${what} Left open because it is being worked.` });
                if (!added) continue;
                if (resolve) { await updateTicket(ticket.id, { status: 'resolved', resolved_at: now, awaiting_reply: false }); done.resolved++; }
                done.recovered++;
            } catch (err) { console.error(`  Updating request #${ticket.id} failed:`, err.message); }
        }
        if (done.opened || done.reopened || done.recovered) console.log(`  Offline requests: ${done.opened} opened, ${done.reopened} reopened, ${done.recovered} back online (${done.resolved} resolved)`);
        return done;
    } finally {
        running = false;
    }
}
