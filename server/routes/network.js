import { getPepwaveDailyUsage, getPepwaveHistory } from '../db.js';
import { dbAvailable, lastIc2Poll, offlineTimestamps, pepwaveCache } from '../state.js';
import { rosterEntryForRouter } from '../services/roster.js';
import { parseDeviceTime } from '../lib/util.js';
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
            // When InControl last heard from it; our own "first seen offline" only as a fallback,
            // because that resets to now whenever this server restarts
            offline_since: r.online ? null : (parseDeviceTime(r.last_online) ?? offlineTimestamps.get(r.name) ?? null),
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
        const data = await ic2Fetch(`/rest/o/${IC2_ORG_ID}/g/${IC2_GROUP_ID}/client${req.query.inactive ? '?show_inactive=true' : ''}`);
        res.json(data);
    } catch (err) {
        res.status(502).json({ error: err.message });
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
