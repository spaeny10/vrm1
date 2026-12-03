import { TRAILER_SPECS, anthropic, AI_QUERY_MODEL, batteryFor, BATTERY_NOTE } from '../config.js';
import { listTickets, listAskConversations, getAskConversation, getAskMessages, createAskConversation, addAskExchange, deleteAskConversation, getAllContentForEmbedding, getBatteryHistory, getEmbeddingStats, getMaintenanceStats, getSnapshotsNear, getUpcomingMaintenance, semanticSearch, upsertEmbedding } from '../db.js';
import { embedAlerts, embedJobSites, embedMaintenanceLogs, embedPepwaveDevices, embedSiteSnapshots, generateQueryEmbedding, isConfigured as isEmbeddingsConfigured } from '../embeddings.js';
import { hasVrmData, todayStr } from '../lib/util.js';
import { FLEET_TZ } from '../lib/days.js';
import { aiLimiter, requireRole } from '../middleware/auth.js';
import { computeAlerts } from '../services/alerts.js';
import { computeTrailerIntelligence } from '../services/intelligence.js';
import { voltageIssueText } from '../services/voltageCheck.js';
import { batteryTrend as readBatteryTrend, batteryTrendText } from '../services/batteryHealth.js';
import { buildTrailerBoard } from '../services/board.js';
import { dailyEnergy, dbAvailable, dbPool, gpsCache, pepwaveCache, pgvectorAvailable, snapshotCache } from '../state.js';
import { getCachedWeather } from '../services/weather.js';
import { answerQuestion, trendAndSky, historyForModel, titleFor, CONTEXT_NOTES, SQL_RULES, ANSWER_RULES, RESPONSE_FORMAT, CONVERSATION_RULES } from '../services/askFleet.js';

// One model call that returns the words of the reply. Current models think before they write and
// that thinking counts against max_tokens, so the limit is the length wanted plus room to think;
// a reply with no words in it is an error, never a blank answer.
const THINKING_ROOM = 6000;

// What went wrong with a model call, in words a person can act on (not the API's raw JSON)
function aiError(err) {
    const status = err?.status;
    const detail = err?.error?.error?.message || err?.message || 'unknown error';
    if (status === 401 || status === 403) return 'The AI key on this server was rejected. An administrator needs to check ANTHROPIC_API_KEY.';
    if (status === 404 && /model/i.test(detail)) return 'The AI model OMNI is set to use (' + AI_QUERY_MODEL + ') is no longer available. An administrator needs to set AI_QUERY_MODEL to a current model.';
    if (status === 429 || status === 503 || status === 529) return 'The assistant is busy right now. Try again in a moment.';
    return detail;
}
async function complete({ system, user, maxTokens, history = [] }) {
    const msg = await anthropic.messages.create({
        model: AI_QUERY_MODEL,
        max_tokens: maxTokens + THINKING_ROOM,
        system,
        messages: [...history, { role: 'user', content: user }],
    });
    const text = (msg?.content || []).filter(b => b.type === 'text').map(b => b.text).join('').trim();
    if (!text) throw new Error(msg?.stop_reason === 'refusal' ? 'The assistant declined to answer this' : 'The assistant returned nothing. Try again.');
    return text;
}

