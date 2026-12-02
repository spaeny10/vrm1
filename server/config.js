// ============================================================
// Central configuration: environment variables and constants.
// dotenv is imported here (idempotently) so config is safe to
// import from any module regardless of load order.
// ============================================================
import 'dotenv/config';
import Anthropic from '@anthropic-ai/sdk';

export const PORT = process.env.PORT || 3001;
export const VRM_TOKEN = process.env.VRM_API_TOKEN;
export const VRM_USER_ID = process.env.VRM_USER_ID;
// API bases are overridable so a local simulator can stand in (scripts/demo)
export const VRM_BASE = process.env.VRM_API_BASE || 'https://vrmapi.victronenergy.com/v2';

// InControl2 credentials
export const IC2_CLIENT_ID = process.env.IC2_CLIENT_ID;
export const IC2_CLIENT_SECRET = process.env.IC2_CLIENT_SECRET;
export const IC2_BASE = process.env.IC2_API_BASE || 'https://api.ic.peplink.com';
export const IC2_ORG_ID = 'VdYVxn';
export const IC2_GROUP_ID = 1;

// Claude API for natural language queries
export const anthropic = process.env.ANTHROPIC_API_KEY
    ? new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY })
    : null;

// The model the assistant workflows write with (triage notes, reply drafts, reports)
export const AI_MODEL = process.env.AI_MODEL || 'claude-opus-5-5';
// The model behind Ask the fleet, the trailer page's AI analysis and search answers: quick
// questions a person is waiting on. Models are retired over time; set this to move without a deploy.
export const AI_QUERY_MODEL = process.env.AI_QUERY_MODEL || 'claude-sonnet-5-5';

// Odoo (customers, subscriptions, fleet status, help desk). OMNI reads it and
// never writes to it. With no URL or key the integration is off entirely.
export const ODOO_URL = process.env.ODOO_URL || '';
export const ODOO_API_KEY = process.env.ODOO_API_KEY || '';
export const ODOO_DB = process.env.ODOO_DB || '';
export const ODOO_ENABLED = !!(ODOO_URL && ODOO_API_KEY);
export const ODOO_SYNC_MINUTES = Math.max(5, parseInt(process.env.ODOO_SYNC_MINUTES) || 30);
// Which Odoo records are BIGView's: the trailer model and the rental product
export const ODOO_TRAILER_MODEL = process.env.ODOO_TRAILER_MODEL || 'BV1305';
export const ODOO_RENTAL_PRODUCT = process.env.ODOO_RENTAL_PRODUCT || 'BV+ TR1305 Rental';
// Help desk: open tickets in these Odoo teams are brought into OMNI's help desk
export const ODOO_HELPDESK_TEAMS = (process.env.ODOO_HELPDESK_TEAMS ?? '14,25').split(',').map(s => parseInt(s)).filter(Number.isInteger);
export const ODOO_IMPORT_TICKETS = process.env.ODOO_IMPORT_TICKETS !== 'false' && ODOO_HELPDESK_TEAMS.length > 0;
// Messages from these email domains are ours; anyone else writing on a ticket is a customer
export const ODOO_STAFF_DOMAINS = (process.env.ODOO_STAFF_DOMAINS || 'bigview.ai,jetstreamsys.com').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// Help desk: open a request automatically when a trailer in service goes offline.
// It must have been quiet for MIN minutes (so a blip is ignored) and for no more than MAX
// days (a trailer that was already offline long before is left for a person).
export const AUTO_OFFLINE_REQUESTS = process.env.AUTO_OFFLINE_REQUESTS !== 'false';
export const AUTO_OFFLINE_MIN_MINUTES = Math.max(5, parseInt(process.env.AUTO_OFFLINE_MIN_MINUTES) || 30);
export const AUTO_OFFLINE_MAX_DAYS = Math.max(1, parseInt(process.env.AUTO_OFFLINE_MAX_DAYS) || 7);

// JWT Authentication
if (process.env.NODE_ENV === 'production' && !process.env.JWT_SECRET) {
    console.error('FATAL: JWT_SECRET environment variable is required in production');
    process.exit(1);
}
export const JWT_SECRET = process.env.JWT_SECRET || 'vrm-fleet-dev-secret-change-in-production';
export const JWT_EXPIRES_IN = '24h';
export const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
export const ALLOWED_GOOGLE_DOMAIN = 'jetstreamsys.com';

export const allowedOrigins = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(',').map(o => o.trim())
    : ['http://localhost:5173', 'http://localhost:3000'];

