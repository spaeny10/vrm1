// ============================================================
// Help desk import: turning an Odoo ticket and its message history
// into an OMNI request.
//
// Pure. planTicketImport() decides everything about one ticket
// (status, owner, trailer, who said what and when); the importer
// in odooImport.js only writes what it returns.
// ============================================================
import { normalizeUnitName } from '../lib/util.js';
import { parseDeviceTime } from '../lib/util.js';
import { m2oId, m2oName, htmlToText } from './odooMap.js';

export const ODOO_SOURCE = 'odoo';

// Odoo marks the earlier emails quoted under a reply; drop them so each
// message holds only what its author wrote.
const VOID = new Set(['br', 'hr', 'img', 'input', 'meta', 'link', 'col', 'wbr']);
export function stripQuoted(html) {
    const src = String(html || '');
    const tag = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g;
    let out = '';
    let last = 0;
    let skipping = null;   // { name, depth } while inside a quoted element
    let m;
    while ((m = tag.exec(src))) {
        const [, closing, rawName, attrs] = m;
        const name = rawName.toLowerCase();
        const selfClosed = /\/\s*$/.test(attrs) || VOID.has(name);
        if (skipping) {
            if (name === skipping.name && !selfClosed) {
                if (closing) { if (--skipping.depth === 0) { skipping = null; last = tag.lastIndex; } } else skipping.depth++;
            }
            continue;
        }
        const quoted = !closing && (name === 'blockquote' || /\bdata-o-mail-quote\b/.test(attrs));
        if (!quoted) continue;
        out += src.slice(last, m.index);
        last = tag.lastIndex;
        if (!selfClosed) skipping = { name, depth: 1 };
    }
    if (!skipping) out += src.slice(last);
    return out;
}

export const messageText = (html) => htmlToText(stripQuoted(html));

// "Aaron Stewart" <astewart@bigview.ai>  ->  { name, email }
export function parseEmailFrom(value) {
    const s = String(value || '').trim();
    const m = /^\s*"?([^"<]*?)"?\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(s);
    if (m) return { name: m[1].trim() || null, email: m[2].toLowerCase() };
    if (/^[^@\s]+@[^@\s]+$/.test(s)) return { name: null, email: s.toLowerCase() };
    return { name: s || null, email: null };
}

// Which trailer a ticket is about, from free text. Only ever answers with a
// unit OMNI actually has, and only when the text points at exactly one.
export function findUnitInText(text, knownUnits) {
    const s = String(text || '');
    const named = /\btrailers?\s*#?\s*([a-z0-9][a-z0-9-]*)/ig;
    let m;
    while ((m = named.exec(s))) {
        const unit = normalizeUnitName(m[1]);
        if (knownUnits.has(unit)) return unit;
    }
    const hits = new Set();
    for (const token of s.toLowerCase().split(/[^a-z0-9-]+/)) {
        if (/\d/.test(token) && token.length >= 3 && knownUnits.has(token)) hits.add(token);
    }
    return hits.size === 1 ? [...hits][0] : null;
}

// Every known unit a text mentions: "Park Meadows T(510,512,515)" -> ['510', '512', '515']
export function findUnitsInText(text, knownUnits) {
    const hits = new Set();
    for (const token of String(text || '').toLowerCase().split(/[^a-z0-9-]+/)) {
        if (/\d/.test(token) && token.length >= 3 && knownUnits.has(token)) hits.add(token);
    }
    return [...hits];
}

// Stage names differ between help desk teams; go by what the words mean
export function stageToStatus(stageName) {
    const s = String(stageName || '').toLowerCase();
    if (/resolved|closed|solved|cancel|done/.test(s)) return 'resolved';
    if (/pending customer|waiting (on|for) customer|customer reply/.test(s)) return 'waiting';
    if (/^new\b|pending assign/.test(s)) return 'new';
    return 'open';
}

const norm = (v) => String(v || '').trim().toLowerCase();