// ============================================================
// Natural Language Query (Claude-powered)
// ============================================================
const FLEET_SCHEMA = `
You are a fleet data assistant for a solar-powered trailer monitoring system.
The system tracks ~110 trailers across ~53 construction job sites. HQ is in Kansas.
"Site" = construction job site. "Trailer" = individual VRM solar installation.

Database tables:

1. site_snapshots — VRM power data (one row per trailer per 5-min poll)
   Columns: id SERIAL, site_id INTEGER, site_name TEXT, timestamp BIGINT (ms),
   battery_soc REAL (0-100%), battery_voltage REAL (V), battery_current REAL (A),
   battery_temp REAL (°C), battery_power REAL (W), solar_watts REAL (W),
   solar_yield_today REAL (kWh), solar_yield_yesterday REAL (kWh), charge_state TEXT,
   consumed_ah REAL (amp-hours the battery stands below full, per the BMS: NOT a day's consumption, often 0),
   dc_load_watts REAL (DC load power in watts), load_current REAL (load amps),
   load_state TEXT (on/off), inverter_mode TEXT, mppt_state TEXT,
   alarm_reason TEXT, error_code TEXT, lifetime_yield_kwh REAL (cumulative solar kWh),
   time_to_go_min REAL (Victron's time-to-go estimate; despite the name the figure is in HOURS)

2. pepwave_snapshots — Pepwave network data (one row per device per 5-min poll)
   Columns: id SERIAL, device_name TEXT, timestamp BIGINT (ms),
   online BOOLEAN, signal_bar INTEGER (0-5), rsrp REAL (dBm, good > -90, fair > -105, poor < -105),
   rsrq REAL (dB), rssi REAL (dBm), sinr REAL (dB, higher=better),
   carrier TEXT, technology TEXT (LTE/5G/etc), usage_mb REAL (running total for the CURRENT DAY per device — never SUM across snapshots; use MAX per device per day),
   tx_mb REAL, rx_mb REAL, client_count INTEGER, uptime INTEGER (seconds), wan_ip TEXT

3. job_sites — Construction locations (one row per physical location)
   Columns: id SERIAL, name TEXT, latitude DOUBLE PRECISION, longitude DOUBLE PRECISION,
   address TEXT, status TEXT ('active'|'standby'|'completed'), notes TEXT,
   uid TEXT, company_id INTEGER REFERENCES companies(id) (the customer), is_headquarters BOOLEAN,
   geofence_radius_m INTEGER, created_at BIGINT (ms), updated_at BIGINT (ms)
   NOTE: job_sites.customer_name is legacy and always empty — use companies via company_id.

4. trailer_assignments — Links trailers to job sites
   Columns: id SERIAL, site_id INTEGER (VRM idSite, UNIQUE), site_name TEXT,
   job_site_id INTEGER REFERENCES job_sites(id), latitude DOUBLE PRECISION,
   longitude DOUBLE PRECISION, manual_override BOOLEAN, assigned_at BIGINT (ms)

5. maintenance_logs — Service/repair tracking
   Columns: id SERIAL, job_site_id INTEGER REFERENCES job_sites(id), site_id INTEGER (trailer, nullable),
   visit_type TEXT ('inspection'|'repair'|'scheduled'|'emergency'|'installation'|'decommission'),
   status TEXT ('scheduled'|'in_progress'|'completed'|'cancelled'),
   title TEXT, description TEXT, technician TEXT,
   scheduled_date BIGINT (ms), completed_date BIGINT (ms),
   labor_hours REAL, labor_cost_cents INTEGER, parts_cost_cents INTEGER,
   parts_used JSONB, created_at BIGINT (ms), updated_at BIGINT (ms)

6. analytics_daily_metrics — Pre-computed daily aggregates per trailer
   Columns: id SERIAL, date DATE, site_id INTEGER, avg_soc REAL, min_soc REAL, max_soc REAL,
   solar_yield_kwh REAL, avg_voltage REAL, avg_signal_bar REAL, data_usage_mb REAL,
   uptime_percent REAL, created_at BIGINT (ms). UNIQUE(site_id, date)

7. daily_energy_summary — Daily solar yield and consumption per trailer. A day runs midnight to midnight on the fleet's clock (US Central), not UTC.
   Columns: site_id INTEGER, date DATE, site_name TEXT, yield_wh NUMERIC (solar Wh),
   consumed_wh NUMERIC (consumption Wh), soc_start_of_day REAL, expected_yield_wh NUMERIC,
   consumption_source TEXT ('DC power accumulation' = the measured load added up over the day, the normal source | 'SOC delta estimate' = a rough estimate when no load is read | 'CE diagnostic' = older rows: battery depth below full, not a day's use),
   battery_soc_eod REAL (battery SOC % at the end of the day, i.e. midnight), battery_soc_peak REAL (the highest it got that day), reached_float BOOLEAN (the charger reached float that day: battery full, charger holding back), mppt_state_eod INTEGER (charger state at the day's last reading: 0=Off, 3=Bulk, 4=Absorption, 5=Float, 6=Storage),
   updated_at BIGINT (ms). PRIMARY KEY(site_id, date)

8. site_notes — Communications and log of interactions per job site
   Columns: id SERIAL, job_site_id INTEGER REFERENCES job_sites(id),
   note TEXT, author TEXT, created_at BIGINT (ms)

9. companies — Customers. Columns: id SERIAL, name TEXT, city TEXT, state TEXT

10. trailers — Fleet asset registry. Columns: id SERIAL, unit_number TEXT, vrm_site_id INTEGER
   (= site_snapshots.site_id = trailer_assignments.site_id), status TEXT
   ('available'|'reserved'|'on_rent'|'in_transit'|'maintenance'|'retired'), product_code TEXT

11. rentals — One row per trailer rental. Columns: id SERIAL, trailer_id INTEGER REFERENCES trailers(id),
   job_site_id INTEGER, company_id INTEGER, po_number TEXT, reserved_at DATE, delivered_at DATE,
   billing_start DATE, calloff_at DATE, billing_stop DATE, picked_up_at DATE, returned_at DATE,
   commitment_term TEXT ('monthly'|'6_month'|'1_year'), rate_amount NUMERIC (manual override, usually NULL),
   status TEXT ('reserved'|'delivered'|'billing'|'called_off'|'awaiting_pickup'|'closed'|'cancelled')
   "On rent" / "billing" = status IN ('billing','called_off'). Open rentals = status NOT IN ('closed','cancelled').

12. tickets — Help desk requests (problems reported by customers, the monitoring partner or our team, and requests
   OMNI opens itself when a trailer goes offline). Columns: id SERIAL, subject TEXT,
   status TEXT ('new'|'open'|'waiting'|'resolved'; anything but 'resolved' is OPEN), priority TEXT ('normal'|'urgent'),
   source TEXT ('staff'|'portal'|'auto' = opened by OMNI for an outage|'odoo' = imported), trailer_unit TEXT (e.g. 'Trailer 558'),
   site_id INTEGER (the trailer's VRM site id, = site_snapshots.site_id), trailer_id INTEGER REFERENCES trailers(id),
   job_site_id INTEGER REFERENCES job_sites(id), company_id INTEGER REFERENCES companies(id),
   requester_name TEXT, assignee_id INTEGER REFERENCES users(id) (users.display_name; NULL = unassigned),
   awaiting_reply BOOLEAN (a customer is waiting on us), created_at BIGINT (ms), updated_at BIGINT (ms),
   first_response_at BIGINT (ms), resolved_at BIGINT (ms)
   A request about a trailer has trailer_unit / site_id set; one about a whole site has only job_site_id.

13. ticket_messages — The conversation on a request. Columns: id SERIAL, ticket_id INTEGER REFERENCES tickets(id),
   author_name TEXT, author_role TEXT ('customer'|'staff'|'system'), body TEXT, internal BOOLEAN (a team note), created_at BIGINT (ms)

Also: job_sites.odoo_job_name TEXT is what the customer calls the site (the job name from Odoo, e.g. 'Havana centennial, Colorado');
search it as well as job_sites.name when a question names a job.

   Energy Deficit Context:
   - A "deficit" occurs when consumed_wh > yield_wh on a given date
   - "Idle-throttled deficit": Small deficit (<1 kWh) with high EOD SOC (≥88%) and MPPT in Float/Storage (5/6)
     → Not a problem—just MPPT intentionally throttling excess solar when batteries are full
   - "Real deficit": Deficit not meeting throttle criteria—indicates potential energy shortage
   - Alerts only trigger on 2+ consecutive REAL deficit days (throttled days excluded)

IMPORTANT:
- site_snapshots.site_name matches pepwave_snapshots.device_name (they share trailer names)
- trailer_assignments.site_id matches site_snapshots.site_id
- trailer_assignments.site_name matches pepwave_snapshots.device_name
- To find trailers at a job site: JOIN trailer_assignments ta ON ta.job_site_id = job_sites.id
- Timestamps are epoch milliseconds. Use to_timestamp(timestamp/1000) for date ops.
- Costs in maintenance_logs are in cents (divide by 100 for dollars).
- Always LIMIT results to 50 rows max.
- Only generate SELECT queries. Never INSERT, UPDATE, DELETE, DROP, ALTER, or any DDL/DML.
- For "latest" queries, use DISTINCT ON or subqueries with MAX(timestamp).
- For daily aggregations, group by DATE(to_timestamp(timestamp/1000)).
- PostgreSQL REAL columns: cast to numeric for round(): round(column::numeric, 2)
- For geographic queries (e.g. "trailers in Colorado"), use job_sites.address which contains city/state info. Match on state name: WHERE js.address ILIKE '%Colorado%'. Do NOT match on job site name alone — names like "Big View HQ" don't indicate state.
- job_sites.name may include city and state (e.g. "Aurora, Colorado") OR be a custom name (e.g. "Big View HQ"). Always use the address field for state/location filtering.

Trailer hardware specs: ${TRAILER_SPECS.solar.panels}x ${TRAILER_SPECS.solar.panel_watts}W solar panels (${TRAILER_SPECS.solar.total_watts}W total), ${BATTERY_NOTE}.

Intelligence vocabulary (available in live context below):
- "solar score" → actual yield vs location+weather-adjusted expected yield (0-100+%)
- "solar efficiency" → same as solar score
- "days of autonomy" → stored Wh / avg daily consumption Wh
- "underperforming trailers" → those with 7-day avg solar score below 50%
- "panel performance" → instantaneous solar watts / rated ${TRAILER_SPECS.solar.total_watts}W capacity

Examples:
- "trailers at Downtown site" → JOIN trailer_assignments + job_sites WHERE js.name ILIKE '%downtown%'
- "how many trailers does X have" → rentals r JOIN companies c ON c.id = r.company_id WHERE c.name ILIKE '%X%' AND r.status NOT IN ('closed','cancelled')
- "read notes for site X" → JOIN site_notes sn ON sn.job_site_id = js.id WHERE js.name ILIKE '%X%'
- "which sites have most maintenance costs" → SUM(labor_cost_cents + parts_cost_cents) from maintenance_logs GROUP BY job_site_id
- "low battery trailers" → DISTINCT ON site_snapshots for latest where battery_soc < 30
- "site rankings by SOC" → analytics_daily_metrics AVG(avg_soc) GROUP BY site_id, JOIN job_sites
- "data usage this week" → per device per day take MAX(usage_mb), then SUM those daily maxima
- "underperforming trailers" → use intelligence metrics from live context
- "what's the solar score for trailer X" → use intelligence metrics from live context
`;