// Cache TTLs / staleness thresholds
export const SITES_CACHE_TTL = 5 * 60 * 1000;
export const WEATHER_CACHE_TTL = 60 * 60 * 1000; // 1 hour
// Outside air temperature (°C) at or below which a site counts as freezing.
// Lithium batteries must not be charged below freezing.
export const FREEZE_THRESHOLD_C = Number.isFinite(parseFloat(process.env.FREEZE_THRESHOLD_C))
    ? parseFloat(process.env.FREEZE_THRESHOLD_C) : 0;
export const VRM_STALE_MS = 30 * 60 * 1000;
// The timezone every daily figure runs on: midnight to midnight where the fleet is (lib/days.js)
export const FLEET_TIMEZONE = (() => {
    const tz = process.env.FLEET_TIMEZONE || 'America/Chicago';
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return tz; } catch { return 'America/Chicago'; }
})();
// A Cerbo that has been silent this long while its router is online is a
// fault to fix ("attention"); under it, the trailer is only on "watch".
export const CERBO_SILENT_ATTENTION_MS = 2 * 60 * 60 * 1000;
// A long energy-deficit streak is only urgent once the battery is actually
// being drawn down. At or above this level it is a trend to watch.
export const DEFICIT_URGENT_BELOW_SOC = 80;

// ============================================================
// Trailer Hardware Specifications
// ============================================================
export const TRAILER_SPECS = {
    solar: { panels: 3, panel_watts: 435, total_watts: 1305, system_efficiency: 0.70 },
    battery: {
        chemistry: 'LiFePO4', count: 2, config: 'parallel', ah_per_battery: 230, voltage: 25.6, total_ah: 460, total_wh: 11776, min_soc_threshold: 20, usable_wh: 9421,
        // The newer build, Trailer 5011 on: two 314 Ah packs (8.038 kWh each). Their BMS reports about 630 Ah.
        newer: { from_unit: 5011, chemistry: 'LiFePO4', count: 2, config: 'parallel', ah_per_battery: 314, voltage: 25.6, total_ah: 628, total_wh: 16077, min_soc_threshold: 20, usable_wh: 12862 },
    },
};

// Which build a trailer is, as read from what its Cerbo reports (services/battery.js): that decides before
// the unit number does, so a trailer built with the newer parts is right whatever it is numbered.
const seenBuild = new Map();
const buildKey = (unitName) => String(unitName ?? '').trim().toLowerCase();
export function noteBatteryBuild(unitName, build) {
    if (buildKey(unitName) && (build === 'new' || build === 'standard')) seenBuild.set(buildKey(unitName), build);
}

// The battery bank a trailer carries: by what its Cerbo reports, else by its number ("Trailer 5016" -> the newer build)
export function batteryFor(unitName) {
    const seen = seenBuild.get(buildKey(unitName));
    if (seen) return seen === 'new' ? TRAILER_SPECS.battery.newer : TRAILER_SPECS.battery;
    const numbers = String(unitName ?? '').match(/\d+/g);
    const n = numbers ? Number(numbers[numbers.length - 1]) : NaN;
    const newer = TRAILER_SPECS.battery.newer;
    return n >= newer.from_unit ? newer : TRAILER_SPECS.battery;
}
// The same, in a sentence, for the assistant
export const BATTERY_NOTE = `${TRAILER_SPECS.battery.count}x ${TRAILER_SPECS.battery.ah_per_battery}Ah ${TRAILER_SPECS.battery.voltage}V LiFePO4 batteries (${(TRAILER_SPECS.battery.total_wh / 1000).toFixed(1)} kWh); trailers numbered ${TRAILER_SPECS.battery.newer.from_unit} and above, the newest build, carry ${TRAILER_SPECS.battery.newer.count}x ${TRAILER_SPECS.battery.newer.ah_per_battery}Ah (${(TRAILER_SPECS.battery.newer.total_wh / 1000).toFixed(1)} kWh)`;

// ============================================================
// Solar Score Configuration defaults (overridable from Settings)
// ============================================================
export const SOLAR_SCORE_DEFAULTS = {
    throttle_soc_threshold: 95,    // SOC % above which throttling is detected
    throttle_floor_soc: 98,        // SOC % above which minimum score floor applies
    throttle_floor_score: 80,      // Minimum score when floor condition met
    throttle_panel_min_pct: 10,    // Panel output % threshold to confirm system health
    score_excellent: 80,           // Score threshold for "Excellent"
    score_good: 60,                // Score threshold for "Good"
    score_fair: 40,                // Score threshold for "Fair"
};
