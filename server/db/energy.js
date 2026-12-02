import { pool } from './core.js';
import { dayOf, daysAgo, dayStart, FLEET_TZ } from '../lib/days.js';
import { storedSocSql } from '../services/soc.js';

export async function upsertDailyEnergy(siteId, date, siteName, yieldWh, consumedWh, socStartOfDay = null, expectedYieldWh = null, consumptionSource = null, batterySocEod = null, mpptStateEod = null, batterySocPeak = null, reachedFloat = null) {
    if (!pool) return;
    await pool.query(
        `INSERT INTO daily_energy_summary (site_id, date, site_name, yield_wh, consumed_wh, soc_start_of_day, expected_yield_wh, consumption_source, battery_soc_eod, mppt_state_eod, updated_at, battery_soc_peak, reached_float)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
         ON CONFLICT (site_id, date) DO UPDATE SET
           site_name = COALESCE($3, daily_energy_summary.site_name),
           yield_wh = COALESCE($4, daily_energy_summary.yield_wh),
           consumed_wh = COALESCE($5, daily_energy_summary.consumed_wh),
           soc_start_of_day = COALESCE($6, daily_energy_summary.soc_start_of_day),
           expected_yield_wh = COALESCE($7, daily_energy_summary.expected_yield_wh),
           consumption_source = COALESCE($8, daily_energy_summary.consumption_source),
           battery_soc_eod = COALESCE($9, daily_energy_summary.battery_soc_eod),
           mppt_state_eod = COALESCE($10, daily_energy_summary.mppt_state_eod),
           battery_soc_peak = GREATEST($12, daily_energy_summary.battery_soc_peak),
           reached_float = COALESCE($13, false) OR COALESCE(daily_energy_summary.reached_float, false),
           updated_at = $11`,
        [siteId, date, siteName, yieldWh, consumedWh, socStartOfDay, expectedYieldWh, consumptionSource, batterySocEod, mpptStateEod, Date.now(), batterySocPeak, reachedFloat]
    );
}

// Recount each day's solar from the stored readings: the increases in each trailer's own counter,
// added up per (UTC) day. Same rule as yieldParts in services/energy.js. Only days with enough
// readings to trust are rewritten (today always is: it is still being counted). Returns the rows it changed.
// A day on which the counter never moved at all is a silent Cerbo whose last readings were still being
// stored: that says nothing about the sun, so the day keeps the figure it had (the frozen counter).
export async function recomputeDailyYield(days = 14, { capKw = 1.96, minReadings = 100, now = Date.now() } = {}) {
    if (!pool) return [];
    const firstDay = daysAgo(days, now);
    // One extra day of readings, so the first day counted has a reading before it
    const since = dayStart(firstDay) - 86400000;
    const result = await pool.query(
        `WITH s AS (
             SELECT site_id, timestamp AS ts, solar_yield_today AS yt, solar_yield_yesterday AS yy,
                    LAG(solar_yield_today) OVER w AS pyt, LAG(solar_yield_yesterday) OVER w AS pyy, LAG(timestamp) OVER w AS pts
               FROM site_snapshots
              WHERE timestamp >= $1 AND solar_yield_today IS NOT NULL
             WINDOW w AS (PARTITION BY site_id ORDER BY timestamp)
         ), c AS (
             -- when the counter last moved before this reading: it comes through in steps, hours apart
             SELECT s.*, MAX(CASE WHEN pyt IS NULL OR yt <> pyt THEN ts END)
                          OVER (PARTITION BY site_id ORDER BY ts ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS moved_at
               FROM s
         ), inc AS (
             SELECT site_id, ts, yt, COALESCE(moved_at, pts) AS moved_at,
                    $2 * LEAST(GREATEST((ts - COALESCE(moved_at, pts)) / 3600000.0, 0.1), 14) AS most,
                    (pyt IS NOT NULL AND ts - pts <= 26 * 3600000) AS usable,
                    (yt < pyt AND yy IS NOT NULL AND pyy IS NOT NULL AND yy <> pyy) AS turned,
                    (yt < pyt AND yy IS NULL AND yt < 0.5 * pyt) AS dropped,
                    pyt, yy
               FROM c
         ), parts AS (
             -- what came in since the counter last moved, on the day of the reading
             SELECT site_id, ts AS at,
                    CASE WHEN NOT usable THEN 0 WHEN yt >= pyt THEN LEAST(yt - pyt, most)
                         WHEN turned OR dropped THEN LEAST(yt, most) ELSE 0 END AS kwh
               FROM inc
             UNION ALL
             -- the rest of a finished day, on the day its counter last moved
             SELECT site_id, moved_at AS at, LEAST(GREATEST(yy - pyt, 0), most) AS kwh
               FROM inc WHERE usable AND turned AND moved_at IS NOT NULL
         ), total AS (
             SELECT site_id, (to_timestamp(at / 1000) AT TIME ZONE $6::text)::date AS date, ROUND((SUM(kwh) * 1000)::numeric, 1) AS wh
               FROM parts GROUP BY 1, 2
         ), seen AS (
             SELECT site_id, (to_timestamp(ts / 1000) AT TIME ZONE $6::text)::date AS date, COUNT(*) AS readings,
                    (MIN(yt) = MAX(yt) AND MAX(yt) > 0) AS frozen, ROUND((MAX(yt) * 1000)::numeric, 1) AS frozen_wh
               FROM inc GROUP BY 1, 2
         ), day AS (
             SELECT seen.site_id, seen.date, seen.readings,
                    CASE WHEN seen.frozen THEN seen.frozen_wh ELSE COALESCE(total.wh, 0) END AS wh
               FROM seen LEFT JOIN total ON total.site_id = seen.site_id AND total.date = seen.date
         )
         UPDATE daily_energy_summary e
            SET yield_wh = day.wh, updated_at = $5
           FROM day
          WHERE e.site_id = day.site_id AND e.date = day.date
            AND day.date >= $3::date AND (day.readings >= $4 OR day.date = (to_timestamp($5 / 1000.0) AT TIME ZONE $6::text)::date)
            AND e.yield_wh IS DISTINCT FROM day.wh
        RETURNING e.site_id, e.date, e.yield_wh`,
        [since, capKw, firstDay, minReadings, now, FLEET_TZ]
    );
    return result.rows;
}

