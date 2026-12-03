import { SITES_CACHE_TTL, VRM_USER_ID } from '../config.js';
import { getHistory } from '../db.js';
import { vrmFetch } from '../services/vrmClient.js';
import { liveRecords, goneDevices } from '../services/diag.js';
import { readableRecords } from '../services/voltageCheck.js';
import { requireRole } from '../middleware/auth.js';
import { buildTrailerBoard } from '../services/board.js';
import { trailerLocation } from '../services/place.js';
import { setPositionByHand, removeHandPosition } from '../services/position.js';
import { lastVrmPoll } from '../services/vrmPoller.js';
import { dbAvailable, pepwaveCache, setSitesCache, sitesCache, sitesCacheTime } from '../state.js';

export function registerSitesRoutes(app) {

app.get('/api/sites', async (req, res) => {
    try {
        if (!sitesCache || Date.now() - sitesCacheTime >= SITES_CACHE_TTL) {
            const data = await vrmFetch(`/users/${VRM_USER_ID}/installations`);
            setSitesCache(data);
        }
        // Augment with IC2-only devices (those without VRM)
        const vrmNames = new Set((sitesCache.records || []).map(r => r.name));
        const ic2Only = [];
        for (const [name, dev] of pepwaveCache.entries()) {
            if (!vrmNames.has(name)) {
                ic2Only.push({
                    idSite: -dev.id,
                    name: name,
                    identifier: name,
                    ic2_only: true,
                });
            }
        }
        const augmented = {
            ...sitesCache,
            records: [...(sitesCache.records || []), ...ic2Only],
        };
        res.json(augmented);
    } catch (err) {
        console.error('Error fetching sites:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// VRM's installation list with its optional fields (timezone, last data, live readings), as it comes.
// Admin only: for checking what VRM reports about each Cerbo.
app.get('/api/debug/vrm-installations', requireRole('admin'), async (req, res) => {
    try {
        // ?status=1: how the last poll went (how many Cerbos were read, how many had nothing new)
        if (req.query.status) return res.json({ ...lastVrmPoll });
        res.json(await vrmFetch(`/users/${VRM_USER_ID}/installations?extended=1`));
    } catch (err) {
        res.status(502).json({ error: err.message });
    }
});

app.get('/api/sites/:id/diagnostics', async (req, res) => {
    try {
        const data = await vrmFetch(`/installations/${req.params.id}/diagnostics?count=200`);
        // Only current readings, as the poller reads them (?raw=1: everything VRM lists, for checking)
        if (req.query.raw || !Array.isArray(data?.records)) return res.json(data);
        // ...and nothing from a battery monitor the Cerbo itself has stopped using (services/voltageCheck.js)
        res.json({ ...data, records: readableRecords(liveRecords(data.records)).records, devices_gone: goneDevices(data.records) });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Where a trailer is: its router's GPS position, the town and state it falls in, and how far that is
// from the site it is placed on. :id is any telemetry id the trailer is known by (negative for a
// trailer with a router and no Cerbo).
app.get('/api/sites/:id/location', async (req, res) => {
    try {
        const id = Number(req.params.id);
        const row = (await buildTrailerBoard()).find(r => r.site_id === id || (r.site_ids || []).includes(id));
        if (!row) return res.status(404).json({ success: false, error: 'Trailer not found' });
        res.json({ success: true, location: await trailerLocation(row) });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// A person says where a trailer is, for one whose router is not reporting a position. It is shown as
// entered by hand and gives way to the router's next position.
//   body: { coords: "37.67888, -97.02977", check: true to only look the spot up }
app.post('/api/sites/:id/position', requireRole('admin', 'technician'), async (req, res) => {
    try {
        const done = await setPositionByHand(Number(req.params.id), req.body || {}, req.user ? req.user.display_name : 'system');
        if (done.error) return res.status(done.status || 400).json({ success: false, error: done.error });
        res.json({ success: true, ...done });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/sites/:id/position', requireRole('admin', 'technician'), async (req, res) => {
    try {
        const done = await removeHandPosition(Number(req.params.id), req.user ? req.user.display_name : 'system');
        if (done.error) return res.status(done.status || 400).json({ success: false, error: done.error });
        res.json({ success: true, ...done });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/sites/:id/alarms', async (req, res) => {
    try {
        const data = await vrmFetch(`/installations/${req.params.id}/alarms?count=50`);
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/sites/:id/system', async (req, res) => {
    try {
        const data = await vrmFetch(`/installations/${req.params.id}/system-overview`);
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/sites/:id/stats', async (req, res) => {
    try {
        const { start, end } = req.query;
        const data = await vrmFetch(
            `/installations/${req.params.id}/stats?start=${start}&end=${end}&type=live_feed&attributeCodes[]=bs&attributeCodes[]=bv&attributeCodes[]=Pdc&attributeCodes[]=total_solar_yield`
        );
        res.json(data);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/history/:id', async (req, res) => {
    try {
        if (!dbAvailable) {
            return res.json({ success: true, records: [] });
        }
        const { start, end } = req.query;
        const rows = await getHistory(
            parseInt(req.params.id),
            parseInt(start) || 0,
            parseInt(end) || Date.now()
        );
        res.json({ success: true, records: rows });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

}
