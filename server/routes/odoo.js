// ============================================================
// Odoo sync: status, the fleet comparison, and "sync now".
// Staff only (customer logins never reach non-portal routes).
// Phase 1 is read-only on both sides: it shows where Odoo and
// OMNI disagree and changes neither.
// ============================================================
import { ODOO_ENABLED, ODOO_URL, ODOO_SYNC_MINUTES, ODOO_TRAILER_MODEL, ODOO_IMPORT_TICKETS } from '../config.js';
import { getOdooRecords, getOdooRecordCounts, getOdooRuns, getSetting, setSetting, getExternalTickets, insertAuditLog, getJobSites } from '../db.js';
import { requireRole } from '../middleware/auth.js';
import { buildTrailerBoard } from '../services/board.js';
import { compareFleet, DIFF_TYPES } from '../services/odooCompare.js';
import { m2oId, m2oName, plateToUnit, odooStateInfo, isTrailerVehicle } from '../services/odooMap.js';
import { normalizeUnitName } from '../lib/util.js';
import { runOdooSync, odooSyncRunning, TICKET_IMPORT_SETTING, CUSTOMER_SYNC_SETTING } from '../services/odooSync.js';
import { buildCustomerPlan, applyCustomerPlan } from '../services/odooApply.js';
import { buildLinkReview, confirmLinks, markNoSubscription, unlinkTrailer, acceptPrice, subscriptionTotals } from '../services/odooLinks.js';
import { importOdooTickets } from '../services/odooImport.js';
import { ODOO_SOURCE } from '../services/odooTickets.js';
import { buildJobPlan, applyJobPlan, JOB_NAMES_SETTING } from '../services/odooJobSync.js';

