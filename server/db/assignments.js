import { pool } from './core.js';

export async function getTrailerAssignments() {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT ta.*, js.name as job_site_name
         FROM trailer_assignments ta
         LEFT JOIN job_sites js ON ta.job_site_id = js.id
         ORDER BY ta.site_name`
    );
    return result.rows;
}

export async function getTrailersByJobSite(jobSiteId) {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT * FROM trailer_assignments WHERE job_site_id = $1 ORDER BY site_name`,
        [jobSiteId]
    );
    return result.rows;
}

export async function upsertTrailerAssignment(siteId, siteName, latitude, longitude, jobSiteId = null, ic2DeviceId = null) {
    if (!pool) return null;
    const result = await pool.query(
        `INSERT INTO trailer_assignments (site_id, site_name, latitude, longitude, job_site_id, ic2_device_id, assigned_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (site_id) DO UPDATE SET
           site_name = $2,
           latitude = COALESCE($3, trailer_assignments.latitude),
           longitude = COALESCE($4, trailer_assignments.longitude),
           job_site_id = CASE WHEN trailer_assignments.manual_override THEN trailer_assignments.job_site_id ELSE COALESCE($5, trailer_assignments.job_site_id) END,
           ic2_device_id = COALESCE($6, trailer_assignments.ic2_device_id),
           assigned_at = $7
         RETURNING *`,
        [siteId, siteName, latitude, longitude, jobSiteId, ic2DeviceId, Date.now()]
    );
    return result.rows[0];
}

// Move a trailer from its router's synthetic site id (negative) to its real
// VRM installation id: the registry row, and the assignment with its job site
// and location. Leaves a trailer alone if another one already owns realId.
export async function relinkSyntheticSite(syntheticId, realId) {
    if (!pool || !(syntheticId < 0) || !(realId > 0)) return null;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const trailers = await client.query(
            `UPDATE trailers SET vrm_site_id = $2
             WHERE vrm_site_id = $1
               AND NOT EXISTS (SELECT 1 FROM trailers WHERE vrm_site_id = $2)`,
            [syntheticId, realId]
        );
        await client.query(
            `INSERT INTO trailer_assignments (site_id, site_name, latitude, longitude, job_site_id, ic2_device_id, manual_override, assigned_at, manual_latitude, manual_longitude, manual_position_at, manual_position_by)
             SELECT $2, site_name, latitude, longitude, job_site_id, ic2_device_id, manual_override, assigned_at, manual_latitude, manual_longitude, manual_position_at, manual_position_by
             FROM trailer_assignments WHERE site_id = $1
             ON CONFLICT (site_id) DO UPDATE SET
               latitude = COALESCE(trailer_assignments.latitude, EXCLUDED.latitude),
               longitude = COALESCE(trailer_assignments.longitude, EXCLUDED.longitude),
               job_site_id = COALESCE(trailer_assignments.job_site_id, EXCLUDED.job_site_id),
               manual_override = trailer_assignments.manual_override OR EXCLUDED.manual_override,
               ic2_device_id = COALESCE(trailer_assignments.ic2_device_id, EXCLUDED.ic2_device_id),
               manual_latitude = COALESCE(trailer_assignments.manual_latitude, EXCLUDED.manual_latitude),
               manual_longitude = COALESCE(trailer_assignments.manual_longitude, EXCLUDED.manual_longitude),
               manual_position_at = COALESCE(trailer_assignments.manual_position_at, EXCLUDED.manual_position_at),
               manual_position_by = COALESCE(trailer_assignments.manual_position_by, EXCLUDED.manual_position_by)`,
            [syntheticId, realId]
        );
        await client.query(`DELETE FROM trailer_assignments WHERE site_id = $1`, [syntheticId]);
        await client.query('COMMIT');
        return { trailersUpdated: trailers.rowCount };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

export async function linkIc2Device(siteId, ic2DeviceId) {
    if (!pool) return null;
    const result = await pool.query(
        `UPDATE trailer_assignments SET ic2_device_id = $1, assigned_at = $2 WHERE site_id = $3 RETURNING *`,
        [ic2DeviceId, Date.now(), siteId]
    );
    return result.rows[0] || null;
}

export async function assignTrailerToJobSite(siteId, jobSiteId, manual = false) {
    if (!pool) return null;
    const result = await pool.query(
        `UPDATE trailer_assignments
         SET job_site_id = $1, manual_override = $2, assigned_at = $3
         WHERE site_id = $4
         RETURNING *`,
        [jobSiteId, manual, Date.now(), siteId]
    );
    return result.rows[0] || null;
}

export async function getTrailersWithGps() {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT * FROM trailer_assignments
         WHERE latitude IS NOT NULL AND longitude IS NOT NULL
         ORDER BY site_name`
    );
    return result.rows;
}

/**
 * Updates trailer GPS tracking data (last known position)
 * Used for GPS change detection
 */
export async function updateTrailerGps(siteId, latitude, longitude) {
    if (!pool) return null;
    const result = await pool.query(
        `UPDATE trailer_assignments
         SET last_gps_lat = $2,
             last_gps_lon = $3,
             last_gps_update = $4
         WHERE site_id = $1
         RETURNING *`,
        [siteId, latitude, longitude, Date.now()]
    );
    return result.rows[0] || null;
}

// ---- A position a person entered (services/position.js) ----

export async function setManualPosition(siteId, siteName, latitude, longitude, by) {
    if (!pool) return null;
    const result = await pool.query(
        `INSERT INTO trailer_assignments (site_id, site_name, manual_latitude, manual_longitude, manual_position_at, manual_position_by, assigned_at)
         VALUES ($1, $2, $3, $4, $5, $6, $5)
         ON CONFLICT (site_id) DO UPDATE SET manual_latitude = $3, manual_longitude = $4, manual_position_at = $5, manual_position_by = $6
         RETURNING *`,
        [siteId, siteName, latitude, longitude, Date.now(), by || null]
    );
    return result.rows[0];
}

export async function clearManualPosition(siteIds) {
    if (!pool || !siteIds?.length) return 0;
    const result = await pool.query(
        `UPDATE trailer_assignments SET manual_latitude = NULL, manual_longitude = NULL, manual_position_at = NULL, manual_position_by = NULL
         WHERE site_id = ANY($1::int[]) AND manual_position_at IS NOT NULL`,
        [siteIds]
    );
    return result.rowCount;
}

export async function getManualPositions() {
    if (!pool) return [];
    const result = await pool.query(
        `SELECT site_id, site_name, manual_latitude, manual_longitude, manual_position_at FROM trailer_assignments WHERE manual_position_at IS NOT NULL`
    );
    return result.rows;
}

// ============================================================
// Maintenance Logs
// ============================================================

