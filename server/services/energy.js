import { TRAILER_SPECS, batteryFor } from '../config.js';
import { dailyEnergy, socStartOfDay, consumptionAccumulator, dbAvailable, snapshotCache, yieldTracker } from '../state.js';
import { todayStr, extractMpptState } from '../lib/util.js';
import { dayOf, daysAgo } from '../lib/days.js';
import { upsertDailyEnergy, getAllDailyEnergy } from '../db.js';

// How much solar came in between two readings of a trailer's "yield today" counter, in kWh.
//
// The counter belongs to the trailer, and it resets when the trailer's own day turns over, which
// is whenever its clock says midnight. A Cerbo left on the wrong timezone resets in the middle of
// the local day, so "the last reading of the day" can be the afternoon alone. Adding up the
// increases is right whenever the reset happens.
//   prev / now: { yt: yield today (kWh), yy: yield yesterday (kWh) }
//   sinceChange:  hours since the counter last moved. It does not tick with every reading: VRM passes
//                 it on in steps that can be hours apart, so a jump has to be judged against that time.
//   sinceReading: hours since the previous reading (a long silence, and nothing can be said)
// Returns { now, earlier }: what came in since the counter last moved, and, when the trailer's day has
// turned over, what the finished day turned out to hold beyond the last figure seen. That part was
// made before the reset, so it belongs to the day the counter last moved on.
export function yieldParts(prev, now, sinceChange = 0.1, sinceReading = sinceChange) {
    const none = { now: 0, earlier: 0 };
    if (!prev || prev.yt == null || now?.yt == null) return none;
    if (!(sinceReading > 0) || sinceReading > 26) return none;   // too long a gap to say anything
    // More than the panels could make in that time is a bad reading, not sunshine
    const most = (TRAILER_SPECS.solar.total_watts / 1000) * 1.5 * Math.min(Math.max(sinceChange, 0.1), 14);
    const cut = (v) => Math.min(Math.max(v, 0), most);
    if (now.yt >= prev.yt) return { now: cut(now.yt - prev.yt), earlier: 0 };
    // The counter went down and "yesterday" changed: the trailer's day turned over
    if (now.yy != null && prev.yy != null && now.yy !== prev.yy) return { now: cut(now.yt), earlier: cut(now.yy - prev.yt) };
    if (now.yy == null && now.yt < 0.5 * prev.yt) return { now: cut(now.yt), earlier: 0 };
    return none;                                                 // a reading that dipped without the day turning over
}
export const yieldIncrement = (...args) => { const p = yieldParts(...args); return p.now + p.earlier; };

// Energy used between two readings of a trailer's load, in Wh: the average of the two, over the time
// between them. Readings come minutes apart (a Cerbo may upload only every fifteen); past an hour
// there is no saying what happened in between, so nothing is added.
export function usedBetween(prevW, nowW, hours) {
    if (nowW == null || !(hours > 0) || hours > 1) return 0;
    const a = Math.max(0, Number(nowW));
    const b = prevW == null ? a : Math.max(0, Number(prevW));
    return ((a + b) / 2) * hours;
}