export function registerOdooRoutes(app) {

// Is the link on, and how did the last runs go?
app.get('/api/odoo/status', async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.json({ enabled: false });
        const [runs, records, importSetting, imported] = await Promise.all([
            getOdooRuns(8), getOdooRecordCounts(), getSetting(TICKET_IMPORT_SETTING, 'off'), getExternalTickets(ODOO_SOURCE),
        ]);
        const finished = runs.filter(r => r.status !== 'running');
        res.json({
            enabled: true,
            host: ODOO_URL.replace(/^https?:\/\//, '').replace(/\/.*$/, ''),
            every_minutes: ODOO_SYNC_MINUTES,
            running: odooSyncRunning(),
            last_run: finished[0] || null,
            last_ok: finished.find(r => r.status === 'ok') || null,
            runs: finished,
            records,
            help_desk: {
                available: ODOO_IMPORT_TICKETS,
                importing: ODOO_IMPORT_TICKETS && importSetting === 'on',
                open_in_odoo: records['helpdesk.ticket']?.present ?? 0,
                in_omni: imported.length,
                open_in_omni: imported.filter(t => t.status !== 'resolved').length,
            },
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Where the two fleets disagree. No dollar figures: this is shown in every workspace.
app.get('/api/odoo/fleet-diff', async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.json({ enabled: false });
        const [rows, vehicles, partners, sites, subscriptions] = await Promise.all([
            buildTrailerBoard(),
            getOdooRecords('fleet.vehicle'),
            getOdooRecords('res.partner'),
            getJobSites(),
            subscriptionTotals(),
        ]);
        const result = compareFleet({ rows, vehicles, partners, sites, modelName: ODOO_TRAILER_MODEL });
        res.json({
            enabled: true,
            synced: vehicles.length > 0,
            types: DIFF_TYPES,
            ...result,
            subscriptions,
            omni: {
                on_rent: rows.filter(r => r.rental).length,
                with_customer: rows.filter(r => r.customer).length,
            },
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// What following Odoo would change right now: customers and contacts to add or bring in
// line, trailers to tie to their Odoo vehicle, and sites that would get a customer.
app.get('/api/odoo/customers-plan', async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.json({ enabled: false });
        const plan = await buildCustomerPlan();
        const on = (await getSetting(CUSTOMER_SYNC_SETTING, 'off')) === 'on';
        res.json({
            enabled: true,
            following: on,
            pending: plan.pending,
            linked_companies: plan.linked_companies,
            companies: plan.customers.companies.filter(c => c.action !== 'none').map(c => ({ action: c.action, name: c.fields.name || c.name, changes: c.action === 'update' ? Object.keys(c.fields) : undefined })),
            contacts: plan.customers.contacts.filter(c => c.action !== 'none').map(c => ({ action: c.action, name: c.fields.name || null })),
            sites: plan.sites,
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Start or stop following Odoo for customers, contacts, trailer links and site customers.
// Starting applies everything waiting, whatever its size: the person has just reviewed it.
app.post('/api/odoo/customers-apply', requireRole('admin', 'technician'), async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.status(400).json({ error: 'Odoo is not set up' });
        const on = req.body?.on !== false;
        const actor = req.user?.display_name || req.user?.username || 'someone';
        await setSetting(CUSTOMER_SYNC_SETTING, on ? 'on' : 'off');
        insertAuditLog('settings', null, on ? 'odoo_customer_sync_started' : 'odoo_customer_sync_paused', {}, actor).catch(() => { });
        if (!on) return res.json({ following: false, result: null });
        const result = await applyCustomerPlan(await buildCustomerPlan(), { actor: `odoo-sync (${actor})` });
        res.json({ following: true, result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Job names: which Odoo job each site is (from the subscription's Customer Reference), and the
// open requests that would be put on a site because their subject names its job.
app.get('/api/odoo/jobs', async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.json({ enabled: false });
        const plan = await buildJobPlan();
        res.json({ enabled: true, following: (await getSetting(JOB_NAMES_SETTING, 'off')) === 'on', ...plan });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/odoo/jobs/apply', requireRole('admin', 'technician'), async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.status(400).json({ error: 'Odoo is not set up' });
        const on = req.body?.on !== false;
        const actor = req.user?.display_name || req.user?.username || 'someone';
        await setSetting(JOB_NAMES_SETTING, on ? 'on' : 'off');
        insertAuditLog('settings', null, on ? 'odoo_job_names_started' : 'odoo_job_names_paused', {}, actor).catch(() => { });
        if (!on) return res.json({ following: false, result: null });
        const result = await applyJobPlan(await buildJobPlan(), { actor: `odoo-sync (${actor})` });
        res.json({ following: true, result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ---------- subscriptions and rentals (Billing) ----------
// The review: per customer, its live rental subscriptions and leased trailers, each trailer
// with its confirmed link or a suggestion, and what its rental is priced at today.
app.get('/api/odoo/links', async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.json({ enabled: false });
        res.json({ enabled: true, ...(await buildLinkReview()) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const actorOf = (req) => req.user?.display_name || req.user?.username || 'someone';

app.post('/api/odoo/links/confirm', requireRole('admin', 'technician'), async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.status(400).json({ error: 'Odoo is not set up' });
        const items = Array.isArray(req.body?.items) ? req.body.items.slice(0, 500) : [];
        if (!items.length) return res.status(400).json({ error: 'Nothing to confirm' });
        res.json(await confirmLinks(items, actorOf(req)));
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/odoo/links/none', requireRole('admin', 'technician'), async (req, res) => {
    try {
        await markNoSubscription(req.body?.trailer_id, actorOf(req));
        res.json({ ok: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/odoo/links/unlink', requireRole('admin', 'technician'), async (req, res) => {
    try {
        const before = await unlinkTrailer(req.body?.trailer_id, actorOf(req));
        if (!before) return res.status(404).json({ error: 'That trailer has no link' });
        res.json({ ok: true, before });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/odoo/links/accept-price', requireRole('admin', 'technician'), async (req, res) => {
    try {
        res.json({ ok: true, ...(await acceptPrice(req.body?.trailer_id, actorOf(req))) });
    } catch (err) {
        res.status(400).json({ error: err.message });
    }
});

// What Odoo says about one trailer, for the trailer page. Never includes money.
app.get('/api/odoo/vehicle', async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.json({ enabled: false });
        const unit = normalizeUnitName(req.query.unit);
        if (!unit) return res.json({ enabled: true, vehicle: null });
        const [vehicles, partners] = await Promise.all([getOdooRecords('fleet.vehicle'), getOdooRecords('res.partner')]);
        const matches = vehicles.filter(v => isTrailerVehicle(v, ODOO_TRAILER_MODEL) && plateToUnit(v.license_plate) === unit);
        if (matches.length !== 1) return res.json({ enabled: true, vehicle: null, ambiguous: matches.length > 1 });
        const v = matches[0];
        const driver = partners.find(p => p.id === m2oId(v.driver_id));
        res.json({
            enabled: true,
            vehicle: {
                id: v.id, plate: v.license_plate, vin: v.vin_sn || null, location: v.location || null,
                status: odooStateInfo(m2oName(v.state_id)).label,
                customer: m2oName(driver?.commercial_partner_id) ?? m2oName(v.driver_id),
                url: `${ODOO_URL.replace(/\/+$/, '')}/odoo/fleet/${v.id}`,
            },
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Start or pause bringing Odoo's open tickets into the help desk. Starting imports
// straight away from the last copy; after that every sync keeps them up to date.
app.post('/api/odoo/helpdesk-import', requireRole('admin', 'technician'), async (req, res) => {
    try {
        if (!ODOO_ENABLED || !ODOO_IMPORT_TICKETS) return res.status(400).json({ error: 'The Odoo help desk import is not set up' });
        const on = req.body?.on === true;
        await setSetting(TICKET_IMPORT_SETTING, on ? 'on' : 'off');
        const actor = req.user?.display_name || req.user?.username || 'someone';
        insertAuditLog('settings', null, on ? 'odoo_ticket_import_started' : 'odoo_ticket_import_paused', {}, actor).catch(() => { });
        const result = on ? await importOdooTickets() : null;
        res.json({ importing: on, result });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/odoo/sync', requireRole('admin', 'technician'), async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.status(400).json({ error: 'Odoo is not set up' });
        const run = await runOdooSync({ trigger: `manual: ${req.user?.display_name || req.user?.username || 'someone'}` });
        if (run.status === 'busy') return res.status(409).json({ error: 'A sync is already running' });
        res.json({ run });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

}
