// ============================================================
// Evidence for the assistant workflows: small, time-bounded reads
// that summarise a trailer's recent past. Nothing here writes.
// ============================================================
import { pool } from './core.js';
import { storedSocSql } from '../services/soc.js';

const HOUR = 3600 * 1000;

// Battery and solar over the last `hours`, in buckets, newest last
export async function getPowerBuckets(siteIds, hours = 48, bucketHours = 6, now = Date.now()) {
    const ids = [siteIds].flat().filter(v => v != null);
    if (!pool || !ids.length) return [];
    const r = await pool.query(
        `SELECT floor((timestamp - $2) / $3)::int AS bucket,
                MIN(${storedSocSql()}) AS soc_min, MAX(${storedSocSql()}) AS soc_max,
                AVG(battery_voltage) AS volts, MAX(solar_watts) AS solar_max, AVG(dc_load_watts) AS load_avg, COUNT(*)::int AS readings
           FROM site_snapshots
          WHERE site_id = ANY($1::int[]) AND timestamp >= $2 AND timestamp <= $4
          GROUP BY 1 ORDER BY 1`,
        [ids, now - hours * HOUR, bucketHours * HOUR, now]
    );
    return r.rows.map(x => ({ ...x, from: now - hours * HOUR + x.bucket * bucketHours * HOUR }));
}

// Router connection over the last `hours`, in buckets
export async function getRouterBuckets(deviceNames, hours = 48, bucketHours = 6, now = Date.now()) {
    const names = [deviceNames].flat().filter(Boolean);
    if (!pool || !names.length) return [];
    const r = await pool.query(
        `SELECT floor((timestamp - $2) / $3)::int AS bucket,
                AVG(CASE WHEN online THEN 1 ELSE 0 END) AS online_share, AVG(signal_bar) AS bars, AVG(rsrp) AS rsrp, COUNT(*)::int AS readings
           FROM pepwave_snapshots
          WHERE device_name = ANY($1::text[]) AND timestamp >= $2 AND timestamp <= $4
          GROUP BY 1 ORDER BY 1`,
        [names, now - hours * HOUR, bucketHours * HOUR, now]
    );
    return r.rows.map(x => ({ ...x, from: now - hours * HOUR + x.bucket * bucketHours * HOUR }));
}

// The last few service visits for a trailer or its site
export async function getRecentService(siteIds, jobSiteId, limit = 5) {
    const ids = [siteIds].flat().filter(v => v != null);
    if (!pool || (!ids.length && jobSiteId == null)) return [];
    const r = await pool.query(
        `SELECT title, visit_type, status, description, COALESCE(completed_date, scheduled_date, created_at) AS at
           FROM maintenance_logs
          WHERE (site_id = ANY($1::int[]) OR ($2::int IS NOT NULL AND job_site_id = $2 AND site_id IS NULL)) AND status <> 'cancelled'
          ORDER BY COALESCE(completed_date, scheduled_date, created_at) DESC LIMIT $3`,
        [ids, jobSiteId ?? null, limit]
    );
    return r.rows;
}

// Earlier requests about the same trailer
export async function getPastTickets({ trailerId, siteIds, unit, excludeId, limit = 6 }) {
    if (!pool) return [];
    const ids = [siteIds].flat().filter(v => v != null);
    const r = await pool.query(
        `SELECT id, subject, status, source, created_at, resolved_at FROM tickets
          WHERE id <> $1 AND (($2::int IS NOT NULL AND trailer_id = $2) OR site_id = ANY($3::int[]) OR ($4::text IS NOT NULL AND lower(trailer_unit) = lower($4)))
          ORDER BY created_at DESC LIMIT $5`,
        [excludeId ?? 0, trailerId ?? null, ids, unit ?? null, limit]
    );
    return r.rows;
}

// One customer's month, for the monthly report. month = 'YYYY-MM'.
export async function getCustomerMonth(companyId, month) {
    if (!pool) return null;
    const start = `${month}-01`;
    const [rentals, daily, tickets, service] = await Promise.all([
        pool.query(
            `SELECT t.unit_number, t.vrm_site_id, r.status, r.billing_start, r.billing_stop, js.name AS site
               FROM rentals r JOIN trailers t ON t.id = r.trailer_id LEFT JOIN job_sites js ON js.id = r.job_site_id
              WHERE r.company_id = $1 AND r.status <> 'cancelled'
                AND COALESCE(r.billing_start, r.delivered_at, r.reserved_at) < ($2::date + interval '1 month')
                AND (r.billing_stop IS NULL OR r.billing_stop >= $2::date)
              ORDER BY t.unit_number`, [companyId, start]),
        pool.query(
            `SELECT m.site_id, AVG(m.uptime_percent) AS uptime, AVG(m.avg_soc) AS soc, MIN(m.min_soc) AS soc_min, SUM(m.solar_yield_kwh) AS solar_kwh, COUNT(*)::int AS days
               FROM analytics_daily_metrics m
              WHERE m.date >= $2::date AND m.date < ($2::date + interval '1 month')
                AND m.site_id IN (SELECT t.vrm_site_id FROM rentals r JOIN trailers t ON t.id = r.trailer_id WHERE r.company_id = $1 AND r.status <> 'cancelled')
              GROUP BY m.site_id`, [companyId, start]),
        pool.query(
            `SELECT t.id, t.subject, t.status, t.source, t.trailer_unit, t.created_at, t.first_response_at, t.resolved_at
               FROM tickets t
              WHERE (t.company_id = $1 OR t.job_site_id IN (SELECT id FROM job_sites WHERE company_id = $1))
                AND to_timestamp(t.created_at / 1000) >= $2::date AND to_timestamp(t.created_at / 1000) < ($2::date + interval '1 month')
              ORDER BY t.created_at`, [companyId, start]),
        pool.query(
            `SELECT ml.title, ml.visit_type, ml.completed_date, js.name AS site
               FROM maintenance_logs ml JOIN job_sites js ON js.id = ml.job_site_id
              WHERE js.company_id = $1 AND ml.status = 'completed'
                AND to_timestamp(ml.completed_date / 1000) >= $2::date AND to_timestamp(ml.completed_date / 1000) < ($2::date + interval '1 month')
              ORDER BY ml.completed_date`, [companyId, start]),
    ]);
    return { rentals: rentals.rows, daily: daily.rows, tickets: tickets.rows, service: service.rows };
}