// Recount each day's consumption from the stored readings: the trailer's load, added up over the time
// between readings (same rule as usedBetween in services/energy.js). The running total is kept in
// memory, so before this every restart began the day again from nothing. A day is rewritten when the
// readings cover at least half of it (today always is). Returns the rows it changed.
export async function recomputeDailyConsumption(days = 14, { minHours = 12, now = Date.now() } = {}) {
    if (!pool) return [];
    const firstDay = daysAgo(days, now);
    const since = dayStart(firstDay) - 3600000;
    const result = await pool.query(
        `WITH s AS (
             SELECT site_id, timestamp AS ts, GREATEST(dc_load_watts, 0) AS w,
                    LAG(GREATEST(dc_load_watts, 0)) OVER w AS pw, LAG(timestamp) OVER w AS pts
               FROM site_snapshots
              WHERE timestamp >= $1 AND dc_load_watts IS NOT NULL
             WINDOW w AS (PARTITION BY site_id ORDER BY timestamp)
         ), part AS (
             SELECT site_id, (to_timestamp(ts / 1000) AT TIME ZONE $5::text)::date AS date,
                    CASE WHEN pts IS NOT NULL AND ts - pts <= 3600000 THEN (ts - pts) / 3600000.0 ELSE 0 END AS hours,
                    (w + COALESCE(pw, w)) / 2.0 AS watts
               FROM s
         ), day AS (
             SELECT site_id, date, SUM(hours) AS hours, ROUND(SUM(watts * hours)::numeric) AS wh
               FROM part GROUP BY 1, 2
         )
         UPDATE daily_energy_summary e
            SET consumed_wh = day.wh, consumption_source = 'DC power accumulation', updated_at = $4
           FROM day
          WHERE e.site_id = day.site_id AND e.date = day.date AND day.date >= $2::date
            AND (day.hours >= $3 OR day.date = (to_timestamp($4 / 1000.0) AT TIME ZONE $5::text)::date)
            AND e.consumed_wh IS DISTINCT FROM day.wh
        RETURNING e.site_id, e.date, e.consumed_wh`,
        [since, firstDay, minHours, now, FLEET_TZ]
    );
    return result.rows;
}

// Solar figures stored between `since` and `until` were read from a charger that had stopped sending
// (VRM still lists it, ahead of the one that replaced it). They say nothing about the sun: blank them,
// so the days read as not known instead of as no solar. Returns how many readings were blanked.
export async function clearMisreadSolar(siteId, since, until = Date.now()) {
    if (!pool) return 0;
    const r = await pool.query(
        `UPDATE site_snapshots SET solar_yield_today = NULL, solar_yield_yesterday = NULL, solar_watts = NULL
          WHERE site_id = $1 AND timestamp > $2 AND timestamp < $3
            AND (solar_yield_today IS NOT NULL OR solar_yield_yesterday IS NOT NULL OR solar_watts IS NOT NULL)`,
        [siteId, since, until]
    );
    await pool.query(
        `UPDATE daily_energy_summary SET yield_wh = NULL, updated_at = $3
          WHERE site_id = $1 AND date > (to_timestamp($2 / 1000.0) AT TIME ZONE $4::text)::date AND yield_wh IS NOT NULL`,
        [siteId, since, until, FLEET_TZ]
    );
    return r.rowCount;
}

