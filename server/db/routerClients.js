// ============================================================
// What has been seen plugged into each router: one row per device
// (by MAC) with when it was first and last connected, each day's most
// cameras at once, and since when a router has been short of cameras.
// ============================================================
import { pool } from './core.js';

// rows: [{ router_id, router_name, mac, kind, name, manufacturer, connection, ip, ssid, signal }], all connected at `now`
export async function upsertRouterClients(rows, now = Date.now()) {
    if (!pool || !rows.length) return 0;
    // One row per device per router: a statement can't touch the same row twice
    rows = [...new Map(rows.map(r => [`${r.router_id}|${r.mac}`, r])).values()];
    const col = (k) => rows.map(r => r[k] ?? null);
    const result = await pool.query(
        `INSERT INTO router_clients (router_id, router_name, mac, kind, name, manufacturer, connection, ip, ssid, signal, first_seen, last_seen)
         SELECT * FROM unnest($1::int[], $2::text[], $3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::int[], $11::bigint[], $11::bigint[])
         ON CONFLICT (router_id, mac) DO UPDATE SET
            router_name = EXCLUDED.router_name, kind = EXCLUDED.kind, name = EXCLUDED.name, manufacturer = EXCLUDED.manufacturer,
            connection = EXCLUDED.connection, ip = EXCLUDED.ip, ssid = EXCLUDED.ssid, signal = EXCLUDED.signal, last_seen = EXCLUDED.last_seen`,
        [col('router_id'), col('router_name'), col('mac'), col('kind'), col('name'), col('manufacturer'), col('connection'), col('ip'), col('ssid'),
            rows.map(r => (r.signal == null ? null : Math.round(r.signal))), rows.map(() => now)]
    );
    // Devices gone a month are forgotten
    await pool.query(`DELETE FROM router_clients WHERE last_seen < $1`, [now - 30 * 86400000]);
    return result.rowCount;
}

export async function getRouterClients(since = 0) {
    if (!pool) return [];
    const r = await pool.query(`SELECT * FROM router_clients WHERE last_seen >= $1`, [since]);
    return r.rows;
}

// peaks: [{ router_id, day: 'YYYY-MM-DD', cameras }]. Each day keeps the most seen at once.
export async function upsertCameraPeaks(peaks) {
    if (!pool || !peaks.length) return;
    await pool.query(
        `INSERT INTO router_camera_days (router_id, day, max_cameras)
         SELECT * FROM unnest($1::int[], $2::date[], $3::int[])
         ON CONFLICT (router_id, day) DO UPDATE SET max_cameras = GREATEST(router_camera_days.max_cameras, EXCLUDED.max_cameras)`,
        [peaks.map(p => p.router_id), peaks.map(p => p.day), peaks.map(p => p.cameras)]
    );
    await pool.query(`DELETE FROM router_camera_days WHERE day < CURRENT_DATE - 30`);
}

export async function getCameraPeaks(since = 0) {
    if (!pool) return [];
    const r = await pool.query(`SELECT router_id, day, max_cameras FROM router_camera_days WHERE day >= to_timestamp($1 / 1000.0)::date`, [since]);
    return r.rows;
}

// Since when each router has had fewer cameras than it should (null: it has them all)
export async function saveCameraShortfalls(states) {
    if (!pool || !states.length) return;
    await pool.query(
        `INSERT INTO router_camera_state (router_id, short_since)
         SELECT * FROM unnest($1::int[], $2::bigint[])
         ON CONFLICT (router_id) DO UPDATE SET short_since = EXCLUDED.short_since`,
        [states.map(s => s.router_id), states.map(s => s.short_since ?? null)]
    );
}

export async function getCameraShortfalls() {
    if (!pool) return [];
    const r = await pool.query(`SELECT router_id, short_since FROM router_camera_state WHERE short_since IS NOT NULL`);
    return r.rows;
}
