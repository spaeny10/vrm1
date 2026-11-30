import { pool } from './core.js';

export async function upsertDailyEnergy(siteId, date, siteName, yieldWh, consumedWh, socStartOfDay = null, expectedYieldWh = null, consumptionSource = null, batterySocEod = null, mpptStateEod = null) {
    if (!pool) return;
    await pool.query(
        `INSERT INTO daily_energy_summary (site_id, date, site_name, yield_wh, consumed_wh, soc_start_of_day, expected_yield_wh, consumption_source, battery_soc_eod, mppt_state_eod, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (site_id, date) DO UPDATE SET
           site_name = COALESCE($3, daily_energy_summary.site_name),
           yield_wh = COALESCE($4, daily_energy_summary.yield_wh),
           consumed_wh = COALESCE($5, daily_energy_summary.consumed_wh),
           soc_start_of_day = COALESCE($6, daily_energy_summary.soc_start_of_day),
           expected_yield_wh = COALESCE($7, daily_energy_summary.expected_yield_wh),
           consumption_source = COALESCE($8, daily_energy_summary.consumption_source),
           battery_soc_eod = COALESCE($9, daily_energy_summary.battery_soc_eod),
           mppt_state_eod = COALESCE($10, daily_energy_summary.mppt_state_eod),
           updated_at = $11`,
        [siteId, date, siteName, yieldWh, consumedWh, socStartOfDay, expectedYieldWh, consumptionSource, batterySocEod, mpptStateEod, Date.now()]
    );
}

// Recount each day's solar from the stored readings: the increases in each trailer's own counter,
// added up per (UTC) day. Same rule as yieldIncrement in services/energy.js. Only days with enough
// readings to trust are rewritten (today always is: it is still being counted). Returns the rows it changed.
// A day on which the counter never moved at all is a silent Cerbo whose last readings were still being
// stored: that says nothing about the sun, so the day keeps the figure it had (the frozen counter).
export async function recomputeDailyYield(days = 14, { capKw = 1.96, minReadings = 100, now = Date.now() } = {}) {
    if (!pool) return [];
    const firstDay = new Date(now - days * 86400000).toISOString().slice(0, 10);
    // One extra day of readings, so the first day counted has a reading before it
    const since = Date.parse(`${firstDay}T00:00:00Z`) - 86400000;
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
             SELECT site_id, ts, yt, LEAST(GREATEST((ts - COALESCE(moved_at, pts)) / 3600000.0, 0.1), 14) AS hours,
                    CASE WHEN pyt IS NULL OR ts - pts > 26 * 3600000 THEN 0
                         WHEN yt >= pyt THEN yt - pyt
                         WHEN yy IS NOT NULL AND pyy IS NOT NULL AND yy <> pyy THEN yt + GREATEST(0, yy - pyt)
                         WHEN yy IS NULL AND yt < 0.5 * pyt THEN yt
                         ELSE 0 END AS kwh
               FROM c
         ), day AS (
             SELECT site_id, (to_timestamp(ts / 1000) AT TIME ZONE 'UTC')::date AS date,
                    ROUND((SUM(LEAST(kwh, $2 * hours)) * 1000)::numeric, 1) AS wh, COUNT(*) AS readings,
                    (MIN(yt) = MAX(yt) AND MAX(yt) > 0) AS frozen, ROUND((MAX(yt) * 1000)::numeric, 1) AS frozen_wh
               FROM inc GROUP BY 1, 2
         )
         UPDATE daily_energy_summary e
            SET yield_wh = CASE WHEN day.frozen THEN day.frozen_wh ELSE day.wh END, updated_at = $5
           FROM day
          WHERE e.site_id = day.site_id AND e.date = day.date
            AND day.date >= $3::date AND (day.readings >= $4 OR day.date = (to_timestamp($5 / 1000.0) AT TIME ZONE 'UTC')::date)
            AND e.yield_wh IS DISTINCT FROM (CASE WHEN day.frozen THEN day.frozen_wh ELSE day.wh END)
        RETURNING e.site_id, e.date, e.yield_wh`,
        [since, capKw, firstDay, minReadings, now]
    );
    return result.rows;
}

export async function getDailyEnergy(siteId, days = 14) {
    if (!pool) return [];
    const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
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
    const cutoff = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const result = await pool.query(
        `SELECT site_id, date, site_name, yield_wh, consumed_wh, soc_start_of_day, expected_yield_wh,
                battery_soc_eod, mppt_state_eod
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

