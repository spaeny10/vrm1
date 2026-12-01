// ============================================================
// Assistant workflows. Each one prepares something for a person:
// a triage note, a reply draft, a forecast list, reconciliation
// advice, a visit plan, a customer report. None of them sends,
// bills or closes anything.
// ============================================================
import { TRAILER_SPECS, batteryFor } from '../config.js';
import { getJobSites, getRentals, getTicketRefs, getUpcomingMaintenance, insertAuditLog } from '../db.js';
import { requireRole } from '../middleware/auth.js';
import { aiConfigured, triageTicket, draftReply, reconcileAdvice, customerReport } from '../services/assist.js';
import { buildTrailerBoard } from '../services/board.js';
import { computeTrailerIntelligence } from '../services/intelligence.js';
import { buildLinkReview } from '../services/odooLinks.js';
import { forecastWatch, planVisits, relatedCustomers } from '../services/outlook.js';
import { getCachedWeather, warmWeather } from '../services/weather.js';
import { openRequestFor } from '../services/autoRequests.js';

const staff = requireRole('admin', 'technician');
const actor = (req) => req.user?.display_name || req.user?.username || 'someone';
// The model can be slow or unavailable; say so in words a person can act on
const aiError = (res, err) => res.status(/not configured/.test(err.message) ? 501 : 502).json({ error: err.message });

let forecastCache = { at: 0, value: null };

export function registerAssistRoutes(app) {

app.get('/api/assist/status', (req, res) => res.json({ ai: aiConfigured() }));

// 1. Triage note: written into the request as an internal note
app.post('/api/tickets/:id/triage', staff, async (req, res) => {
    try {
        const message = await triageTicket(parseInt(req.params.id));
        insertAuditLog('ticket', parseInt(req.params.id), 'ticket_triaged', {}, actor(req)).catch(() => { });
        res.json({ message });
    } catch (err) { aiError(res, err); }
});

// 2. Reply draft: returned to the composer, never sent from here
app.post('/api/tickets/:id/draft-reply', staff, async (req, res) => {
    try {
        res.json({ draft: await draftReply(parseInt(req.params.id), (req.user?.display_name || '').split(' ')[0] || null) });
    } catch (err) { aiError(res, err); }
});

// 3. Forecast watch: trailers the weather will run low over the next two days
app.get('/api/forecast/watch', async (req, res) => {
    try {
        if (forecastCache.value && Date.now() - forecastCache.at < 10 * 60 * 1000) return res.json(forecastCache.value);
        const rows = (await buildTrailerBoard()).filter(r => r.in_service && r.site_id != null && r.soc != null);
        const trailers = [];
        const places = [];
        for (const r of rows) {
            const intel = await computeTrailerIntelligence(r.site_id).catch(() => null);
            const lat = intel?.location?.latitude ?? r.latitude, lon = intel?.location?.longitude ?? r.longitude;
            if (lat != null && lon != null) places.push({ latitude: lat, longitude: lon });
            trailers.push({ key: r.key, unit: r.unit, site_id: r.site_id, site: r.site?.name || null, customer: r.customer?.name || null, soc: r.soc, total_wh: batteryFor(r.unit).total_wh, useWh: intel?.energy?.avg_daily_consumption_wh ?? null, lat, lon });
        }
        const warm = warmWeather(places);
        if (warm.missing > 0) await Promise.race([warm.done, new Promise(r => setTimeout(r, 5000))]);
        for (const t of trailers) t.forecast = t.lat != null ? getCachedWeather(t.lat, t.lon)?.forecast_3d || null : null;
        const value = { ...forecastWatch({ trailers, specs: { total_watts: TRAILER_SPECS.solar.total_watts, system_efficiency: TRAILER_SPECS.solar.system_efficiency, total_wh: TRAILER_SPECS.battery.total_wh } }), generated_at: Date.now() };
        forecastCache = { at: Date.now(), value };
        res.json(value);
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// 4. Reconciliation advice for one customer on the subscriptions view
app.post('/api/odoo/links/investigate', staff, async (req, res) => {
    try {
        const review = await buildLinkReview();
        const group = review.groups.find(g => g.customer_id === Number(req.body?.customer_id));
        if (!group) return res.status(404).json({ error: 'That customer is not on the review' });
        const related = (relatedCustomers(review.groups).get(group.customer_id) || []).map(r => review.groups.find(g => g.customer_id === r.customer_id)).filter(Boolean);
        res.json({ advice: await reconcileAdvice(group, related) });
    } catch (err) { aiError(res, err); }
});

// 5. Visit planner: everything that needs someone on site, grouped into trips
app.get('/api/visits/plan', async (req, res) => {
    try {
        const [rows, sites, rentals, upcoming, open] = await Promise.all([buildTrailerBoard(), getJobSites(), getRentals({ open: true }), getUpcomingMaintenance(14).catch(() => []), getTicketRefs({ openOnly: true }).catch(() => [])]);
        const siteById = new Map(sites.map(s => [s.id, s]));
        const at = (siteId, lat, lon) => {
            const s = siteById.get(siteId);
            const la = lat ?? s?.latitude, lo = lon ?? s?.longitude;
            return { lat: la != null ? Number(la) : null, lon: lo != null ? Number(lo) : null, site: s?.name || null, site_id: s?.id ?? null };
        };
        const stops = [];
        for (const r of rows) {
            if (!r.in_service || (r.health !== 'offline' && r.health !== 'attention')) continue;
            stops.push({ id: `t${r.key}`, kind: r.health, unit: r.unit, reason: r.diagnosis || r.health, link: r.site_id != null ? `/trailer/${r.site_id}` : null, request: openRequestFor(r, open), ...at(r.site?.id, r.latitude, r.longitude) });
        }
        for (const r of rentals) {
            const kind = r.status === 'reserved' ? 'delivery' : (r.status === 'awaiting_pickup' || r.status === 'called_off') ? 'pickup' : null;
            if (!kind || !r.job_site_id) continue;
            stops.push({ id: `r${r.id}`, kind, unit: r.unit_number, reason: kind === 'delivery' ? 'Reserved: deliver' : r.status === 'called_off' ? 'Called off: pick up' : 'Awaiting pickup', link: '/rentals', ...at(r.job_site_id) });
        }
        for (const m of upcoming) {
            if (!m.job_site_id) continue;
            stops.push({ id: `m${m.id}`, kind: 'service', unit: m.trailer_name || null, reason: `${m.title}${m.scheduled_date ? ` (${new Date(Number(m.scheduled_date)).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })})` : ''}`, link: '/maintenance', ...at(m.job_site_id) });
        }
        res.json({ ...planVisits({ stops }), total: stops.length });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// 6. Monthly summary for one customer. Figures always; the written summary when the assistant is set up.
app.get('/api/companies/:id/report', async (req, res) => {
    try {
        const month = /^\d{4}-\d{2}$/.test(req.query.month || '') ? req.query.month : new Date().toISOString().slice(0, 7);
        res.json(await customerReport(parseInt(req.params.id), month));
    } catch (err) { res.status(/not found/i.test(err.message) ? 404 : 500).json({ error: err.message }); }
});

}
