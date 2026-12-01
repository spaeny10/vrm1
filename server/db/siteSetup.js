// Sites and their Odoo subscriptions; where a person has put each trailer
import { pool } from './core.js';

const OPEN = `status NOT IN ('closed', 'cancelled')`;

// Every subscription that is on a site: [{ odoo_order_id, job_site_id, odoo_order_name, added_by, added_at }]
export async function getSiteSubscriptions() {
    if (!pool) return [];
    const r = await pool.query(`SELECT * FROM job_site_subscriptions ORDER BY job_site_id, odoo_order_id`);
    return r.rows;
}

// Put a subscription on a site. A subscription is on one site only: returns null when it is on another.
export async function addSiteSubscription(jobSiteId, orderId, orderName, actor) {
    if (!pool) return null;
    const r = await pool.query(
        `INSERT INTO job_site_subscriptions (odoo_order_id, job_site_id, odoo_order_name, added_by, added_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (odoo_order_id) DO UPDATE SET odoo_order_name = EXCLUDED.odoo_order_name
           WHERE job_site_subscriptions.job_site_id = EXCLUDED.job_site_id
         RETURNING *`,
        [orderId, jobSiteId, orderName || null, actor || null, Date.now()]
    );
    return r.rows[0] || null;
}

export async function removeSiteSubscription(jobSiteId, orderId) {
    if (!pool) return null;
    const r = await pool.query(`DELETE FROM job_site_subscriptions WHERE job_site_id = $1 AND odoo_order_id = $2 RETURNING *`, [jobSiteId, orderId]);
    return r.rows[0] || null;
}