// The OMNI user for an Odoo person: by email first, then by exact name
export function matchStaff(person, staff) {
    if (!person) return null;
    const emails = [person.email, person.login].map(norm).filter(e => e.includes('@'));
    return staff.find(u => u.email && emails.includes(norm(u.email)))
        || staff.find(u => norm(u.display_name) && norm(u.display_name) === norm(person.name))
        || null;
}

// ticket:   Odoo helpdesk.ticket record
// messages: its mail.message records (emails and comments)
// ctx: { users: Map(odoo user id -> {name, login, email}), staff: OMNI help desk users,
//        rows: fleet board rows, staffDomains: ['bigview.ai', ...], baseUrl }
// Returns { external_id, ticket: {...}, messages: [{ external_id, ... }] }
export function planTicketImport(ticket, messages = [], ctx = {}) {
    const { users = new Map(), staff = [], rows = [], staffDomains = [], baseUrl = '' } = ctx;
    const isBot = /^\s*\[bot\]/i.test(ticket.name || '');
    const createdAt = parseDeviceTime(ticket.create_date) ?? Date.now();
    // Ours: anyone with an OMNI login or an Odoo login, or writing from one of our domains
    const staffEmails = new Set([...staff.map(u => norm(u.email)), ...[...users.values()].flatMap(u => [norm(u.email), norm(u.login)])].filter(e => e.includes('@')));
    const isStaffEmail = (email) => !!email && (staffEmails.has(email) || staffDomains.includes(email.split('@')[1]));

    // ----- who it is from -----
    // For tickets that arrive by email, Odoo keeps the sender as a raw header: "Jane Smith" <jane@x.com>
    const header = parseEmailFrom(ticket.partner_name);
    // ...and sometimes the email field holds the same raw header instead of a bare address
    const requesterEmail = parseEmailFrom(ticket.partner_email).email || header.email || null;
    const requesterName = header.name || (m2oName(ticket.partner_id) || '').split(',').pop().trim() || header.email || null;
    // A ticket raised by one of our own people is internal work, not a customer request
    const fromCustomer = !isBot && !!(requesterName || requesterEmail) && !isStaffEmail(requesterEmail);
    const creator = isBot ? 'Monitoring bot' : (m2oName(ticket.create_uid) || 'Odoo');

    // ----- which trailer -----
    const knownUnits = new Set(rows.map(r => normalizeUnitName(r.unit)).filter(Boolean));
    const keyUnit = /^trailer-(.+)$/i.exec(ticket.x_triage_incident_key || '')?.[1];
    const unit = (keyUnit && knownUnits.has(normalizeUnitName(keyUnit)) ? normalizeUnitName(keyUnit) : null)
        || findUnitInText(ticket.name, knownUnits);
    const row = unit ? rows.find(r => normalizeUnitName(r.unit) === unit) || null : null;
    // A ticket about several trailers that all sit on one site is a ticket about that site
    let site = row?.site || null;
    let siteCustomer = row?.customer || null;
    if (!row) {
        const mentioned = findUnitsInText(ticket.name, knownUnits).map(u => rows.find(r => normalizeUnitName(r.unit) === u)).filter(Boolean);
        const siteIds = new Set(mentioned.map(r => r.site?.id ?? null));
        if (mentioned.length > 1 && siteIds.size === 1 && mentioned[0].site) { site = mentioned[0].site; siteCustomer = mentioned[0].customer || null; }
    }

    // ----- the conversation -----
    const out = [];
    const description = messageText(ticket.description);
    if (description) {
        out.push({
            external_id: 'description', created_at: createdAt, body: description,
            author_name: fromCustomer ? (requesterName || requesterEmail) : creator,
            author_role: fromCustomer ? 'customer' : 'staff',
            internal: !fromCustomer,
        });
    }
    const ordered = [...messages].sort((a, b) => (parseDeviceTime(a.date) ?? 0) - (parseDeviceTime(b.date) ?? 0) || a.id - b.id);
    for (const m of ordered) {
        if (!['email', 'comment'].includes(m.message_type)) continue;   // skip acknowledgements and system notices
        let body = messageText(m.body);
        const attachments = Array.isArray(m.attachment_ids) ? m.attachment_ids.length : 0;
        if (!body && !attachments) continue;
        if (body && body === description) continue;                     // the email that opened the ticket, already above
        if (attachments) body = `${body}${body ? '\n\n' : ''}(${attachments} attachment${attachments === 1 ? '' : 's'} in Odoo)`;
        const from = parseEmailFrom(m.email_from);
        const internal = !!m.is_internal || /^note$/i.test(m2oName(m.subtype_id) || '');
        const byStaff = internal || isStaffEmail(from.email);
        const omniUser = byStaff ? matchStaff({ email: from.email, name: from.name || m2oName(m.author_id) }, staff) : null;
        out.push({
            external_id: `m${m.id}`, created_at: parseDeviceTime(m.date) ?? createdAt, body,
            author_name: omniUser?.display_name || from.name || m2oName(m.author_id) || from.email || 'Unknown',
            author_user_id: omniUser?.id ?? null,
            author_role: byStaff ? 'staff' : 'customer',
            internal,
        });
    }

    // ----- owner -----
    const odooUser = m2oId(ticket.user_id) != null ? (users.get(m2oId(ticket.user_id)) || { name: m2oName(ticket.user_id) }) : null;
    const assignee = matchStaff(odooUser, staff);
    if (odooUser && !assignee) {
        out.push({ external_id: 'assignee', created_at: createdAt + 1, author_role: 'system', internal: true, body: `Assigned in Odoo to ${odooUser.name}, who has no OMNI login.` });
    }

    // ----- status -----
    let status = stageToStatus(m2oName(ticket.stage_id));
    if (status === 'new' && assignee) status = 'open';                  // an owned request is no longer "new" in OMNI
    const customerVisible = fromCustomer && !!requesterEmail;
    const publicMsgs = out.filter(m => !m.internal && m.author_role !== 'system');
    const lastPublic = publicMsgs[publicMsgs.length - 1];
    const firstStaffReply = publicMsgs.find(m => m.author_role === 'staff');
    const lastAt = out.reduce((t, m) => Math.max(t, m.created_at), createdAt);

    return {
        external_id: String(ticket.id),
        ticket: {
            subject: String(ticket.name || `Odoo ticket ${ticket.id}`).slice(0, 200),
            status,
            priority: ['2', '3'].includes(String(ticket.priority)) ? 'urgent' : 'normal',
            source: ODOO_SOURCE,
            external_source: ODOO_SOURCE,
            external_id: String(ticket.id),
            external_url: baseUrl ? `${baseUrl.replace(/\/+$/, '')}/odoo/helpdesk/${m2oId(ticket.team_id) ?? 0}/tickets/${ticket.id}` : null,
            customer_visible: customerVisible,
            requester_name: fromCustomer ? requesterName : null,
            requester_email: fromCustomer ? requesterEmail : null,
            requester_phone: fromCustomer ? (ticket.partner_phone || null) : null,
            trailer_id: row?.trailer_id ?? null,
            site_id: row?.site_id ?? null,
            trailer_unit: row?.unit ?? null,
            job_site_id: site?.id ?? null,
            company_id: siteCustomer?.id ?? null,
            assignee_id: assignee?.id ?? null,
            created_by: fromCustomer ? null : creator,
            // The customer is waiting when theirs was the last word
            awaiting_reply: customerVisible && status !== 'resolved' && lastPublic?.author_role === 'customer',
            customer_unread: false,
            first_response_at: firstStaffReply?.created_at ?? null,
            resolved_at: status === 'resolved' ? lastAt : null,
            created_at: createdAt,
            updated_at: lastAt,
        },
        messages: out,
    };
}
