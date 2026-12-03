// ============================================================
// Shared in-memory state. Live reads come from these Maps and
// scalars; PostgreSQL is the persistence/history layer.
//
// Maps are `export const` and mutated in place — importers share
// the same reference. Scalars use ESM live bindings: importers
// always read the current value; mutation happens only through
// the setters below.
// ============================================================
import { SOLAR_SCORE_DEFAULTS } from './config.js';

// In-memory snapshot cache: siteId -> latest snapshot data
export const snapshotCache = new Map();

// Pepwave device cache: deviceName -> device data
export const pepwaveCache = new Map();
export const ic2DeviceIdToSiteId = new Map();  // ic2DeviceId -> siteId (persistent linkage)
export const ic2DeviceIdToName = new Map();    // ic2DeviceId -> deviceName (for pepwave lookups)

// GPS cache: siteId -> { latitude, longitude, updatedAt }
export const gpsCache = new Map();
// How far InControl's clock is from UTC, in ms (it stamps times in its own zone, without saying which):
// read off the online routers each poll (services/place.js). null until the first poll.
// tz: the group's timezone as InControl names it ("America/Chicago"), once a router has said
export const ic2Clock = { offsetMs: null, tz: null };

// Trailer to job site mapping: siteId -> job_site_name
export const trailerJobSiteMap = new Map();

// SOC-at-start-of-day cache: siteId -> { date, soc }
// Used to estimate daily consumption when CE diagnostic is unavailable
export const socStartOfDay = new Map();

// Consumption accumulator: siteId -> { date, wh, lastTimestamp }
// Integrates DC load power over time when CE diagnostic unavailable
export const consumptionAccumulator = new Map();

// Solar counted so far today: siteId -> { date, wh, yt, yy, at }. yt / yy are the trailer's own
// "yield today" / "yield yesterday" counters as last read; wh is what was harvested this (UTC) day.
export const yieldTracker = new Map();

// Daily energy per site: siteId -> Map(date -> { yield_wh, consumed_wh, ... })
export const dailyEnergy = new Map();

// Weather / Solar Irradiance cache. Key: "lat,lon" (rounded to 0.1°)
export const weatherCache = new Map();

// deviceName -> firstOfflineTime
export const offlineTimestamps = new Map();

// siteId -> { breached, distance_m, lastAlertedAt, site_name, job_site_name }
export const geofenceAlerts = new Map();

// siteId -> { open_count, overdue_count, emergency_30d } — refreshed after
// each VRM poll; feeds the Health Grade maintenance component
export const maintStatsCache = new Map();

// What VRM's installation list says about each Cerbo: siteId -> { last_data_at, timezone, utc_offset_hours,
// firmware, alarms }. Refilled from the list at each poll (services/vrmMeta.js).
export const vrmMeta = new Map();

// What is plugged into each router, as InControl lists it: routerId -> { name, at, clients: Map(mac -> ...),
// peak: { day: most cameras at once }, short_since, listed }. Kept by services/routerClients.js.
export const routerClients = new Map();

// Fleet rules a person can change in Settings, overwritten in place from settings at startup.
//   cerbo_silent: what a trailer is when its Cerbo has stopped reporting but its router is online.
//     'ignore'  a known nuisance (the Cerbo's Wi-Fi link), not a fault: the trailer is not flagged
//     'flag'    needs attention, as any other fault
//   camera_missing: what a trailer is when fewer cameras are connected to its router than it should have.
//     'flag'    needs attention          'ignore'  shown on the trailer, not flagged
export const fleetRules = { cerbo_silent: 'ignore', camera_missing: 'flag' };
export const FLEET_RULE_CHOICES = { cerbo_silent: ['ignore', 'flag'], camera_missing: ['flag', 'ignore'] };

// Solar score config: defaults, overwritten in place from settings at startup
export const solarScoreConfig = { ...SOLAR_SCORE_DEFAULTS };

// --- Mutable scalars (read via live bindings, written via setters) ---

export let dbAvailable = false;
export function setDbAvailable(v) { dbAvailable = v; }

export let pgvectorAvailable = false;
export function setPgvectorAvailable(v) { pgvectorAvailable = v; }

export let dbPool = null;
export function setDbPool(v) { dbPool = v; }

export let sitesCache = null;
export let sitesCacheTime = 0;
export function setSitesCache(data) { sitesCache = data; sitesCacheTime = Date.now(); }

// Completed VRM polls since startup (0 = the caches are still filling)
export let vrmPollCount = 0;
export function markVrmPollComplete() { vrmPollCount++; }

export let lastIc2Poll = 0;
export function setLastIc2Poll(v) { lastIc2Poll = v; }

export let bandwidthLoggedOnce = false;
export function setBandwidthLoggedOnce(v) { bandwidthLoggedOnce = v; }
