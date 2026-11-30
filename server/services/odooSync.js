// ============================================================
// Odoo sync: copy BIGView's Odoo records into the mirror.
//
// Reads only. Each run pulls the trailers in Odoo's fleet, the
// subscriptions that rent a trailer, and the customers they point
// at. Comparing the mirror with OMNI happens elsewhere (odooCompare);
// this file never changes OMNI's own records.
// ============================================================
import { ODOO_ENABLED, ODOO_TRAILER_MODEL, ODOO_RENTAL_PRODUCT } from '../config.js';
import {
    upsertOdooRecords, countOdooRecords, markOdooMissing,
    startOdooRun, finishOdooRun, closeStaleOdooRuns,
} from '../db.js';
import { parseDeviceTime } from '../lib/util.js';
import { searchReadAll, readByIds, OdooAuthError } from './odooClient.js';
import { m2oId } from './odooMap.js';

const VEHICLE_FIELDS = ['name', 'license_plate', 'vin_sn', 'driver_id', 'model_id', 'state_id', 'location', 'active', 'write_date'];
const ORDER_FIELDS = ['name', 'partner_id', 'partner_shipping_id', 'plan_id', 'subscription_state', 'start_date', 'next_invoice_date', 'end_date', 'client_order_ref', 'write_date'];
const LINE_FIELDS = ['order_id', 'product_id', 'name', 'product_uom_qty', 'price_unit', 'discount', 'write_date'];
const PARTNER_FIELDS = ['name', 'is_company', 'parent_id', 'commercial_partner_id', 'email', 'phone', 'street', 'city', 'state_id', 'zip', 'function', 'write_date'];
// Subscriptions that are running or paused; quotes, renewal drafts and ended ones are left out
const LIVE_STATES = ['3_progress', '4_paused'];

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
