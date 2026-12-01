// ============================================================
// Assistant workflows: triage notes, reply drafts, reconciliation
// advice and customer reports.
//
// Each one follows the same shape: gather the evidence with plain
// code, ask the model once to write it up, and hand the result to a
// person. Nothing here sends an email, changes a price or closes a
// request; those stay with people.
// ============================================================
import { anthropic, AI_MODEL, TRAILER_SPECS, BATTERY_NOTE } from '../config.js';
import {
    getTicket, getTicketMessages, insertTicketMessage,
    getPowerBuckets, getRouterBuckets, getRecentService, getPastTickets, getCustomerMonth, getCompany,
} from '../db.js';
import { gpsCache } from '../state.js';
import { buildTrailerBoard } from './board.js';
import { findTrailerRow } from './helpdesk.js';
import { computeTrailerIntelligence } from './intelligence.js';
import { getCachedWeather } from './weather.js';
import { plainAnswer, skyWord } from './askFleet.js';

export const aiConfigured = () => !!anthropic;

const PRODUCT = `BIGView trailers are solar-powered surveillance trailers: ${TRAILER_SPECS.solar.panels}x ${TRAILER_SPECS.solar.panel_watts}W panels (${TRAILER_SPECS.solar.total_watts}W), ${BATTERY_NOTE}, a Victron Cerbo that reports power data, a Pepwave cellular router, and cameras. OMNI sees the Cerbo and the router; it cannot see individual cameras. LiFePO4 batteries must not be charged below freezing.`;

// One model call that returns plain text. Throws when the assistant is not set up or declines.
export async function write({ system, user, maxTokens = 8000, effort = 'medium' }) {
    if (!anthropic) throw new Error('The AI assistant is not configured on this server');
    const params = { model: AI_MODEL, max_tokens: maxTokens, system, messages: [{ role: 'user', content: user }], output_config: { effort } };
    let msg;
    try {
        // A request the model declines is retried on a fallback model inside the same call
        msg = await anthropic.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    } catch (err) {
        if (err?.status !== 400) throw err;
        msg = await anthropic.messages.create(params);      // an SDK or account without server-side fallbacks
    }
    if (msg.stop_reason === 'refusal') throw new Error('The assistant declined to write this');
    const text = msg.content.filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (!text) throw new Error('The assistant returned nothing');
    return plainAnswer(text);
}