// A person puts a trailer on a site, in the yard, or on none (jobSiteId null = Site Unknown).
// siteIds: every telemetry id the trailer is known by. Its open rental follows it to a site.
// Returns { assignments, rental } (how many rows changed), or null without a database.
export async function placeTrailer({ siteIds = [], trailerId = null, jobSiteId = null, moveRental = true }) {
    if (!pool) return null;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const a = siteIds.length
            ? await client.query(`UPDATE trailer_assignments SET job_site_id = $1, manual_override = TRUE, assigned_at = $2 WHERE site_id = ANY($3::int[])`, [jobSiteId, Date.now(), siteIds])
            : { rowCount: 0 };
        let rental = 0;
        if (trailerId != null && moveRental && jobSiteId != null) {
            rental = (await client.query(`UPDATE rentals SET job_site_id = $1, updated_at = $3 WHERE trailer_id = $2 AND ${OPEN} AND job_site_id IS DISTINCT FROM $1`, [jobSiteId, trailerId, Date.now()])).rowCount;
        }
        await client.query('COMMIT');
        return { assignments: a.rowCount, rental };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

async function newUid(client) {
    for (let i = 0; i < 6; i++) {
        const uid = `SITE-${Math.floor(Math.random() * 90000) + 10000}`;
        if ((await client.query(`SELECT 1 FROM job_sites WHERE uid = $1`, [uid])).rows.length === 0) return uid;
    }
    return `SITE-${Date.now().toString(36).toUpperCase()}`;
}

// A new site for a subscription, with the subscription on it, in one go
export async function createSiteForSubscription({ name, address, latitude, longitude, companyId, orderId, orderName, ref, actor }) {
    if (!pool) return null;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const now = Date.now();
        const taken = await client.query(`SELECT job_site_id FROM job_site_subscriptions WHERE odoo_order_id = $1`, [orderId]);
        if (taken.rows.length) { await client.query('ROLLBACK'); return { taken: taken.rows[0].job_site_id }; }
        const site = (await client.query(
            `INSERT INTO job_sites (name, latitude, longitude, address, status, uid, company_id, is_headquarters, geofence_radius_m, odoo_job_name, odoo_order_name, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 'active', $5, $6, FALSE, 500, $7, $8, $9, $9) RETURNING *`,
            [name, latitude ?? null, longitude ?? null, address || null, await newUid(client), companyId ?? null, ref || null, orderName || null, now]
        )).rows[0];
        await client.query(`INSERT INTO job_site_subscriptions (odoo_order_id, job_site_id, odoo_order_name, added_by, added_at) VALUES ($1, $2, $3, $4, $5)`, [orderId, site.id, orderName || null, actor || null, now]);
        await client.query('COMMIT');
        return { site };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

// The one-time setup, all or nothing. plan: planSiteSetup(). Returns what was done, with the
// before and after of everything it touched for the audit log.
export async function applySiteSetup(plan, { actor, hqId, setting }) {
    const hqPoint = plan.hq_point || null;
    if (!pool) return null;
    const client = await pool.connect();
    const log = [];
    const done = { sites_created: 0, sites_renamed: 0, trailers_moved: 0, trailers_unknown: 0, rentals_moved: 0, sites_archived: 0 };
    try {
        await client.query('BEGIN');
        const now = Date.now();
        const siteIdByOrder = new Map();
        for (const s of plan.sites) {
            let id = s.site_id;
            if (s.action === 'create') {
                id = (await client.query(
                    `INSERT INTO job_sites (name, latitude, longitude, address, status, uid, company_id, is_headquarters, geofence_radius_m, odoo_job_name, odoo_order_name, created_at, updated_at)
                     VALUES ($1, $2, $3, $4, 'active', $5, $6, FALSE, 500, $7, $8, $9, $9) RETURNING id`,
                    [s.name, s.latitude, s.longitude, s.address || null, await newUid(client), s.company_id, s.ref, s.order_name, now]
                )).rows[0].id;
                done.sites_created++;
                log.push(['site', id, 'site_created_from_odoo', { name: s.name, odoo_order: s.order_name, customer: s.customer_name }]);
            } else if (s.action === 'reuse') {
                const before = (await client.query(`SELECT name, company_id, latitude, longitude, address, status FROM job_sites WHERE id = $1 FOR UPDATE`, [id])).rows[0];
                if (!before) throw new Error(`Site ${id} (${s.was || s.name}) no longer exists`);
                await client.query(
                    `UPDATE job_sites SET name = $2, company_id = COALESCE($3, company_id),
                            latitude = COALESCE($4, latitude), longitude = COALESCE($5, longitude),
                            address = CASE WHEN $6::text IS NOT NULL THEN $6 WHEN $7 THEN NULL ELSE address END,
                            status = 'active', odoo_job_name = $8, odoo_order_name = $9, updated_at = $10
                      WHERE id = $1`,
                    [id, s.name, s.company_id, s.latitude, s.longitude, s.address || null, !!s.pin_moved, s.ref, s.order_name, now]
                );
                if (before.name !== s.name) done.sites_renamed++;
                log.push(['site', id, 'site_taken_over_by_odoo', { before: { name: before.name, company_id: before.company_id }, after: { name: s.name, company_id: s.company_id ?? before.company_id }, odoo_order: s.order_name }]);
            }
            if (s.action !== 'keep') {
                await client.query(
                    `INSERT INTO job_site_subscriptions (odoo_order_id, job_site_id, odoo_order_name, added_by, added_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (odoo_order_id) DO NOTHING`,
                    [s.order_id, id, s.order_name, actor, now]
                );
            }
            siteIdByOrder.set(s.order_id, id);
        }

        for (const t of plan.trailers) {
            const to = t.to === 'site' ? siteIdByOrder.get(t.order_id) : t.to === 'hq' ? hqId : null;
            if (t.to !== 'unknown' && to == null) throw new Error(`No site for ${t.unit}`);
            if (t.moves && t.site_ids.length) {
                const r = await client.query(`UPDATE trailer_assignments SET job_site_id = $1, manual_override = TRUE, assigned_at = $2 WHERE site_id = ANY($3::int[])`, [to, now, t.site_ids]);
                if (r.rowCount) {
                    if (to == null) done.trailers_unknown++; else done.trailers_moved++;
                    log.push(['trailer', t.site_ids[0], 'site_set_up_from_odoo', { unit: t.unit, before: t.from, after: to == null ? null : { id: to, name: t.site_name }, how: t.how }]);
                }
            }
            // The rental names the same site as the trailer it is for
            if (t.to === 'site' && t.trailer_id != null) {
                done.rentals_moved += (await client.query(`UPDATE rentals SET job_site_id = $1, updated_at = $3 WHERE trailer_id = $2 AND ${OPEN} AND job_site_id IS DISTINCT FROM $1`, [to, t.trailer_id, now])).rowCount;
            }
        }

        if (hqPoint && hqId != null) {
            await client.query(`UPDATE job_sites SET latitude = $2, longitude = $3, updated_at = $4 WHERE id = $1 AND latitude IS NULL`, [hqId, hqPoint.latitude, hqPoint.longitude, now]);
        }
        if (plan.retire.length) {
            done.sites_archived = (await client.query(`UPDATE job_sites SET status = 'archived', updated_at = $2 WHERE id = ANY($1::int[]) AND is_headquarters IS NOT TRUE`, [plan.retire.map(s => s.site_id), now])).rowCount;
        }
        await client.query(
            `INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [setting, JSON.stringify({ at: now, by: actor, ...done })]
        );
        for (const [type, id, action, details] of log) {
            await client.query(`INSERT INTO audit_log (entity_type, entity_id, action, details, actor, created_at) VALUES ($1, $2, $3, $4, $5, $6)`, [type, id, action, JSON.stringify(details), actor, now]);
        }
        await client.query('COMMIT');
        return done;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}
