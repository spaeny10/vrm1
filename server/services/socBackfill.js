// ============================================================
// The newer build's history, put on the measured percentage.
//
// Until a trailer was recognised as the newer build, OMNI stored a
// percentage worked out from voltage for it (12 to 22 points high on
// Trailer 5016). From then on it stores the measured one. Left alone,
// the charts and the drain trend would show a drop on the day of the
// change that never happened. VRM kept the BMS figure hour by hour, so
// the last thirty days of stored readings take that instead: once per
// trailer, in the background, and the daily figures are then counted
// again from them.
// ============================================================
import { vrmFetch } from './vrmClient.js';
import { dbAvailable } from '../state.js';
import { getSetting, setSetting, setMeasuredSoc, recomputeDailyBattery, computeDailyMetrics } from '../db.js';
import { seedDailyEnergyFromDb } from './energy.js';
import { daysAgo } from '../lib/days.js';
import { hourlySoc } from './battery.js';

const SETTING = 'measured_soc_backfilled_v2';
const RECOUNTED = 'measured_soc_recounted';
const DAYS = 30;
const CHUNK_DAYS = 6;                // VRM answers hour by hour for a window this size
let done = null;                    // Set of site ids already dealt with
const inflight = new Set();
const tries = new Map();
let recount = null;
let checkedRecount = false;
let queue = Promise.resolve();      // one trailer at a time, so VRM is not asked for ten histories at once

// Count the daily figures again once, a minute after the last trailer has been corrected
function scheduleRecount() {
    clearTimeout(recount);
    recount = setTimeout(async () => {
        try {
            await recomputeDailyBattery(14);
            for (let i = 1; i <= DAYS; i++) await computeDailyMetrics(daysAgo(i));
            await seedDailyEnergyFromDb();
            await setSetting(RECOUNTED, JSON.stringify([...(done || [])].sort((a, b) => a - b)));
            console.log('  Measured percentage: daily battery figures counted again');
        } catch (err) { console.error('  Measured percentage: daily recount failed:', err.message); }
    }, 60 * 1000);
    recount.unref?.();
}

export async function backfillMeasuredSoc(siteId, siteName, now = Date.now()) {
    if (!dbAvailable || !(siteId > 0)) return false;
    if (!done) {
        try { done = new Set(JSON.parse(await getSetting(SETTING, '[]')).map(Number)); } catch { done = new Set(); }
    }
    // A restart between correcting the readings and counting the days again must not leave the days uncounted
    if (!checkedRecount) {
        checkedRecount = true;
        const counted = await getSetting(RECOUNTED, '[]');
        if (done.size && counted !== JSON.stringify([...done].sort((a, b) => a - b))) scheduleRecount();
    }
    if (done.has(siteId) || inflight.has(siteId) || (tries.get(siteId) || 0) >= 3) return false;
    inflight.add(siteId);
    tries.set(siteId, (tries.get(siteId) || 0) + 1);
    const run = queue.then(() => correct(siteId, siteName, now));
    queue = run.catch(() => { });
    return run;
}

async function correct(siteId, siteName, now) {
    try {
        const points = [];
        for (let d = DAYS; d > 0; d -= CHUNK_DAYS) {
            const start = Math.floor(now / 1000) - d * 86400, end = start + Math.min(CHUNK_DAYS, d) * 86400;
            const res = await vrmFetch(`/installations/${siteId}/stats?start=${start}&end=${end}&type=live_feed&attributeCodes[]=bs`);
            points.push(...(Array.isArray(res?.records?.bs) ? res.records.bs : []));
        }
        const hours = hourlySoc(points);
        // VRM has no figure yet for the hour or two just gone: readings stored in them keep the last one
        if (hours.length) {
            const [lastHour, lastSoc] = hours[hours.length - 1];
            for (let h = lastHour + 1; h <= Math.floor(now / 3600000) && h <= lastHour + 3; h++) hours.push([h, lastSoc]);
        }
        const changed = hours.length ? await setMeasuredSoc(siteId, hours, now - DAYS * 86400 * 1000) : 0;
        done.add(siteId);
        await setSetting(SETTING, JSON.stringify([...done]));
        console.log(`  ${siteName}: ${changed} stored readings put on the measured percentage (${hours.length} hours from VRM)`);
        if (changed) scheduleRecount();
        return changed > 0;
    } finally {
        inflight.delete(siteId);
    }
}