// Answer one question about the fleet from the live readings, running one read-only query when
// history would answer it better. history: the conversation so far, as model messages.
async function askTheFleet(question, history = []) {
    // Build real-time context from in-memory caches
    const deviceSummary = [];
    for (const [name, device] of pepwaveCache.entries()) {
        deviceSummary.push(`${name}: ${device.online ? 'online' : 'offline'}, signal=${device.cellular?.signal_bar ?? '?'}/5, rsrp=${device.cellular?.signal?.rsrp ?? '?'}dBm, clients=${device.client_count}, usage=${device.usage_mb}MB`);
    }
    // Where each trailer stood three hours ago, so trend questions don't need a history query
    const earlier = new Map();
    if (dbAvailable) {
        try { for (const r of await getSnapshotsNear(Date.now() - 3 * 3600 * 1000)) earlier.set(r.site_id, r); } catch { /* answer without trends */ }
    }
    const snapshotSummary = [];
    for (const [siteId, snap] of snapshotCache.entries()) {
        if (!hasVrmData(snap)) continue;
        const gps = gpsCache.get(siteId);
        const extra = trendAndSky(snap, earlier.get(siteId), gps ? getCachedWeather(gps.latitude, gps.longitude) : null);
        snapshotSummary.push(`${snap.site_name || 'Site ' + siteId}: SOC=${snap.battery_soc}%, ${snap.battery_voltage}V, solar=${snap.solar_watts}W, charge=${snap.charge_state}, dcLoad=${snap.dc_load_watts ?? '?'}W, inverter=${snap.inverter_mode ?? '?'}, mppt=${snap.mppt_state ?? '?'}${extra ? `, ${extra}` : ''}`);
    }

    // Build intelligence summary from computed metrics
    const intelSummary = [];
    for (const [siteId, snap] of snapshotCache) {
        if (!hasVrmData(snap)) continue;
        try {
            const intel = await computeTrailerIntelligence(siteId);
            if (intel) {
                intelSummary.push(`${intel.site_name}: score=${intel.solar.score ?? '?'}%(${intel.solar.score_label ?? '?'}), autonomy=${intel.battery.days_of_autonomy ?? '?'}d, panel=${intel.solar.panel_performance_pct ?? '?'}%, PSH=${intel.location.peak_sun_hours}h`);
            }
        } catch { }
    }

    // Build maintenance context from DB
    let maintContext = '';
    if (dbAvailable) {
        try {
            const stats = await getMaintenanceStats();
            const upcoming = await getUpcomingMaintenance(14);
            maintContext = `\n\nMaintenance: ${stats.open_count || 0} open, ${stats.overdue_count || 0} overdue, ${stats.upcoming_week || 0} due this week`;
            if (upcoming.length > 0) {
                maintContext += '\nUpcoming maintenance:\n' + upcoming.slice(0, 15).map(m => {
                    const d = m.scheduled_date ? new Date(Number(m.scheduled_date)).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'no date';
                    return `- ${m.title} at ${m.job_site_name || 'unassigned'}, due ${d}, ${m.status}`;
                }).join('\n');
            }
        } catch { }
    }

    // Open help desk requests: which trailer or site, who has it, how long it has been open
    let requestContext = '';
    if (dbAvailable) {
        try {
            const open = (await listTickets({ resolvedSince: Date.now() })).filter(t => t.status !== 'resolved');
            const days = (ms) => Math.max(0, Math.round((Date.now() - Number(ms)) / 86400000));
            requestContext = `\n\nOpen help desk requests (${open.length}):\n` + (open.slice(0, 80).map(t =>
                `request #${t.id}: "${String(t.subject).slice(0, 80)}" | ${t.trailer_unit || 'no trailer'} | ${t.job_site_name || 'no site'} | ${t.status}${t.priority === 'urgent' ? ', urgent' : ''} | ${t.assignee_name || 'unassigned'} | open ${days(t.created_at)}d${t.awaiting_reply ? ' | customer waiting for a reply' : ''}`
            ).join('\n') || 'none');
        } catch { /* answer without them */ }
    }

    // OMNI's own verdict on each trailer: the status every screen, alert and coloured dot goes by
    let healthContext = '';
    try {
        const board = await buildTrailerBoard();
        const word = { good: 'healthy', watch: 'watch', attention: 'needs attention', offline: 'offline', unknown: 'not monitored', inactive: 'not in service' };
        healthContext = `\n\nOMNI health status (${board.length} trailers):\n` + board.map(r =>
            `${r.unit}: ${word[r.health] || r.health}${r.diagnosis ? ` (${r.diagnosis})` : ''} | ${r.in_service ? 'in service' : 'not in service'} | ${r.site?.name || 'no site'}${r.customer?.name ? ` | ${r.customer.name}` : ''}`
            + (r.cameras ? ` | cameras ${r.cameras.connected}/${r.cameras.expected}` : '')
            + (r.vrm_alarms?.length ? ` | Victron alarm: ${r.vrm_alarms.map(a => `${a.what}${a.device ? ` (${a.device})` : ''}${a.since ? ` since ${new Date(a.since).toISOString().slice(0, 10)}` : ''}`).join(', ')}` : '')
            + (r.cerbo_link ? ` | Cerbo ${r.cerbo_link.connected ? (r.cerbo_link.connection === 'wifi' ? `on Wi-Fi${r.cerbo_link.signal != null ? ` ${r.cerbo_link.signal}dBm` : ''}` : 'wired') : 'not on the router'}` : '')
        ).join('\n');
    } catch { /* answer without it */ }

    const liveContext = `\nCurrent live data (${new Date().toISOString()}):\n` +
        `Pepwave devices (${deviceSummary.length} total):\n${deviceSummary.join('\n')}\n\n` +
        `VRM sites (${snapshotSummary.length} total):\n${snapshotSummary.join('\n')}` +
        healthContext +
        requestContext +
        (intelSummary.length > 0 ? `\n\nIntelligence metrics (specs: ${TRAILER_SPECS.solar.total_watts}W solar; battery ${BATTERY_NOTE}):\n${intelSummary.join('\n')}` : '') +
        maintContext;

    const systemPrompt = FLEET_SCHEMA + SQL_RULES + liveContext + CONTEXT_NOTES + ANSWER_RULES + RESPONSE_FORMAT;

    const ask = (system, userText, maxTokens, turns = []) => complete({ system, user: userText, maxTokens, history: turns });

    // One read-only query, cancelled if it runs long
    const runSql = dbAvailable && dbPool ? async (sql) => {
        const client = await dbPool.connect();
        try {
            await client.query('BEGIN TRANSACTION READ ONLY');
            await client.query("SET LOCAL statement_timeout = '20s'");
            const result = await client.query(sql);
            return result.rows;
        } finally {
            await client.query('ROLLBACK').catch(() => { });
            client.release();
        }
    } : null;

    return answerQuestion({ question, system: systemPrompt + (history.length ? CONVERSATION_RULES : ''), ask, runSql, history });
}

