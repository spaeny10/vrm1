// ============================================================
// Odoo sync: copy BIGView's Odoo records into the mirror.
//
// Reads only. Each run pulls the trailers in Odoo's fleet, the
// subscriptions that rent a trailer, and the customers they point
// at. Comparing the mirror with OMNI happens elsewhere (odooCompare);
// this file never changes OMNI's own records.
// ============================================================
import { ODOO_ENABLED, ODOO_TRAILER_MODEL, ODOO_RENTAL_PRODUCT, ODOO_HELPDESK_TEAMS, ODOO_IMPORT_TICKETS } from '../config.js';
import {
    upsertOdooRecords, countOdooRecords, markOdooMissing,
    startOdooRun, finishOdooRun, closeStaleOdooRuns, getSetting,
} from '../db.js';
import { parseDeviceTime } from '../lib/util.js';
import { searchReadAll, readByIds, OdooAuthError } from './odooClient.js';
import { m2oId } from './odooMap.js';
import { importOdooTickets } from './odooImport.js';
import { buildCustomerPlan, applyCustomerPlan, needsReview } from './odooApply.js';
import { buildJobPlan, applyJobPlan, JOB_NAMES_SETTING } from './odooJobSync.js';

const VEHICLE_FIELDS = ['name', 'license_plate', 'vin_sn', 'driver_id', 'model_id', 'state_id', 'location', 'active', 'write_date'];
const ORDER_FIELDS = ['name', 'partner_id', 'partner_shipping_id', 'plan_id', 'subscription_state', 'start_date', 'next_invoice_date', 'end_date', 'client_order_ref', 'write_date'];
const LINE_FIELDS = ['order_id', 'product_id', 'name', 'product_uom_qty', 'price_unit', 'discount', 'write_date'];
const PLAN_FIELDS = ['name', 'billing_period_value', 'billing_period_unit', 'write_date'];
const PARTNER_FIELDS = ['name', 'is_company', 'type', 'parent_id', 'commercial_partner_id', 'email', 'phone', 'street', 'city', 'state_id', 'zip', 'function', 'write_date'];
const TICKET_FIELDS = ['name', 'team_id', 'stage_id', 'user_id', 'partner_id', 'partner_name', 'partner_email', 'partner_phone', 'priority', 'description', 'create_date', 'create_uid', 'close_date', 'x_triage_incident_key', 'write_date'];
const MESSAGE_FIELDS = ['res_id', 'date', 'author_id', 'email_from', 'message_type', 'subtype_id', 'is_internal', 'body', 'attachment_ids', 'write_date'];
const USER_FIELDS = ['name', 'login', 'email', 'write_date'];
// Subscriptions that are running or paused; quotes, renewal drafts and ended ones are left out
const LIVE_STATES = ['3_progress', '4_paused'];

export const TICKET_IMPORT_SETTING = 'odoo_ticket_import';
export const CUSTOMER_SYNC_SETTING = 'odoo_customer_sync';

let running = false;
let lastRun = null;
export const odooSyncRunning = () => running;
export const lastOdooRun = () => lastRun;

const toRows = (records) => records.map(r => ({ id: r.id, write_date: parseDeviceTime(r.write_date), data: r }));

// Store one model's records and mark the ones Odoo no longer returns.
// If Odoo suddenly returns under half of what it did, something is wrong with
// the read (permissions, a filter), not with the fleet: mark nothing missing.
async function store(model, records, { markMissing = true } = {}) {
    const before = await countOdooRecords(model);
    const counts = await upsertOdooRecords(model, toRows(records));
    const out = { fetched: records.length, ...counts, missing: 0, held: false };
    if (markMissing) {
        if (before >= 10 && records.length < before / 2) out.held = true;
        else out.missing = await markOdooMissing(model, records.map(r => r.id));
    }
    return out;
}