// ---------- evidence ----------
const when = (ms) => (ms ? new Date(ms).toLocaleString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : 'unknown');
const day = (ms) => (ms ? new Date(ms).toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: 'short', day: 'numeric' }) : '?');
const num = (v, d = 0) => (v == null || Number.isNaN(Number(v)) ? '?' : Number(v).toFixed(d));
const f = (c) => (c == null ? '?' : `${Math.round(c * 9 / 5 + 32)}F`);
const ago = (ms, now = Date.now()) => { const h = (now - ms) / 3600000; return h < 1 ? `${Math.round(h * 60)} min ago` : h < 48 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} days ago`; };

// Everything OMNI knows that bears on one trailer's condition, as text for the model
export async function trailerEvidence(row, { excludeTicketId } = {}) {
    if (!row) return 'No trailer is linked to this request, so there is no telemetry to go on.';
    const ids = [row.site_id, ...(row.site_ids || [])].filter(v => v != null);
    const gps = ids.map(id => gpsCache.get(id)).find(Boolean) || (row.latitude != null ? { latitude: row.latitude, longitude: row.longitude } : null);
    const weather = gps ? getCachedWeather(gps.latitude, gps.longitude) : null;
    const [power, router, service, past, intel] = await Promise.all([
        getPowerBuckets(ids).catch(() => []),
        getRouterBuckets([row.router_name, row.unit]).catch(() => []),
        getRecentService(ids, row.site?.id).catch(() => []),
        getPastTickets({ trailerId: row.trailer_id, siteIds: ids, unit: row.unit, excludeId: excludeTicketId }).catch(() => []),
        row.site_id != null ? computeTrailerIntelligence(row.site_id).catch(() => null) : null,
    ]);
    const lines = [
        `TRAILER ${row.unit}`,
        `Now: ${row.health}${row.diagnosis ? ` (${row.diagnosis})` : ''}. ${row.in_service ? 'In service' : 'Not in service'}, ${row.placement?.replace(/_/g, ' ')}.`,
        `Site: ${row.site?.name || 'none'}. Customer: ${row.customer?.name || 'none'}. Rental: ${row.rental?.status?.replace(/_/g, ' ') || 'none'}.`,
        `Last data: ${row.last_seen ? `${when(row.last_seen)} Central (${ago(row.last_seen)})` : 'never'}.`,
        `Battery ${row.soc != null ? `${num(row.soc)}%` : 'unknown (not reporting)'}; solar now ${row.solar_w != null ? `${num(row.solar_w)}W` : '?'}; load ${row.load_w != null ? `${num(row.load_w)}W` : '?'}; battery temperature ${row.battery_temp != null ? f(row.battery_temp) : '?'}.`,
        ...(row.cameras ? [`Cameras connected to the router: ${row.cameras.connected} of ${row.cameras.expected}${row.cameras.missing ? ` (${row.cameras.missing} not connected)` : ''}. OMNI sees only whether a camera is connected, not its picture.`] : []),
        ...(row.cerbo_link ? [`Cerbo's link to the router: ${row.cerbo_link.connected ? (row.cerbo_link.connection === 'wifi' ? `Wi-Fi${row.cerbo_link.signal != null ? `, ${row.cerbo_link.signal} dBm${row.cerbo_link.signal <= -75 ? ' (weak)' : ''}` : ''}` : 'wired') : 'not connected to the router'}.`] : []),
        `Router: ${row.has_router ? (row.online ? 'online' : 'offline') : 'none on record'}${row.signal_bars != null ? `, ${row.signal_bars}/5 bars` : ''}${row.rsrp != null ? `, RSRP ${num(row.rsrp)} dBm` : ''}${row.carrier ? `, ${row.carrier}` : ''}. Cerbo: ${row.has_cerbo ? 'on record' : 'none on record'}.`,
    ];
    if (intel) {
        lines.push(`Energy: average use ${num(intel.energy?.avg_daily_consumption_wh)} Wh/day; 7-day average solar ${num(intel.solar?.avg_7d_yield_wh)} Wh/day (expected about ${num(intel.location?.expected_daily_yield_wh)} Wh/day here); solar score ${num(intel.solar?.avg_7d_score)}%; autonomy ${num(intel.battery?.days_of_autonomy, 1)} days${intel.predictive?.days_to_critical != null ? `; projected critical in ${num(intel.predictive.days_to_critical, 1)} days` : ''}.`);
    }
    if (weather) {
        lines.push(`Weather there now: ${num(weather.cloud_cover_pct)}% cloud${skyWord(weather.weather_code) ? ` (${skyWord(weather.weather_code)})` : ''}, ${f(weather.temperature_current)}, low over the next 24 h ${f(weather.temperature_low_24h)}.`);
        const fc = weather.forecast_3d;
        if (fc?.dates) lines.push(`Forecast: ${fc.dates.map((d, i) => `${d.slice(5)} ${skyWord(fc.weather_codes?.[i]) || '?'}, ${num((fc.radiation?.[i] ?? 0) / 3.6, 1)} sun-hours, ${f(fc.temp_min?.[i])} to ${f(fc.temp_max?.[i])}`).join('; ')}.`);
    }
    if (power.length) {
        lines.push('Power, last 48 h in 6-hour blocks (battery % low-high, average volts, peak solar, average load):');
        for (const b of power) lines.push(`  ${when(b.from)}: ${num(b.soc_min)}-${num(b.soc_max)}%, ${num(b.volts, 2)}V, ${num(b.solar_max)}W peak, ${num(b.load_avg)}W load (${b.readings} readings)`);
    } else lines.push('Power, last 48 h: no readings.');
    if (router.length) {
        lines.push('Router, last 48 h in 6-hour blocks (share of time online, bars, RSRP):');
        for (const b of router) lines.push(`  ${when(b.from)}: ${num(b.online_share * 100)}% online, ${num(b.bars, 1)} bars, ${num(b.rsrp)} dBm`);
    } else lines.push('Router, last 48 h: no readings.');
    lines.push(service.length ? `Recent service: ${service.map(s => `${day(Number(s.at))} ${s.visit_type} "${s.title}" (${s.status})`).join('; ')}.` : 'Recent service: none on record.');
    lines.push(past.length ? `Earlier requests on this trailer: ${past.map(t => `${day(t.created_at)} "${t.subject.slice(0, 70)}" (${t.status})`).join('; ')}.` : 'Earlier requests on this trailer: none.');
    return lines.join('\n');
}

