// ============================================================
// Odoo sync: status, the fleet comparison, and "sync now".
// Staff only (customer logins never reach non-portal routes).
// Phase 1 is read-only on both sides: it shows where Odoo and
// OMNI disagree and changes neither.
// ============================================================
import { ODOO_ENABLED, ODOO_URL, ODOO_SYNC_MINUTES, ODOO_TRAILER_MODEL, ODOO_RENTAL_PRODUCT } from '../config.js';
import { getOdooRecords, getOdooRecordCounts, getOdooRuns } from '../db.js';
import { requireRole } from '../middleware/auth.js';
import { buildTrailerBoard } from '../services/board.js';
import { compareFleet, DIFF_TYPES } from '../services/odooCompare.js';
import { isRentalLine, m2oId } from '../services/odooMap.js';
import { runOdooSync, odooSyncRunning } from '../services/odooSync.js';

export function registerOdooRoutes(app) {

// Is the link on, and how did the last runs go?
app.get('/api/odoo/status', async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.json({ enabled: false });
        const [runs, records] = await Promise.all([getOdooRuns(8), getOdooRecordCounts()]);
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
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Where the two fleets disagree. No dollar figures: this is shown in every workspace.
app.get('/api/odoo/fleet-diff', async (req, res) => {
    try {
        if (!ODOO_ENABLED) return res.json({ enabled: false });
        const [rows, vehicles, partners, lines, orders] = await Promise.all([
            buildTrailerBoard(),
            getOdooRecords('fleet.vehicle'),
            getOdooRecords('res.partner'),
            getOdooRecords('sale.order.line'),
            getOdooRecords('sale.order'),
        ]);
        const result = compareFleet({ rows, vehicles, partners, modelName: ODOO_TRAILER_MODEL });
        const rentalLines = lines.filter(l => isRentalLine(l, ODOO_RENTAL_PRODUCT));
        const customers = new Set();
        const partnerById = new Map(partners.map(p => [p.id, p]));
        for (const o of orders) {
            const p = partnerById.get(m2oId(o.partner_id));
            customers.add(m2oId(p?.commercial_partner_id) ?? m2oId(o.partner_id));
        }
        res.json({
            enabled: true,
            synced: vehicles.length > 0,
            types: DIFF_TYPES,
            ...result,
            subscriptions: {
                count: orders.length,
                trailers_covered: rentalLines.reduce((s, l) => s + (Number(l.product_uom_qty) || 0), 0),
                customers: customers.size,
            },
            omni: {
                on_rent: rows.filter(r => r.rental).length,
                with_customer: rows.filter(r => r.customer).length,
            },
        });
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
