// ============================================================
// Help desk import: write Odoo's open tickets into OMNI's help desk.
//
// Works from the mirror (odooSync has already copied the tickets and
// their messages) and writes through the database layer directly, so
// importing never sends an email or a notification. Safe to run again
// and again: every ticket and message carries its Odoo id, and one
// that is already here is left alone.
// ============================================================
import { ODOO_URL, ODOO_STAFF_DOMAINS } from '../config.js';
import {
    getOdooRecords, getHelpDeskStaff, getExternalTickets, findHandMigratedTickets,
    insertTicket, updateTicket, insertTicketMessage, insertAuditLog, renameImportedRequester, getTicketRefs,
} from '../db.js';
import { buildTrailerBoard } from './board.js';
import { applyMessage } from './helpdesk.js';
import { planTicketImport, ODOO_SOURCE } from './odooTickets.js';
import { m2oId } from './odooMap.js';
import { normalizeUnitName } from '../lib/util.js';

const audit = (id, action, details) => insertAuditLog('ticket', id, action, details, 'odoo-sync').catch(() => { });

export async function importOdooTickets({ maxNew = 100 } = {}) {
    const result = { open_in_odoo: 0, imported: 0, messages_added: 0, closed: 0, flagged: 0, linked: 0, waiting: 0, repaired: 0, merged: 0, errors: [] };
    const [all, messages, users, staff, rows] = await Promise.all([
        getOdooRecords('helpdesk.ticket', { includeMissing: true }),
        getOdooRecords('mail.message'),
        getOdooRecords('res.users'),
        getHelpDeskStaff(),
        buildTrailerBoard(),
    ]);
    const open = all.filter(t => t._missing_since == null);
    const gone = all.filter(t => t._missing_since != null);
    result.open_in_odoo = open.length;

    const byTicket = new Map();
    for (const m of messages) {
        if (!byTicket.has(m.res_id)) byTicket.set(m.res_id, []);
        byTicket.get(m.res_id).push(m);
    }
    const ctx = { users: new Map(users.map(u => [u.id, u])), staff, rows, staffDomains: ODOO_STAFF_DOMAINS, baseUrl: ODOO_URL };

    // A ticket someone already moved over by hand is linked, not imported twice
    const already = new Set((await getExternalTickets(ODOO_SOURCE)).map(t => t.external_id));
    for (const t of await findHandMigratedTickets()) {
        const source = all.find(o => String(o.id) === t.odoo_id);
        if (!source || already.has(t.odoo_id)) continue;   // unknown ticket, or its copy is already here
        already.add(t.odoo_id);
        const url = `${ODOO_URL.replace(/\/+$/, '')}/odoo/helpdesk/${m2oId(source.team_id) ?? 0}/tickets/${source.id}`;
        await updateTicket(t.id, { external_source: ODOO_SOURCE, external_id: t.odoo_id, external_url: url, updated_at: t.updated_at });
        audit(t.id, 'odoo_ticket_linked', { odoo_id: t.odoo_id });
        result.linked++;
    }

    const existing = new Map((await getExternalTickets(ODOO_SOURCE)).map(t => [t.external_id, t]));
    const openByUnit = new Map((await getTicketRefs({ openOnly: true })).filter(t => t.trailer_unit).map(t => [normalizeUnitName(t.trailer_unit), t]));

    for (const o of open) {
        try {
            const plan = planTicketImport(o, byTicket.get(o.id) || [], ctx);
            const mine = existing.get(plan.external_id);
            if (!mine) {
                // The bot reporting an outage OMNI already has a request for: note it there, don't open a second
                const already = /^\s*\[bot\]/i.test(o.name || '') && plan.ticket.trailer_unit ? openByUnit.get(normalizeUnitName(plan.ticket.trailer_unit)) : null;
                if (already) {
                    const added = await insertTicketMessage(already.id, { external_id: `odoo-bot:${o.id}`, author_role: 'system', internal: true, created_at: plan.ticket.created_at, body: `The monitoring bot reported this in Odoo too (#${o.id}): ${plan.ticket.subject}` });
                    if (added) result.merged++;
                    continue;
                }
                if (result.imported >= maxNew) { result.waiting++; continue; }
                const { updated_at, ...fields } = plan.ticket;
                const created = await insertTicket(fields);
                for (const m of plan.messages) await insertTicketMessage(created.id, m);
                await updateTicket(created.id, { updated_at });          // insertTicket stamps "now"
                audit(created.id, 'odoo_ticket_imported', { odoo_id: plan.external_id, messages: plan.messages.length });
                result.imported++;
                continue;
            }
            // An earlier import kept Odoo's raw "Name <email>" header as the requester's name: tidy it
            const raw = /<[^>]*@[^>]*>/;
            if (mine.source === ODOO_SOURCE && plan.ticket.requester_name
                && ((raw.test(mine.requester_name || '') && plan.ticket.requester_name !== mine.requester_name) || raw.test(mine.requester_email || ''))) {
                await renameImportedRequester(mine.id, mine.requester_name, plan.ticket.requester_name, plan.ticket.requester_email);
                result.repaired++;
            }
            // Already here: only add what Odoo has said since
            const seen = new Set(mine.message_external_ids || []);
            const fresh = plan.messages.filter(m => !seen.has(m.external_id)
                // A hand-migrated ticket already holds the earlier conversation in its note
                && (mine.source === ODOO_SOURCE || (m.external_id.startsWith('m') && m.created_at > mine.created_at)));
            if (fresh.length === 0) continue;
            let patch = {};
            for (const m of fresh) {
                const row = await insertTicketMessage(mine.id, m);
                if (!row) continue;                                      // another run got there first
                result.messages_added++;
                if (!m.internal && m.author_role !== 'system') {
                    patch = { ...patch, ...applyMessage({ ...mine, ...patch }, { from: m.author_role === 'customer' ? 'customer' : 'staff', internal: false, authorId: m.author_user_id ?? mine.assignee_id, now: m.created_at }) };
                }
            }
            const latest = fresh.reduce((t, m) => Math.max(t, m.created_at), mine.updated_at || 0);
            await updateTicket(mine.id, { ...patch, updated_at: latest });
        } catch (err) {
            result.errors.push({ odoo_id: o.id, message: err.message });
        }
    }

    // No longer open in Odoo. Resolve the copy if nobody has worked it here; otherwise just say so.
    for (const o of gone) {
        const mine = existing.get(String(o.id));
        if (!mine || mine.status === 'resolved' || (mine.message_external_ids || []).includes('closed')) continue;
        try {
            const now = Date.now();
            if (mine.source === ODOO_SOURCE && mine.native_messages === 0) {
                await insertTicketMessage(mine.id, { external_id: 'closed', author_role: 'system', internal: true, body: 'Closed in Odoo.', created_at: now });
                await updateTicket(mine.id, { status: 'resolved', resolved_at: now, awaiting_reply: false });
                audit(mine.id, 'odoo_ticket_closed', { odoo_id: o.id });
                result.closed++;
            } else {
                await insertTicketMessage(mine.id, { external_id: 'closed', author_role: 'system', internal: true, body: 'Closed in Odoo. Left open here because it has been worked in OMNI.', created_at: now });
                result.flagged++;
            }
        } catch (err) {
            result.errors.push({ odoo_id: o.id, message: err.message });
        }
    }
    return result;
}