// Each day's battery figures from the stored readings: where the battery stood when the day began and
// ended, how high it got, and whether the charger reached float. Used once, when days moved from UTC
// to the fleet's own clock: a day that ends at midnight must not be compared with one that ended at 6 pm.
export async function recomputeDailyBattery(days = 14, { now = Date.now() } = {}) {
    if (!pool) return 0;
    const firstDay = daysAgo(days, now);
    const r = await pool.query(
        `WITH s AS (
             SELECT ss.site_id, (to_timestamp(ss.timestamp / 1000) AT TIME ZONE $2::text)::date AS date, ss.timestamp AS ts,
                    ${storedSocSql('ss')} AS soc, ss.charge_state
               FROM site_snapshots ss
              WHERE ss.timestamp >= $1
         ), d AS (
             SELECT site_id, date, MAX(soc) AS peak, COUNT(*) AS n, MAX(ts) AS last_ts,
                    (ARRAY_AGG(soc ORDER BY ts DESC) FILTER (WHERE soc IS NOT NULL))[1] AS eod,
                    (ARRAY_AGG(soc ORDER BY ts) FILTER (WHERE soc IS NOT NULL))[1] AS sod,
                    COALESCE(BOOL_OR(charge_state ~ '^(5|6)([.]0+)?$'), false) AS floated
               FROM s GROUP BY 1, 2
         )
         UPDATE daily_energy_summary e
            -- where the day ended is only known if there was a reading in its last two hours (today is
            -- still running). A figure left from the old cut is not comparable, so it is blanked.
            SET battery_soc_eod = CASE WHEN d.date = $4::date OR d.last_ts >= extract(epoch from ((d.date + 1)::timestamp AT TIME ZONE $2::text)) * 1000 - 7200000 THEN d.eod END,
                -- the peak and the start need enough readings to speak for the day; float seen once is float
                battery_soc_peak = CASE WHEN d.n >= 48 THEN d.peak END,
                soc_start_of_day = CASE WHEN d.n >= 48 THEN COALESCE(d.sod, e.soc_start_of_day) ELSE e.soc_start_of_day END,
                reached_float = CASE WHEN d.floated THEN true WHEN d.n >= 48 THEN false END
           FROM d
          WHERE e.site_id = d.site_id AND e.date = d.date AND d.date >= $3::date`,
        [dayStart(firstDay), FLEET_TZ, firstDay, dayOf(now)]
    );
    return r.rowCount;
}

// Rows dated after the fleet's today. While days ran on UTC, the evening's readings were filed under
// tomorrow; those part-days are dropped and the recounts file the readings under the right day.
export async function dropFutureDays(now = Date.now()) {
    if (!pool) return 0;
    const r = await pool.query(`DELETE FROM daily_energy_summary WHERE date > $1::date`, [dayOf(now)]);
    return r.rowCount;
}

export async function getDailyEnergy(siteId, days = 14) {
    if (!pool) return [];
    const cutoff = daysAgo(days);
    const result = await pool.query(
        `SELECT site_id, date, site_name, yield_wh, consumed_wh, soc_start_of_day, expected_yield_wh
         FROM daily_energy_summary
         WHERE site_id = $1 AND date >= $2::date
         ORDER BY date ASC`,
        [siteId, cutoff]
    );
    return result.rows;
}

export async function getAllDailyEnergy(days = 14) {
    if (!pool) return [];
    const cutoff = daysAgo(days);
    const result = await pool.query(
        `SELECT site_id, date, site_name, yield_wh, consumed_wh, soc_start_of_day, expected_yield_wh,
                battery_soc_eod, mppt_state_eod, consumption_source, battery_soc_peak, reached_float
         FROM daily_energy_summary
         WHERE date >= $1::date
         ORDER BY site_id, date ASC`,
        [cutoff]
    );
    return result.rows;
}

// ============================================================
// Alert History (persistent)
// ============================================================


// Stored readings of one trailer put on the measured battery percentage (the newer build, once: see
// services/socBackfill.js). hours: [[hour number (ms / 3600000), percent]]. Returns how many rows changed.
export async function setMeasuredSoc(siteId, hours, since) {
    if (!pool || !hours.length) return 0;
    const r = await pool.query(
        `WITH h AS (SELECT * FROM unnest($2::bigint[], $3::real[]) AS t(hr, soc))
         UPDATE site_snapshots s
            SET battery_soc = h.soc,
                raw_battery = jsonb_set(COALESCE(s.raw_battery, '{}'::jsonb), '{soc_from}', '"measured"')
           FROM h
          WHERE s.site_id = $1 AND s.timestamp >= $4 AND floor(s.timestamp / 3600000.0)::bigint = h.hr
            AND COALESCE(s.raw_battery->>'soc_from', '') <> 'measured'`,
        [siteId, hours.map(h => h[0]), hours.map(h => h[1]), since]
    );
    return r.rowCount;
}