export function updateDailyEnergy(siteId, siteName, yieldToday, consumedAh, voltage, batterySoc, dcLoadW = null, loadCurrent = null, expectedYieldWh = null, yieldYesterday = null) {
    const date = todayStr();
    const now = Date.now();
    if (!dailyEnergy.has(siteId)) {
        dailyEnergy.set(siteId, {});
    }
    const siteData = dailyEnergy.get(siteId);

    // Solar harvested during this (UTC) day: the increases in the trailer's counter, added up
    let yieldWh = siteData[date]?.yield_wh ?? null;
    if (yieldToday !== null) {
        const tr = yieldTracker.get(siteId);
        // After a restart there is no earlier reading: carry on from what is recorded for today
        const soFar = !tr ? (siteData[date]?.yield_wh ?? 0) : tr.date === date ? tr.wh : 0;
        const movedAt = tr ? (tr.changedAt ?? tr.at) : now;
        const parts = tr ? yieldParts({ yt: tr.yt, yy: tr.yy }, { yt: yieldToday, yy: yieldYesterday }, (now - movedAt) / 3600000, (now - tr.at) / 3600000) : { now: 0, earlier: 0 };
        let added = parts.now;
        if (parts.earlier > 0) {
            // The rest of the trailer's finished day: made before its counter stopped moving
            const madeOn = dayOf(movedAt);
            if (madeOn === date) added += parts.earlier;
            else if (siteData[madeOn]) {
                siteData[madeOn].yield_wh = Math.round(((siteData[madeOn].yield_wh || 0) + parts.earlier * 1000) * 10) / 10;
                if (dbAvailable) upsertDailyEnergy(siteId, madeOn, siteName, siteData[madeOn].yield_wh, null).catch(() => { });
            }
        }
        yieldWh = Math.round((soFar + added * 1000) * 10) / 10;
        const moved = !tr || tr.yt !== yieldToday;
        yieldTracker.set(siteId, { date, wh: yieldWh, yt: yieldToday, yy: yieldYesterday, at: now, changedAt: moved ? now : (tr.changedAt ?? tr.at) });
    }
    // What the trailer used today: its load in watts, added up over the time between readings.
    // (The BMS's "consumed Ah" is how far the battery stands below full, not a day's use: it is not used.)
    let consumedWh = siteData[date]?.consumed_wh ?? null;
    let consumptionSource = siteData[date]?.consumption_source ?? null;

    let consumptionW = dcLoadW;
    if (consumptionW === null && loadCurrent !== null && voltage !== null) {
        consumptionW = Math.abs(loadCurrent) * voltage;
    }
    if (consumptionW !== null) {
        const acc = consumptionAccumulator.get(siteId);
        // After a restart there is no running total in memory: carry on from what is recorded for today
        const soFar = !acc ? (siteData[date]?.consumed_wh ?? 0) : acc.date === date ? acc.wh : 0;
        const wh = soFar + (acc ? usedBetween(acc.lastW, consumptionW, (now - acc.lastTimestamp) / 3600000) : 0);
        consumptionAccumulator.set(siteId, { date, wh, lastTimestamp: now, lastW: consumptionW });
        consumedWh = Math.round(wh);
        consumptionSource = 'DC power accumulation';
    }

    // With no load reading at all: an estimate from what the battery gained or lost
    // Energy balance: yield = battery_charge_change + consumption
    // So: consumption = yield - battery_charge_change
    // battery_charge_change = (currentSOC - startSOC) * battery_capacity / 100
    // Positive change = battery gained energy, negative = battery lost energy
    if (consumedWh === null && yieldWh !== null && batterySoc !== null) {
        const socEntry = socStartOfDay.get(siteId);
        if (socEntry && socEntry.date === date && socEntry.soc !== null) {
            const batteryChargeChangeWh = (batterySoc - socEntry.soc) * batteryFor(siteName).total_wh / 100;
            const estimated = yieldWh - batteryChargeChangeWh;
            if (estimated >= 0) {
                consumedWh = Math.round(estimated);
                consumptionSource = 'SOC delta estimate';
            }
        }
    }

    // Track start-of-day SOC (first reading each day)
    const socEntry = socStartOfDay.get(siteId);
    if (!socEntry || socEntry.date !== date) {
        if (batterySoc !== null) {
            socStartOfDay.set(siteId, { date, soc: batterySoc });
        }
    }

    // Get snapshot to extract end-of-day MPPT state
    const snapshot = snapshotCache.get(siteId);
    const mpptStateEod = extractMpptState(snapshot);

    // Over the whole day: how high the battery got, and whether the charger reached float (battery full,
    // charger holding back). The reading at midnight says neither.
    const before = siteData[date];
    const socPeak = batterySoc != null ? Math.max(batterySoc, before?.battery_soc_peak ?? batterySoc) : (before?.battery_soc_peak ?? null);
    const reachedFloat = !!before?.reached_float || mpptStateEod === 5 || mpptStateEod === 6;

    siteData[date] = {
        site_name: siteName,
        yield_wh: yieldWh,
        consumed_wh: consumedWh,
        consumption_source: consumptionSource,
        expected_yield_wh: expectedYieldWh ?? siteData[date]?.expected_yield_wh ?? null,
        battery_soc_eod: batterySoc,         // NEW: End-of-day SOC
        mppt_state_eod: mpptStateEod,        // NEW: End-of-day MPPT state
        battery_soc_peak: socPeak,
        reached_float: reachedFloat,
        updated: now,
    };

    // Persist to DB with SOC start-of-day + end-of-day state (async, don't block)
    if (dbAvailable) {
        const socVal = socStartOfDay.get(siteId);
        const socForDb = (socVal && socVal.date === date) ? socVal.soc : null;
        upsertDailyEnergy(siteId, date, siteName, yieldWh, consumedWh, socForDb, siteData[date].expected_yield_wh, consumptionSource, batterySoc, mpptStateEod, socPeak, reachedFloat).catch(() => { });
    }

    // Prune entries older than 14 days
    const cutoffStr = daysAgo(14);
    for (const d of Object.keys(siteData)) {
        if (d < cutoffStr) delete siteData[d];
    }
}

// Seed dailyEnergy and socStartOfDay from DB on startup so data survives restarts
export async function seedDailyEnergyFromDb() {
    try {
        const rows = await getAllDailyEnergy(14);
        let socSeeded = 0;
        for (const row of rows) {
            const siteId = row.site_id;
            const dateStr = new Date(row.date).toISOString().slice(0, 10);
            if (!dailyEnergy.has(siteId)) {
                dailyEnergy.set(siteId, {});
            }
            const siteData = dailyEnergy.get(siteId);
            // Only fill if not already populated by live polling
            if (!siteData[dateStr]) {
                siteData[dateStr] = {
                    site_name: row.site_name || `Site ${siteId}`,
                    yield_wh: row.yield_wh != null ? Number(row.yield_wh) : null,
                    consumed_wh: row.consumed_wh != null ? Number(row.consumed_wh) : null,
                    consumption_source: row.consumption_source || null,
                    expected_yield_wh: row.expected_yield_wh != null ? Number(row.expected_yield_wh) : null,
                    // End-of-day state drives throttle detection in isRealDeficit —
                    // without it every reloaded day reads as a real deficit
                    battery_soc_eod: row.battery_soc_eod != null ? Number(row.battery_soc_eod) : null,
                    mppt_state_eod: row.mppt_state_eod != null ? Number(row.mppt_state_eod) : null,
                    battery_soc_peak: row.battery_soc_peak != null ? Number(row.battery_soc_peak) : null,
                    reached_float: row.reached_float ?? null,
                    updated: Date.now(),
                };
            }

            // Seed socStartOfDay with the most recent day's SOC for each site
            if (row.soc_start_of_day != null) {
                const existing = socStartOfDay.get(siteId);
                if (!existing || existing.date <= dateStr) {
                    socStartOfDay.set(siteId, { date: dateStr, soc: Number(row.soc_start_of_day) });
                    socSeeded++;
                }
            }
        }
        console.log(`  ✓ Seeded dailyEnergy from DB: ${rows.length} records for ${dailyEnergy.size} sites`);
        console.log(`  ✓ Seeded SOC start-of-day from DB: ${socSeeded} sites`);
    } catch (err) {
        console.warn('  ⚠ Failed to seed dailyEnergy from DB:', err.message);
    }
}