export async function runOdooSync({ trigger = 'schedule' } = {}) {
    if (!ODOO_ENABLED) return { status: 'disabled' };
    if (running) return { status: 'busy' };
    running = true;
    const started = Date.now();
    const counts = {};
    const errors = [];
    let authFailed = false;
    let runId = null;
    try { runId = await startOdooRun(trigger, started); } catch (err) { console.error('Odoo sync: could not record the run:', err.message); }

    // Each step stands alone: a failure in one is reported and the others still run
    const step = async (name, fn) => {
        if (authFailed) return null;
        try { return await fn(); } catch (err) {
            if (err instanceof OdooAuthError) authFailed = true;
            errors.push({ step: name, message: err.message });
            console.error(`Odoo sync [${name}]:`, err.message);
            return null;
        }
    };

    try {
        const vehicles = await step('vehicles', async () => {
            const rows = await searchReadAll('fleet.vehicle', { domain: [['model_id.name', 'ilike', ODOO_TRAILER_MODEL]], fields: VEHICLE_FIELDS });
            counts.vehicles = await store('fleet.vehicle', rows);
            return rows;
        });

        const lines = await step('subscription lines', async () => {
            const rows = await searchReadAll('sale.order.line', {
                domain: [
                    ['product_id.name', 'ilike', ODOO_RENTAL_PRODUCT.trim()],
                    ['order_id.is_subscription', '=', true],
                    ['order_id.subscription_state', 'in', LIVE_STATES],
                ],
                fields: LINE_FIELDS,
            });
            counts.subscription_lines = await store('sale.order.line', rows);
            return rows;
        });

        const orders = lines && await step('subscriptions', async () => {
            const rows = await readByIds('sale.order', lines.map(l => m2oId(l.order_id)), ORDER_FIELDS);
            counts.subscriptions = await store('sale.order', rows);
            return rows;
        });

        if (orders) await step('plans', async () => {
            const rows = await readByIds('sale.subscription.plan', orders.map(o => m2oId(o.plan_id)), PLAN_FIELDS);
            await store('sale.subscription.plan', rows, { markMissing: false });
        });

        if (vehicles || orders) await step('customers', async () => {
            const ids = new Set();
            for (const v of vehicles || []) ids.add(m2oId(v.driver_id));
            for (const o of orders || []) { ids.add(m2oId(o.partner_id)); ids.add(m2oId(o.partner_shipping_id)); }
            ids.delete(null);
            const people = await readByIds('res.partner', [...ids], PARTNER_FIELDS);
            // A driver or order contact may be a person; fetch the companies they belong to as well
            const companyIds = people.map(p => m2oId(p.commercial_partner_id)).filter(id => id != null && !ids.has(id));
            const companies = await readByIds('res.partner', companyIds, PARTNER_FIELDS);
            // Only referenced partners are read, so one that drops out is "no longer used", not deleted
            counts.partners = await store('res.partner', [...people, ...companies], { markMissing: false });
        });

        // Customers, contacts, trailer links and site customers follow Odoo once a person has
        // switched that on. Only from a complete read, and a big batch waits for a person.
        const complete = vehicles && lines && orders && !errors.length && !Object.values(counts).some(c => c?.held);
        if (complete && (await getSetting(CUSTOMER_SYNC_SETTING, 'off')) === 'on') {
            await step('customers and sites', async () => {
                const plan = await buildCustomerPlan();
                if (plan.pending.total === 0) { counts.customer_sync = { applied: false, pending: 0 }; return; }
                if (needsReview(plan)) { counts.customer_sync = { applied: false, pending: plan.pending.total, waiting_for_review: true }; return; }
                const done = await applyCustomerPlan(plan);
                counts.customer_sync = { applied: true, ...done };
                for (const e of done.errors) errors.push(e);
            });
        }

        // Help desk: open tickets in BIGView's teams, their conversations, and who owns them
        if (ODOO_IMPORT_TICKETS) {
            const tickets = await step('tickets', async () => {
                const rows = await searchReadAll('helpdesk.ticket', { domain: [['team_id', 'in', ODOO_HELPDESK_TEAMS], ['stage_id.fold', '=', false]], fields: TICKET_FIELDS });
                counts.tickets = await store('helpdesk.ticket', rows);
                return rows;
            });
            const gotMessages = tickets && await step('ticket messages', async () => {
                const rows = tickets.length ? await searchReadAll('mail.message', {
                    domain: [['model', '=', 'helpdesk.ticket'], ['res_id', 'in', tickets.map(t => t.id)], ['message_type', 'in', ['email', 'comment']]],
                    fields: MESSAGE_FIELDS,
                }) : [];
                counts.ticket_messages = await store('mail.message', rows, { markMissing: false });
                return true;
            });
            // Odoo's own users: who owns each ticket, and whose messages are ours rather than a
            // customer's. If this read is refused the import still works, going by name and email domain.
            if (tickets && !authFailed) {
                try {
                    const rows = await searchReadAll('res.users', { domain: [['share', '=', false]], fields: USER_FIELDS });
                    await store('res.users', rows, { markMissing: false });
                } catch (err) {
                    // Optional: many API users may not read the user list. Not an error worth a red banner.
                    console.warn('Odoo sync [odoo users]: skipped:', err.message);
                }
            }
            // Bringing them into the help desk is switched on by a person (Odoo sync page).
            // Import only from a complete read: a half-read conversation would be imported half.
            const importing = (await getSetting(TICKET_IMPORT_SETTING, 'off')) === 'on';
            if (importing && tickets && gotMessages && !counts.tickets.held) {
                await step('help desk import', async () => {
                    counts.help_desk = await importOdooTickets();
                    for (const e of counts.help_desk.errors) errors.push({ step: `ticket ${e.odoo_id}`, message: e.message });
                });
            }
        }

        // Job names: each site takes the name its subscription's Customer Reference gives it, and open
        // requests that name a job go on that job's site. After the import, so new requests are placed too.
        if (complete && (await getSetting(JOB_NAMES_SETTING, 'off')) === 'on') {
            await step('job names', async () => {
                const plan = await buildJobPlan();
                if (plan.pending.total === 0) { counts.job_names = { applied: false, pending: 0 }; return; }
                const done = await applyJobPlan(plan);
                counts.job_names = { applied: true, ...done };
                for (const e of done.errors) errors.push(e);
            });
        }
    } finally {
        const held = Object.values(counts).some(c => c?.held);
        // Nothing at all came back: failed. Some did: partial.
        const status = authFailed || (errors.length && !counts.vehicles && !counts.subscription_lines) ? 'failed'
            : errors.length ? 'partial' : held ? 'held' : 'ok';
        lastRun = { id: runId, trigger, status, started_at: started, finished_at: Date.now(), counts, errors, auth_failed: authFailed };
        try { await finishOdooRun(runId, { status, counts, errors }); } catch (err) { console.error('Odoo sync: could not record the result:', err.message); }
        running = false;
        const n = (k) => counts[k]?.fetched ?? '–';
        console.log(`Odoo sync ${status}: ${n('vehicles')} trailers, ${n('subscriptions')} subscriptions, ${n('partners')} partners in ${Date.now() - started}ms`);
    }
    return lastRun;
}

// Called once at startup when Odoo is configured
export function scheduleOdooSync(minutes) {
    closeStaleOdooRuns().catch(() => { });
    setTimeout(() => runOdooSync({ trigger: 'startup' }).catch(err => console.error('Odoo sync failed:', err.message)), 20000);
    setInterval(() => runOdooSync({ trigger: 'schedule' }).catch(err => console.error('Odoo sync failed:', err.message)), minutes * 60 * 1000);
}
