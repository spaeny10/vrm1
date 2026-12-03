import { getPepwaveDailyUsage, getPepwaveHistory, getSpeedTests, speedTestCounts } from '../db.js';
import { speedBar, speedTestStatus, pollSpeedTests } from '../services/speedTests.js';
import { dbAvailable, lastIc2Poll, offlineTimestamps, pepwaveCache, routerClients } from '../state.js';
import { summarizeRouter, clientsStatus } from '../services/routerClients.js';
import { rosterEntryForRouter } from '../services/roster.js';
import { routerOfflineAt } from '../services/ic2Time.js';
import { requireRole } from '../middleware/auth.js';
import { ic2Fetch } from '../services/ic2Client.js';
import { IC2_ORG_ID, IC2_GROUP_ID } from '../config.js';

export function registerNetworkRoutes(app) {

// ============================================================
// Fleet network: Pepwave device data
// ============================================================
app.get('/api/fleet/network', (req, res) => {
    const records = Array.from(pepwaveCache.values()).map(r => {
        const owner = rosterEntryForRouter(r.id);
        return {
            ...r,
            // When InControl says it went offline; our own "first seen offline" only as a fallback,
            // because that resets to now whenever this server restarts
            offline_since: r.online ? null : (routerOfflineAt(r) ?? offlineTimestamps.get(r.name) ?? null),
            // The trailer this router belongs to. A router in the yard being off is not a problem.
            unit: owner?.unit || r.name,
            trailer_key: owner?.key || null,
            in_service: owner ? (owner.in_service && !owner.hidden) : true,
        };
    });
    records.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    res.json({
        success: true,
        records,
        last_poll: lastIc2Poll,
        device_count: records.length,
    });
});

// What InControl says is connected to the routers right now, as it comes (admin only): for checking
// what the client list looks like on this fleet. ?inactive=1 includes clients no longer connected.
app.get('/api/debug/ic2-clients', requireRole('admin'), async (req, res) => {
    try {
        // ?status=1: how the last poll, save and start-up reload of the client list went
        if (req.query.status) return res.json({ ...clientsStatus, remembered_routers: routerClients.size, with_shortfall: [...routerClients.values()].filter(e => e.short_since).length });
        const data = await ic2Fetch(`/rest/o/${IC2_ORG_ID}/g/${IC2_GROUP_ID}/client${req.query.inactive ? '?show_inactive=true' : ''}`);
        res.json(data);
    } catch (err) {
        res.status(502).json({ error: err.message });
    }
});

// What InControl answers for any of its read addresses, as it comes (admin only): for finding out
// what InControl holds before OMNI is taught to read it. Read-only: ic2Fetch only ever asks (GET).
//   ?path=/d/123/loc            under this fleet's group
//   ?scope=org&path=/d          under the organisation
app.get('/api/debug/ic2', requireRole('admin'), async (req, res) => {
    const path = String(req.query.path || '');
    if (!/^\/[A-Za-z0-9_/.-]*(\?[A-Za-z0-9_=&.,:%+-]*)?$/.test(path) || path.includes('..')) return res.status(400).json({ error: 'path must look like /d/123/loc' });
    const base = req.query.scope === 'org' ? `/rest/o/${IC2_ORG_ID}` : `/rest/o/${IC2_ORG_ID}/g/${IC2_GROUP_ID}`;
    try {
        res.json({ ok: true, asked: path, answer: await ic2Fetch(`${base}${path}`) });
    } catch (err) {
        res.json({ ok: false, asked: path, error: String(err.message).slice(0, 400) });
    }
});

// A router's speed tests: the results of the test InControl runs on it, as OMNI has kept them,
// oldest first, and the bar InControl holds the latest one's profile to.
//   ?days=90 (1 to 365)
app.get('/api/fleet/network/:name/speed-tests', async (req, res) => {
    try {
        const router = pepwaveCache.get(req.params.name);
        if (!router) return res.status(404).json({ success: false, error: 'Device not found' });
        const days = Math.min(365, Math.max(1, parseInt(req.query.days) || 90));
        const tests = dbAvailable ? await getSpeedTests(router.id, Date.now() - days * 86400000) : [];
        const latest = tests[tests.length - 1] || null;
        res.json({ success: true, tests, bar: speedBar(latest?.profile_id), read_at: speedTestStatus.at });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// How reading speed tests from InControl is going, and how much is kept (admin only). ?run=1 reads now.
app.get('/api/debug/speed-tests', requireRole('admin'), async (req, res) => {
    try {
        if (req.query.run) pollSpeedTests().catch(() => { });
        res.json({ status: speedTestStatus, kept: await speedTestCounts() });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Debug: check bandwidth data source for a specific device
app.get('/api/debug/bandwidth', (req, res) => {
    const sample = Array.from(pepwaveCache.values()).slice(0, 3).map(r => ({
        name: r.name, id: r.id, usage_mb: r.usage_mb, tx_mb: r.tx_mb, rx_mb: r.rx_mb,
    }));
    res.json({ sample, cache_size: pepwaveCache.size });
});

app.get('/api/fleet/network/:name', (req, res) => {
    const name = decodeURIComponent(req.params.name);
    const device = pepwaveCache.get(name);
    if (!device) {
        return res.status(404).json({ error: 'Device not found' });
    }
    res.json({ success: true, data: device });
});

// Pepwave device history (time-series)
// What is plugged into this router: connected now, and devices that were and are not any more
app.get('/api/fleet/network/:name/clients', (req, res) => {
    const device = pepwaveCache.get(req.params.name);
    if (!device) return res.status(404).json({ error: 'Device not found' });
    const entry = routerClients.get(device.id);
    const unit = rosterEntryForRouter(device.name)?.unit || device.name;
    const summary = summarizeRouter(entry, { unit });
    const order = { camera: 0, cerbo: 1, switch: 2, other: 3 };
    const clients = entry ? [...entry.clients.values()].map(c => ({
        mac: c.mac, kind: c.kind, name: c.name, manufacturer: c.manufacturer, connection: c.connection, ip: c.ip, ssid: c.ssid, signal: c.signal,
        connected: c.last_seen === entry.at, first_seen: c.first_seen, last_seen: c.last_seen,
    })).sort((a, b) => (order[a.kind] - order[b.kind]) || (b.connected - a.connected) || String(a.ip || '').localeCompare(String(b.ip || ''), undefined, { numeric: true })) : [];
    res.json({ success: true, online: !!device.online, checked_at: entry?.at || null, listed: summary.listed, cameras: summary.cameras, cerbo: summary.cerbo, clients });
});

app.get('/api/fleet/network/:name/history', async (req, res) => {
    try {
        if (!dbAvailable) {
            return res.json({ success: true, records: [] });
        }
        const name = decodeURIComponent(req.params.name);
        const { start, end } = req.query;
        const rows = await getPepwaveHistory(
            name,
            parseInt(start) || 0,
            parseInt(end) || Date.now()
        );
        res.json({ success: true, records: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Pepwave daily usage aggregation
app.get('/api/fleet/network/:name/daily', async (req, res) => {
    try {
        if (!dbAvailable) {
            return res.json({ success: true, records: [] });
        }
        const name = decodeURIComponent(req.params.name);
        const days = parseInt(req.query.days) || 30;
        const rows = await getPepwaveDailyUsage(name, days);
        res.json({ success: true, records: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

}