// A request about a site rather than one trailer: every trailer there in a line, and the troubled ones in full
async function siteEvidence(ticket, rows, excludeTicketId) {
    const here = rows.filter(r => r.site?.id === ticket.job_site_id);
    const head = `SITE ${ticket.job_site_name}${ticket.job_site_job ? ` (the customer calls it "${ticket.job_site_job}")` : ''}. Customer: ${ticket.company_name || 'none'}. This request is about the site, not one named trailer.`;
    if (!here.length) return `${head}\nOMNI has no trailers on this site right now, so there is no telemetry to go on.`;
    const line = (r) => `- ${r.unit}: ${r.health}${r.diagnosis ? ` (${r.diagnosis})` : ''}; battery ${r.soc != null ? `${num(r.soc)}%` : 'unknown'}; router ${r.has_router ? (r.online ? 'online' : 'offline') : 'none on record'}; last data ${r.last_seen ? ago(r.last_seen) : 'never'}`;
    const troubled = here.filter(r => r.health === 'offline' || r.health === 'attention').slice(0, 2);
    const detail = await Promise.all(troubled.map(r => trailerEvidence(r, { excludeTicketId })));
    return [
        head, `Trailers on this site (${here.length}):`, ...here.map(line), '',
        ...(detail.length ? ['The ones with a problem, in detail:', ...detail] : ['None of them is offline or flagged for attention.']),
    ].join('\n');
}
const evidenceFor = (ticket, row, rows) => (!row && ticket.job_site_id ? siteEvidence(ticket, rows, ticket.id) : trailerEvidence(row, { excludeTicketId: ticket.id }));

function threadText(messages, { limit = 12 } = {}) {
    return messages.filter(m => m.author_role !== 'system').slice(-limit)
        .map(m => `[${when(m.created_at)}] ${m.author_role === 'customer' ? 'CUSTOMER' : m.internal ? 'TEAM NOTE (internal)' : 'TEAM REPLY (sent to customer)'} ${m.author_name || ''}: ${m.body.slice(0, 900)}`)
        .join('\n') || '(no messages yet)';
}

// ---------- 1. triage note ----------
const TRIAGE_SYSTEM = `${PRODUCT}

You write the triage note a technician reads when they pick up a help desk request. Use only the evidence given. If the evidence does not settle the cause, say what is unknown rather than guessing.

Write plain text in exactly this shape, under 120 words in total:
Likely cause: one sentence.
Evidence:
- two to four short lines, each a fact with its number or time
Next step: the single most useful thing to do first, remotely if possible.
Site visit: yes, no, or not yet, with a few words of reason.

No Markdown. Temperatures in °F. Do not mention prices.`;

export async function triageTicket(ticketId) {
    const ticket = await getTicket(ticketId);
    if (!ticket) throw new Error('Request not found');
    const [rows, messages] = await Promise.all([buildTrailerBoard(), getTicketMessages(ticketId)]);
    const row = findTrailerRow(rows, ticket);
    const evidence = await evidenceFor(ticket, row, rows);
    const body = await write({
        system: TRIAGE_SYSTEM,
        user: `REQUEST #${ticket.id}: ${ticket.subject}\nOpened ${when(ticket.created_at)} Central by ${ticket.requester_name || ticket.created_by || 'the team'}.\n\nCONVERSATION\n${threadText(messages)}\n\nEVIDENCE\n${evidence}`,
        maxTokens: 6000,
    });
    // Written as a note from "OMNI triage"; the external id keeps it from counting as a person's work
    return insertTicketMessage(ticketId, { author_role: 'staff', author_name: 'OMNI triage', internal: true, body, external_id: `triage:${Date.now()}` });
}

