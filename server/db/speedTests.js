// Routers' speed-test results, as read from InControl (services/speedTests.js)
import { pool } from './core.js';

// Keep results; one already kept is brought up to date. Returns how many were written.
export async function saveSpeedTests(rows) {
    if (!pool || !rows?.length) return 0;
    const result = await pool.query(
        `INSERT INTO router_speed_tests (report_id, router_id, router_name, sn, taken_at, profile_id, profile_name, down_mbps, up_mbps, duration_s, success, read_at)
         SELECT x.report_id, x.router_id, x.router_name, x.sn, x.taken_at, x.profile_id, x.profile_name, x.down_mbps, x.up_mbps, x.duration_s, x.success, $2
         FROM jsonb_to_recordset($1::jsonb) AS x(report_id text, router_id int, router_name text, sn text, taken_at bigint, profile_id int, profile_name text,
                                                down_mbps double precision, up_mbps double precision, duration_s double precision, success boolean)
         ON CONFLICT (report_id) DO UPDATE SET
           router_id = EXCLUDED.router_id, router_name = EXCLUDED.router_name, sn = EXCLUDED.sn, taken_at = EXCLUDED.taken_at,
           profile_id = EXCLUDED.profile_id, profile_name = EXCLUDED.profile_name,
           down_mbps = EXCLUDED.down_mbps, up_mbps = EXCLUDED.up_mbps, duration_s = EXCLUDED.duration_s, success = EXCLUDED.success`,
        [JSON.stringify(rows), Date.now()]
    );
    return result.rowCount;
}

// One router's results since a time, oldest first
export async function getSpeedTests(routerId, since = 0) {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT report_id, taken_at, profile_id, profile_name, down_mbps, up_mbps, duration_s, success
         FROM router_speed_tests WHERE router_id = $1 AND taken_at >= $2 ORDER BY taken_at`,
        [routerId, since]
    );
    return result.rows.map(r => ({ ...r, taken_at: Number(r.taken_at) }));
}

// When each router's last kept result was taken: Map(router id -> ms)
export async function lastSpeedTestTimes() {
    if (!pool) return new Map();
    const result = await pool.query(`SELECT router_id, MAX(taken_at) AS at FROM router_speed_tests GROUP BY router_id`);
    return new Map(result.rows.map(r => [r.router_id, Number(r.at)]));
}

// How much is kept, for checking
export async function speedTestCounts() {
    if (!pool) return null;
    const result = await pool.query(
        `SELECT COUNT(*)::int AS results, COUNT(DISTINCT router_id)::int AS routers, MIN(taken_at) AS oldest, MAX(taken_at) AS newest,
                COUNT(*) FILTER (WHERE success IS FALSE)::int AS failed
         FROM router_speed_tests`
    );
    const r = result.rows[0];
    return { ...r, oldest: r.oldest == null ? null : Number(r.oldest), newest: r.newest == null ? null : Number(r.newest) };
}