export function registerAiRoutes(app) {

// ============================================================
// Agentic Analysis: Claude-powered trailer intelligence
// ============================================================
app.post('/api/analyze/trailer/:id', aiLimiter, async (req, res) => {
    if (!anthropic) {
        return res.status(501).json({ error: 'Claude API key not configured' });
    }

    const siteId = parseInt(req.params.id);
    const snapshot = snapshotCache.get(siteId);
    if (!snapshot) {
        return res.status(404).json({ error: 'Trailer not found or no data' });
    }

    try {
        // Intelligence is null when VRM data is stale (offline trailers) —
        // exactly the units that most need diagnosis, so analyze with what we have
        const intel = (await computeTrailerIntelligence(siteId)) || {
            site_name: snapshot.site_name, location: {}, solar: {}, battery: {}, energy: {}, stale: true,
        };
        const alerts = computeAlerts().filter(a => a.site_id === siteId);
        const energyHistory = dailyEnergy.get(siteId) || {};

        // Find matching Pepwave device
        let pepwaveDevice = null;
        for (const [name, device] of pepwaveCache.entries()) {
            if (name === snapshot.site_name) { pepwaveDevice = device; break; }
        }

        // Get battery health trend from DB
        let batteryTrend = null;
        if (dbAvailable) {
            try {
                const dataPoints = await getBatteryHistory(siteId, 30);
                // The same reading of it the trailer's page shows (services/batteryHealth.js)
                const t = readBatteryTrend(dataPoints, todayStr());
                if (t.trend !== 'insufficient_data') batteryTrend = t;
            } catch { }
        }

        // Helper to format nullable values for AI context
        const fmt = (val, unit = '') => val != null ? `${val}${unit}` : 'N/A';

        // Determine consumption data source for this trailer
        const todayEnergy = energyHistory[todayStr()] || {};
        const consumptionSource = todayEnergy.consumption_source || 'unavailable';

        // Build context for Claude
        const ctx = [
            `TRAILER: ${snapshot.site_name} (ID: ${siteId})`,
            `TIMESTAMP: ${new Date().toISOString()}`,
            `FLEET DAY: ${todayStr()}, local time ${new Date().toLocaleTimeString('en-US', { timeZone: FLEET_TZ, hour: '2-digit', minute: '2-digit' })}. Daily figures run midnight to midnight on this clock (${FLEET_TZ}).`,
            '',
            '=== HARDWARE SPECIFICATIONS ===',
            `Solar: ${TRAILER_SPECS.solar.panels}x ${TRAILER_SPECS.solar.panel_watts}W panels = ${TRAILER_SPECS.solar.total_watts}W total capacity`,
            `Battery: ${batteryFor(snapshot.site_name).count}x ${batteryFor(snapshot.site_name).ah_per_battery}Ah ${batteryFor(snapshot.site_name).voltage}V = ${batteryFor(snapshot.site_name).total_wh}Wh (${(batteryFor(snapshot.site_name).total_wh / 1000).toFixed(1)} kWh)`,
            `System efficiency factor: ${TRAILER_SPECS.solar.system_efficiency * 100}%`,
            '',
            '=== LOCATION & WEATHER ===',
            `GPS: ${intel.location.latitude ?? 'unknown'}, ${intel.location.longitude ?? 'unknown'}`,
            `Peak Sun Hours: ${intel.location.peak_sun_hours}h (source: ${intel.location.data_source})`,
            `Cloud Cover: ${intel.location.cloud_cover_pct !== null ? intel.location.cloud_cover_pct + '%' : 'unknown'}`,
            `Expected Daily Yield: ${fmt(intel.location.expected_daily_yield_wh, 'Wh')}`,
            '',
            '=== LIVE READINGS ===',
            `Battery SOC: ${fmt(snapshot.battery_soc, '%')}`,
            `Battery Voltage: ${fmt(snapshot.battery_voltage, 'V')}`,
            `Battery Current: ${fmt(snapshot.battery_current, 'A')}`,
            `Battery Temp: ${fmt(snapshot.battery_temp, '°C')}`,
            `Battery Power: ${fmt(snapshot.battery_power, 'W')}`,
            `Solar Power (now): ${fmt(snapshot.solar_watts, 'W')}`,
            `Solar Yield Today: ${fmt(snapshot.solar_yield_today, ' kWh')}`,
            `Solar Yield Yesterday: ${fmt(snapshot.solar_yield_yesterday, ' kWh')}`,
            `Charge State: ${fmt(snapshot.charge_state)}`,
            '',
            '=== DEVICE STATUS ===',
            `DC Load Power (now): ${fmt(snapshot.dc_load_watts, 'W')}`,
            ...(snapshot.load_current != null ? [`Load Current: ${snapshot.load_current}A`] : []),
            ...(snapshot.load_state != null ? [`Load Output: ${snapshot.load_state}`] : []),
            ...(snapshot.inverter_mode != null ? [`Inverter Mode: ${snapshot.inverter_mode}`] : []),
            `Alarm Reason: ${snapshot.alarm_reason != null ? snapshot.alarm_reason : 'None'}`,
            `Error Code: ${snapshot.error_code != null ? snapshot.error_code : 'None'}`,
            ...(snapshot.mppt_mode != null ? [`MPPT tracking: ${{ 0: 'off', 1: 'voltage or current limited (holding back)', 2: 'tracking the maximum power point' }[snapshot.mppt_mode] ?? snapshot.mppt_mode}`] : []),
            ...(Number(snapshot.charge_state) === 252 ? ['Charge state 252 is "external control": the Cerbo (DVCC) and the BMS set the charge voltage, so the charger never reports bulk, absorption or float on this trailer.'] : []),
            ...(snapshot.lifetime_yield_kwh != null ? [`Lifetime Yield: ${snapshot.lifetime_yield_kwh} kWh`] : []),
            ...(snapshot.soc_from === 'measured' ? [`SOC SOURCE: measured by the battery's own BMS (the newer build, ${batteryFor(snapshot.site_name).total_ah} Ah bank). On this build the figure is reliable: it follows the energy going in and out. Do not second-guess it from voltage.`] : []),
            ...(snapshot.battery?.bms ? [`Battery itself: ${[snapshot.battery.bms.soh != null ? `health ${snapshot.battery.bms.soh}%` : null, snapshot.battery.bms.modules_online != null ? `${snapshot.battery.bms.modules_online} module(s) online, ${snapshot.battery.bms.modules_offline ?? 0} offline` : null, snapshot.battery.bms.min_cell_v != null ? `cells ${snapshot.battery.bms.min_cell_v} to ${snapshot.battery.bms.max_cell_v} V` : null].filter(Boolean).join('; ') || 'nothing reported'}`] : []),
            ...(snapshot.battery?.shunt_out_of_step ? [`The shunt (BMV) beside the BMS is not synchronised: it reads ${snapshot.battery.shunt_out_of_step.shunt}% against the BMS's ${snapshot.battery.shunt_out_of_step.bms}%. The BMS figure is the one to use.`] : []),
            ...(snapshot.max_power_today_w != null ? [`Peak solar power today: ${snapshot.max_power_today_w} W of ${TRAILER_SPECS.solar.total_watts} W rated`] : []),
            ...(snapshot.cerbo_started_at ? [`Cerbo last restarted: ${new Date(snapshot.cerbo_started_at).toISOString()}`] : []),
            ...(snapshot.soc_from === 'bms' ? [`SOC SOURCE: the battery's own BMS, held to the pack voltage where the voltage is firm (never above what a resting pack at or below about 25.8 V can hold). Voltage alone would say ${snapshot.soc_voltage ?? 'unknown'}%; on LiFePO4 the curve is too flat between about 26.0 and 26.8 V to argue with the BMS there.`] : []),
            ...(snapshot.battery_soc_reported != null && snapshot.soc_from === 'voltage' ? [`The BMS's own percentage: ${snapshot.battery_soc_reported}% (not used: there is no usable BMS figure, so the SOC above is worked out from voltage)`] : []),
            ...((snapshot.devices_gone || []).map(g => `NOT REPORTING to the Cerbo for ${g.hours_behind} hours: ${g.device}. Its last values are not shown.`)),
            ...(voltageIssueText(snapshot.voltage_check) ? [`SENSORS DISAGREE: ${voltageIssueText(snapshot.voltage_check)}.`] : []),
            '',
            '=== COMPUTED INTELLIGENCE ===',
            `Yesterday's Solar Score: ${fmt(intel.solar.score, '%')} (${intel.solar.score_label ?? 'N/A'}) — completed day, location+weather adjusted`,
            `${intel.solar.throttled ? '  ⚡ MPPT was throttled (battery full) — score adjusted for idle/float curtailment' : ''}`,
            `${intel.solar.raw_score !== null && intel.solar.raw_score !== intel.solar.score ? `  Raw score before adjustment: ${intel.solar.raw_score}%` : ''}`,
            `7-Day Avg Score: ${fmt(intel.solar.avg_7d_score, '%')} — use this alongside yesterday's score for trend analysis`,
            `Today's Live Score (partial day): ${fmt(intel.solar.today_live_score, '%')} — still accumulating, do NOT use for performance evaluation`,
            `Panel Performance (now): ${fmt(intel.solar.panel_performance_pct, '%')} of ${TRAILER_SPECS.solar.total_watts}W rated`,
            `Days of Autonomy: ${fmt(intel.battery.days_of_autonomy)}`,
            `Est. Charge Time to Full: ${intel.battery.charge_time_hours ? intel.battery.charge_time_hours + 'h' : 'N/A'}`,
            `Battery Temp Status: ${fmt(intel.battery.temp_status)}`,
            `Stored Energy: ${fmt(intel.battery.stored_wh, 'Wh')} of ${batteryFor(snapshot.site_name).total_wh}Wh`,
            `Avg Daily Consumption: ${fmt(intel.energy.avg_daily_consumption_wh, 'Wh')}`,
            `Consumption Data Source: ${consumptionSource}`,
            `Today Balance: ${fmt(intel.energy.today_balance_wh, 'Wh')}`,
        ];

        if (batteryTrend) {
            ctx.push('', '=== DAILY PEAK CHARGE (last 7 completed days) ===');
            ctx.push(`Direction: ${batteryTrend.trend.replace('_', ' ')}`);
            ctx.push(batteryTrendText(batteryTrend));
            ctx.push(`Reached full (95% or more) on ${batteryTrend.full_days} of ${batteryTrend.recent_days} days. Average peak ${batteryTrend.recent_peak_avg}%${batteryTrend.earlier_peak_avg != null ? `, against ${batteryTrend.earlier_peak_avg}% in the three weeks before` : ''}.`);
            if (batteryTrend.days_until_critical == null) ctx.push('No date for reaching 20% is supported by these days: do not give one.');
        }

        if (alerts.length > 0) {
            ctx.push('', '=== ACTIVE ALERTS ===');
            for (const a of alerts) ctx.push(`Energy deficit streak: ${a.streak_days} days (${a.severity})`);
        }

        const energyDays = Object.entries(energyHistory).sort(([a], [b]) => b.localeCompare(a)).slice(0, 14);
        if (energyDays.length > 0) {
            ctx.push('', '=== DAILY ENERGY HISTORY (recent) ===');
            for (const [date, info] of energyDays) {
                ctx.push(`${date}: yield=${info.yield_wh !== null ? Math.round(info.yield_wh) : '?'}Wh, consumed=${info.consumed_wh !== null ? Math.round(info.consumed_wh) : '?'}Wh${info.consumption_source ? ' (' + info.consumption_source + ')' : ''}`);
            }
        }

        if (pepwaveDevice) {
            ctx.push('', '=== NETWORK STATUS ===');
            ctx.push(`Status: ${pepwaveDevice.online ? 'Online' : 'Offline'}`);
            ctx.push(`Signal: ${pepwaveDevice.cellular?.signal_bar ?? '?'}/5 bars`);
            ctx.push(`RSRP: ${pepwaveDevice.cellular?.signal?.rsrp ?? '?'} dBm`);
        }

        const systemPrompt = `You are an expert solar energy systems analyst for a fleet of construction site trailers.
Each trailer has ${TRAILER_SPECS.solar.panels}x ${TRAILER_SPECS.solar.panel_watts}W solar panels (${TRAILER_SPECS.solar.total_watts}W total) and ${BATTERY_NOTE}.

Analyze the trailer data and provide:
1. STATUS SUMMARY (1-2 sentences: overall health assessment)
2. KEY FINDINGS (3-5 bullet points of the most important observations)
3. RECOMMENDATIONS (2-4 specific, actionable recommendations)
4. RISK ASSESSMENT (low/medium/high with brief explanation)

Consider:
- Evaluate solar performance using YESTERDAY'S SCORE (completed day) and the 7-DAY AVERAGE — do NOT use today's live score as it's a partial day still accumulating
- If the MPPT was throttled (idle/float due to full battery), note that reduced yield is expected behavior, not a problem
- Is the battery being drawn down faster than it charges?
- Are there signs of panel degradation or underperformance based on yesterday and the 7-day trend?
- How many days can this trailer run without sunlight?
- Any temperature or voltage concerns?
- Are there active alarms or error codes that need attention?
- Daily consumption is the trailer's measured load added up over the day ("DC power accumulation"). A day marked "SOC delta estimate" is only a rough estimate.
- Today's yield and consumption cover midnight to now on the fleet's clock: a part day. Never compare them with a full day; judge them against the local time given.
- In the daily history, "?" means that figure was not being read that day. It is unknown, not zero: do not count it as a day without sun or without load.
- A reading that is not listed is not measured on this trailer. Its absence is not a fault and needs no recommendation.

Be specific with numbers. Reference the hardware specs. Keep under 400 words.
Respond in plain text with the section headers above.`;

        const analysis = await complete({ system: systemPrompt, user: ctx.join('\n'), maxTokens: 1200 });

        res.json({
            success: true,
            site_id: siteId,
            site_name: snapshot.site_name,
            analysis,
            intelligence: intel,
            generated_at: new Date().toISOString(),
        });
    } catch (err) {
        console.error(`Analyze trailer ${siteId} error:`, err.message);
        res.status(500).json({ error: `Analysis failed: ${aiError(err)}` });
    }
});

app.post('/api/query', aiLimiter, async (req, res) => {
    if (!anthropic) {
        return res.status(501).json({ error: 'Claude API key not configured' });
    }

    const { question } = req.body;
    if (!question || typeof question !== 'string' || question.trim().length === 0) {
        return res.status(400).json({ error: 'Question is required' });
    }

    try {
        const parsed = await askTheFleet(question);

        res.json({
            success: true,
            question,
            answer: parsed.answer,
            note: parsed.note,
            sql: parsed.sql,
            data: parsed.data,
        });
    } catch (err) {
        console.error('Query error:', err.message);
        res.status(500).json({ error: `Query failed: ${aiError(err)}` });
    }
});

// ============================================================
// Semantic Search Endpoint
// ============================================================
// ---------- Ask the fleet: conversations ----------
// Each person's questions are kept as conversations, so a follow-up can lean on what was
// asked before and an old answer can be found again. Staff only; each person sees their own.
const MAX_QUESTION = 2000;
const shown = (m) => ({ id: m.id, role: m.role, content: m.content, note: m.note || null, sql: m.sql || null, data: m.data || null, created_at: Number(m.created_at) });

app.get('/api/ask/conversations', async (req, res) => {
    try {
        res.json({ ai: !!anthropic, conversations: await listAskConversations(req.user.id) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/ask/conversations/:id', async (req, res) => {
    try {
        const conversation = await getAskConversation(parseInt(req.params.id), req.user.id);
        if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
        res.json({ conversation, messages: (await getAskMessages(conversation.id)).map(shown) });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

// Ask: a new conversation (POST /api/ask/conversations) or the next question in one
async function askInConversation(req, res) {
    if (!anthropic) return res.status(501).json({ error: 'The AI assistant is not configured on this server.' });
    const question = String(req.body?.question ?? '').trim().slice(0, MAX_QUESTION);
    if (!question) return res.status(400).json({ error: 'Ask a question first' });
    try {
        let conversation = null, earlier = [];
        if (req.params.id) {
            conversation = await getAskConversation(parseInt(req.params.id), req.user.id);
            if (!conversation) return res.status(404).json({ error: 'Conversation not found' });
            earlier = await getAskMessages(conversation.id);
        }
        const parsed = await askTheFleet(question, historyForModel(earlier));
        // Saved only once there is an answer, so a failed question can simply be asked again
        if (!conversation) conversation = await createAskConversation(req.user.id, titleFor(question));
        const added = await addAskExchange(conversation.id, { question, answer: parsed.answer, sql: parsed.sql, data: parsed.data, note: parsed.note });
        res.json({ conversation: { ...conversation, updated_at: added[1].created_at }, messages: added.map(shown) });
    } catch (err) {
        console.error('Ask error:', err.message);
        res.status(500).json({ error: aiError(err) });
    }
}
app.post('/api/ask/conversations', aiLimiter, askInConversation);
app.post('/api/ask/conversations/:id/messages', aiLimiter, askInConversation);

app.delete('/api/ask/conversations/:id', async (req, res) => {
    try {
        const gone = await deleteAskConversation(parseInt(req.params.id), req.user.id);
        if (!gone) return res.status(404).json({ error: 'Conversation not found' });
        res.json({ success: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/search/semantic', async (req, res) => {
    if (!isEmbeddingsConfigured()) {
        return res.status(501).json({ error: 'Voyage API key not configured' });
    }

    if (!dbAvailable || !pgvectorAvailable) {
        return res.status(503).json({ error: 'Semantic search not available (pgvector required)' });
    }

    const { query, contentTypes, limit } = req.body;

    if (!query || typeof query !== 'string' || query.trim().length === 0) {
        return res.status(400).json({ error: 'Query is required' });
    }

    try {
        // Generate embedding for the search query
        const queryEmbedding = await generateQueryEmbedding(query);

        // Perform vector similarity search
        const results = await semanticSearch(
            queryEmbedding,
            contentTypes || null,
            limit || 20
        );

        // Use Claude to synthesize results into a natural answer
        let answer = '';
        if (anthropic && results.length > 0) {
            try {
                const resultsContext = results.slice(0, 10).map((r, i) =>
                    `${i + 1}. [${r.content_type}] ${r.content_text} (similarity: ${(r.similarity * 100).toFixed(1)}%)`
                ).join('\n');

                answer = await complete({
                    system: 'You are a fleet data assistant. Provide clear answers about trailer fleet data based on semantic search results.',
                    user: `User query: "${query}"\n\nMost relevant fleet data:\n${resultsContext}\n\nProvide a clear, concise answer based on these search results. Use bullet points if listing items. Keep it under 150 words.`,
                    maxTokens: 800,
                });
            } catch (claudeErr) {
                console.error('Claude synthesis failed:', claudeErr.message);
                // Fall back to raw results
                answer = `Found ${results.length} relevant results for "${query}".`;
            }
        } else {
            answer = results.length > 0
                ? `Found ${results.length} relevant results for "${query}".`
                : `No results found for "${query}".`;
        }

        res.json({
            success: true,
            query,
            answer,
            results: results.map(r => ({
                type: r.content_type,
                id: r.content_id,
                text: r.content_text,
                similarity: r.similarity,
                metadata: r.metadata,
            })),
            count: results.length,
        });
    } catch (err) {
        console.error('Semantic search error:', err.message);
        res.status(500).json({ error: `Search failed: ${err.message}` });
    }
});

// Get embedding stats
app.get('/api/embeddings/stats', async (req, res) => {
    try {
        if (!dbAvailable || !pgvectorAvailable) {
            return res.json({ success: true, stats: [] });
        }
        const stats = await getEmbeddingStats();
        res.json({ success: true, stats });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Generate embeddings for all current data
app.post('/api/embeddings/generate', requireRole('admin'), async (req, res) => {
    if (!isEmbeddingsConfigured()) {
        return res.status(501).json({ error: 'Voyage API key not configured' });
    }

    if (!dbAvailable || !pgvectorAvailable) {
        return res.status(503).json({ error: 'Semantic search not available (pgvector required)' });
    }

    try {
        const data = await getAllContentForEmbedding();
        let siteCount = 0;
        let deviceCount = 0;

        // Embed sites
        if (data.sites.length > 0) {
            const siteEmbeddings = await embedSiteSnapshots(data.sites);
            for (const emb of siteEmbeddings) {
                await upsertEmbedding(emb.contentType, emb.contentId, emb.contentText, emb.embedding, emb.metadata);
            }
            siteCount = data.sites.length;
        }

        // Embed devices
        if (data.devices.length > 0) {
            const deviceEmbeddings = await embedPepwaveDevices(data.devices);
            for (const emb of deviceEmbeddings) {
                await upsertEmbedding(emb.contentType, emb.contentId, emb.contentText, emb.embedding, emb.metadata);
            }
            deviceCount = data.devices.length;
        }

        // Embed current alerts
        const alerts = computeAlerts();
        if (alerts.length > 0) {
            const alertEmbeddings = await embedAlerts(alerts);
            for (const emb of alertEmbeddings) {
                await upsertEmbedding(emb.contentType, emb.contentId, emb.contentText, emb.embedding, emb.metadata);
            }
        }

        // Embed maintenance logs
        let maintenanceCount = 0;
        if (data.maintenance && data.maintenance.length > 0) {
            const maintEmbeddings = await embedMaintenanceLogs(data.maintenance);
            for (const emb of maintEmbeddings) {
                await upsertEmbedding(emb.contentType, emb.contentId, emb.contentText, emb.embedding, emb.metadata);
            }
            maintenanceCount = data.maintenance.length;
        }

        // Embed job sites
        let jobSiteCount = 0;
        if (data.jobSites && data.jobSites.length > 0) {
            const jsEmbeddings = await embedJobSites(data.jobSites);
            for (const emb of jsEmbeddings) {
                await upsertEmbedding(emb.contentType, emb.contentId, emb.contentText, emb.embedding, emb.metadata);
            }
            jobSiteCount = data.jobSites.length;
        }

        res.json({
            success: true,
            sites_embedded: siteCount,
            devices_embedded: deviceCount,
            alerts_embedded: alerts.length,
            maintenance_embedded: maintenanceCount,
            job_sites_embedded: jobSiteCount,
        });
    } catch (err) {
        console.error('Embedding generation error:', err.message);
        res.status(500).json({ error: `Failed to generate embeddings: ${err.message}` });
    }
});

}