// Fire-and-forget: a new request gets its note without holding up whoever created it
export function triageInBackground(ticketId) {
    if (!anthropic || process.env.AI_TRIAGE === 'false') return;
    triageTicket(ticketId).catch(err => console.error(`  Triage of request #${ticketId} failed:`, err.message));
}

// ---------- 2. reply draft ----------
const REPLY_SYSTEM = `${PRODUCT}

You draft a reply from BIGView's support team to a customer or monitoring partner. A technician will read, edit and send it; write it so they can send it as it stands.

- Answer what the customer last asked or reported. Say plainly what BIGView found and what happens next.
- Use the team's internal notes and the telemetry to be accurate, but do not quote internal notes, name other customers, or mention prices.
- Promise only what the notes support. If the cause is not known yet, say what is being checked. Never invent a visit date.
- Plain text, no Markdown, under 110 words. Greeting with the customer's first name, short paragraphs, and sign off with the technician's first name.`;

export async function draftReply(ticketId, techName) {
    const ticket = await getTicket(ticketId);
    if (!ticket) throw new Error('Request not found');
    if (!ticket.customer_visible) throw new Error('This request is internal, so there is no customer to reply to');
    const [rows, messages] = await Promise.all([buildTrailerBoard(), getTicketMessages(ticketId)]);
    const row = findTrailerRow(rows, ticket);
    const evidence = await evidenceFor(ticket, row, rows);
    return write({
        system: REPLY_SYSTEM,
        user: `REQUEST #${ticket.id}: ${ticket.subject}\nCustomer: ${ticket.requester_name || 'unknown'}${ticket.company_name ? ` (${ticket.company_name})` : ''}. Site: ${ticket.job_site_name || 'not set'}${ticket.job_site_job ? ` (the customer calls it "${ticket.job_site_job}")` : ''}.\nTechnician sending the reply: ${techName || 'BIGView support'}.\n\nCONVERSATION (oldest first)\n${threadText(messages, { limit: 16 })}\n\nTELEMETRY\n${evidence}\n\nWrite the reply.`,
        maxTokens: 6000,
    });
}

// ---------- 4. reconciliation advice ----------
const RECON_SYSTEM = `You help a billing person reconcile BIGView's trailer rentals between Odoo (the billing system) and OMNI (the fleet system). Odoo subscriptions do not say which trailers they cover; each has a customer, a quantity and a job name. Each leased trailer in Odoo's fleet has a customer and a free-text location.

For the customer given, say what the person should do, most valuable first:
- Which unmatched trailer most likely belongs to which subscription, and the clue (job name, city, state).
- Where the trailer and the subscription sit under two different Odoo customer names, say so and say which record to change in Odoo.
- A leased trailer with no plausible subscription anywhere: say it may be unbilled.
- A paid slot with no trailer: say what to check.

Use only the records given. Be specific: name trailers and subscription numbers. Plain text, no Markdown, short lines starting with "- ", under 160 words. Do not invent trailers, subscriptions or customers.`;

export async function reconcileAdvice(group, related = []) {
    const sub = (s) => `${s.name}: ${s.plan}, pays for ${s.slots}, ${s.used} matched, job "${s.ref || 'none'}"${s.unclear ? ` (unclear ${s.unclear})` : ''}`;
    const trailer = (t) => `${t.unit}: Odoo location "${t.odoo_location || 'none'}", OMNI site "${t.site?.name || 'none'}", ${t.link?.status === 'confirmed' ? `confirmed on ${t.link.odoo_order_name}` : t.suggestion ? `suggested ${t.suggestion.confidence} match` : 'no subscription found'}`;
    const block = (g) => `CUSTOMER ${g.customer_name}\nSubscriptions:\n${g.subs.map(s => `  ${sub(s)}`).join('\n') || '  none'}\nLeased trailers:\n${g.trailers.map(t => `  ${trailer(t)}`).join('\n') || '  none'}\nUnmatched trailers: ${g.unpaid}. Unused paid slots: ${g.unused}.`;
    return write({
        system: RECON_SYSTEM,
        user: `${block(group)}${related.length ? `\n\nOTHER ODOO CUSTOMERS WITH A SIMILAR NAME\n${related.map(block).join('\n\n')}` : ''}\n\nWhat should the billing person do for ${group.customer_name}?`,
        maxTokens: 6000,
    });
}

// ---------- 6. customer monthly report ----------
const REPORT_SYSTEM = `${PRODUCT}

You write a short monthly service summary that BIGView sends to a customer. It should read as a calm, factual account from a service partner, not as marketing.

- Open with how the month went in one sentence.
- Then availability and power, any incidents and how they were handled, and service visits. Use the figures given; round sensibly.
- If there were incidents, state them plainly and what was done. If a number is missing, leave the topic out.
- uptime_pct is the share of time the trailers' power systems were reporting in. Call it reporting time. Do not mention routers or cameras unless a request does.
- coverage_pct is how much of the month the power figures cover. If it is under 80, say the power figures cover only part of the month and leave out the solar total.
- No prices. Plain text, no Markdown, 110 to 170 words, short paragraphs. End with one line inviting them to reply with questions.`;

export async function customerReport(companyId, month) {
    const company = await getCompany(companyId);
    if (!company) throw new Error('Customer not found');
    const d = await getCustomerMonth(companyId, month);
    const avg = (list, k) => { const v = list.map(x => Number(x[k])).filter(Number.isFinite); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null; };
    const hours = (a, b) => (a && b ? (b - a) / 3600000 : null);
    const firstResponses = d.tickets.map(t => hours(t.created_at, t.first_response_at)).filter(v => v != null);
    // Only the trailers on rent that month, and how much of the month their figures cover
    const rented = new Set(d.rentals.map(r => r.vrm_site_id).filter(v => v != null).map(Number));
    d.daily = d.daily.filter(x => rented.has(Number(x.site_id)));
    const [yy, mm] = month.split('-').map(Number);
    const possibleDays = rented.size * new Date(Date.UTC(yy, mm, 0)).getUTCDate();
    const measuredDays = d.daily.reduce((s, x) => s + (Number(x.days) || 0), 0);
    const data = {
        customer: company.name, month,
        trailers: d.rentals.length,
        units: d.rentals.map(r => r.unit_number),
        sites: [...new Set(d.rentals.map(r => r.site).filter(Boolean))],
        coverage_pct: possibleDays ? Math.min(100, Math.round((measuredDays / possibleDays) * 100)) : null,
        uptime_pct: avg(d.daily, 'uptime'),
        avg_battery_pct: avg(d.daily, 'soc'),
        lowest_battery_pct: d.daily.length ? Math.min(...d.daily.map(x => Number(x.soc_min)).filter(Number.isFinite)) : null,
        solar_kwh: d.daily.reduce((s, x) => s + (Number(x.solar_kwh) || 0), 0) || null,
        requests_opened: d.tickets.length,
        requests_resolved: d.tickets.filter(t => t.status === 'resolved').length,
        median_first_response_hours: firstResponses.length ? firstResponses.sort((a, b) => a - b)[Math.floor(firstResponses.length / 2)] : null,
        requests: d.tickets.map(t => ({ subject: t.subject, unit: t.trailer_unit, status: t.status, opened: day(t.created_at) })),
        service_visits: d.service.map(s => ({ title: s.title, type: s.visit_type, site: s.site, date: day(Number(s.completed_date)) })),
    };
    for (const k of ['lowest_battery_pct']) if (!Number.isFinite(data[k])) data[k] = null;
    let narrative = null, error = null;
    if (!d.rentals.length) error = 'This customer had no trailers on rent that month.';
    else if (!anthropic) error = 'The AI assistant is not configured, so only the figures are shown.';
    else {
        try {
            narrative = await write({ system: REPORT_SYSTEM, user: `Figures for ${company.name}, ${month}:\n${JSON.stringify(data, null, 1)}\n\nWrite the summary.`, maxTokens: 6000 });
        } catch (err) { error = err.message; }
    }
    return { data, narrative, error };
}
