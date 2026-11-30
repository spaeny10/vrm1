// ============================================================
// Odoo mirror storage: raw copies of Odoo records, and a log of
// sync runs. Nothing here touches OMNI's own records.
// ============================================================
import { pool } from './core.js';

// Insert or refresh records of one Odoo model.
// rows: [{ id, write_date (epoch ms or null), data }]
// Returns how many were new, changed (newer write_date) or unchanged.
export async function upsertOdooRecords(model, rows, now = Date.now()) {
    const result = { new: 0, changed: 0, same: 0, returned: 0 };
    if (!pool || rows.length === 0) return result;
    const known = new Map((await pool.query(
        'SELECT odoo_id, write_date, missing_since FROM odoo_records WHERE model = $1', [model]
    )).rows.map(r => [r.odoo_id, r]));
    for (const r of rows) {
        const before = known.get(r.id);
        if (!before) result.new++;
        else if (before.missing_since != null) result.returned++;
        else if ((before.write_date ?? null) !== (r.write_date ?? null)) result.changed++;
        else result.same++;
    }
    await pool.query(`
        INSERT INTO odoo_records (model, odoo_id, write_date, data, first_seen_at, last_seen_at, missing_since)
        SELECT $1, (r->>'id')::int, NULLIF(r->>'write_date', '')::bigint, r->'data', $3, $3, NULL
          FROM jsonb_array_elements($2::jsonb) r
        ON CONFLICT (model, odoo_id) DO UPDATE
           SET write_date = EXCLUDED.write_date, data = EXCLUDED.data,
               last_seen_at = EXCLUDED.last_seen_at, missing_since = NULL
    `, [model, JSON.stringify(rows.map(r => ({ id: r.id, write_date: r.write_date ?? '', data: r.data }))), now]);
    return result;
}

// How many records of a model were present before this run
export async function countOdooRecords(model) {
    if (!pool) return 0;
    const r = await pool.query('SELECT COUNT(*)::int AS n FROM odoo_records WHERE model = $1 AND missing_since IS NULL', [model]);
    return r.rows[0].n;
}

// Records Odoo no longer returns are marked, never deleted
export async function markOdooMissing(model, seenIds, now = Date.now()) {
    if (!pool) return 0;
    const r = await pool.query(
        `UPDATE odoo_records SET missing_since = $3
          WHERE model = $1 AND missing_since IS NULL AND NOT (odoo_id = ANY($2::int[]))`,
        [model, seenIds, now]
    );
    return r.rowCount;
}

export async function getOdooRecords(model, { includeMissing = false } = {}) {
    if (!pool) return [];
    const r = await pool.query(
        `SELECT data, missing_since FROM odoo_records
          WHERE model = $1 ${includeMissing ? '' : 'AND missing_since IS NULL'} ORDER BY odoo_id`,
        [model]
    );
    return r.rows.map(row => (row.missing_since != null ? { ...row.data, _missing_since: row.missing_since } : row.data));
}

export async function getOdooRecordCounts() {
    if (!pool) return {};
    const r = await pool.query(
        `SELECT model, COUNT(*) FILTER (WHERE missing_since IS NULL)::int AS present,
                COUNT(*) FILTER (WHERE missing_since IS NOT NULL)::int AS missing
           FROM odoo_records GROUP BY model`
    );
    return Object.fromEntries(r.rows.map(x => [x.model, { present: x.present, missing: x.missing }]));
}

// ---------- customers, contacts, trailers and sites that follow Odoo ----------
const COMPANY_FIELDS = ['name', 'address', 'city', 'state', 'zip'];
const CONTACT_FIELDS = ['name', 'title', 'phone', 'email'];
const pick = (fields, allowed) => allowed.filter(k => fields[k] !== undefined);

export async function getCompaniesForOdoo() {
    if (!pool) return [];
    return (await pool.query('SELECT id, name, address, city, state, zip, odoo_partner_id FROM companies ORDER BY id')).rows;
}

export async function getContactsForOdoo() {
    if (!pool) return [];
    return (await pool.query('SELECT id, company_id, name, title, phone, email, odoo_partner_id FROM contacts ORDER BY id')).rows;
}

export async function createOdooCompany(partnerId, fields) {
    const now = Date.now();
    const r = await pool.query(
        `INSERT INTO companies (name, address, city, state, zip, odoo_partner_id, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING *`,
        [fields.name, fields.address ?? null, fields.city ?? null, fields.state ?? null, fields.zip ?? null, partnerId, now]
    );
    return r.rows[0];
}

// Link a company to its Odoo partner and bring the Odoo-owned fields in line.
// Returns the values those fields had before.
export async function updateOdooCompany(id, partnerId, fields) {
    const cols = pick(fields, COMPANY_FIELDS);
    const before = (await pool.query(`SELECT ${COMPANY_FIELDS.join(', ')}, odoo_partner_id FROM companies WHERE id = $1`, [id])).rows[0];
    if (!before) return null;
    await pool.query(
        `UPDATE companies SET odoo_partner_id = $2, updated_at = $3${cols.map((k, i) => `, ${k} = $${i + 4}`).join('')} WHERE id = $1`,
        [id, partnerId, Date.now(), ...cols.map(k => fields[k])]
    );
    return Object.fromEntries(cols.map(k => [k, before[k]]));
}

export async function createOdooContact(companyId, partnerId, fields) {
    const r = await pool.query(
        `INSERT INTO contacts (company_id, name, title, phone, email, is_primary, odoo_partner_id, created_at)
         VALUES ($1, $2, $3, $4, $5, false, $6, $7) RETURNING *`,
        [companyId, fields.name, fields.title ?? null, fields.phone ?? null, fields.email ?? null, partnerId, Date.now()]
    );
    return r.rows[0];
}

export async function updateOdooContact(id, partnerId, fields) {
    const cols = pick(fields, CONTACT_FIELDS);
    const before = (await pool.query(`SELECT ${CONTACT_FIELDS.join(', ')} FROM contacts WHERE id = $1`, [id])).rows[0];
    if (!before) return null;
    await pool.query(
        `UPDATE contacts SET odoo_partner_id = $2${cols.map((k, i) => `, ${k} = $${i + 3}`).join('')} WHERE id = $1`,
        [id, partnerId, ...cols.map(k => fields[k])]
    );
    return Object.fromEntries(cols.map(k => [k, before[k]]));
}

// Tie a registry row to its Odoo vehicle. The VIN is only filled when the row has none.
export async function linkTrailerToOdoo(trailerId, vehicleId, vin) {
    // The vehicle id is unique: release it from any other row first (a renamed or re-registered unit)
    await pool.query('UPDATE trailers SET odoo_vehicle_id = NULL WHERE odoo_vehicle_id = $1 AND id <> $2', [vehicleId, trailerId]);
    const r = await pool.query(
        `UPDATE trailers t SET odoo_vehicle_id = $2,
                vin = CASE WHEN COALESCE(t.vin, '') = '' AND $3::text IS NOT NULL THEN $3 ELSE t.vin END,
                updated_at = $4
           FROM (SELECT id, vin, odoo_vehicle_id FROM trailers WHERE id = $1) old
          WHERE t.id = old.id
            AND (old.odoo_vehicle_id IS DISTINCT FROM $2 OR (COALESCE(old.vin, '') = '' AND $3::text IS NOT NULL))
      RETURNING (COALESCE(old.vin, '') = '' AND $3::text IS NOT NULL) AS vin_filled`,
        [trailerId, vehicleId, vin ?? null, Date.now()]
    );
    return r.rows[0] || null;
}

// A site only takes Odoo's customer while it has none of its own
export async function setSiteCompanyIfEmpty(siteId, companyId) {
    const r = await pool.query(
        'UPDATE job_sites SET company_id = $2, updated_at = $3 WHERE id = $1 AND company_id IS NULL RETURNING id',
        [siteId, companyId, Date.now()]
    );
    return r.rowCount > 0;
}

// ---------- subscriptions and rentals ----------
// The job name Odoo has for a site (null clears it). Returns what it was before.
export async function setSiteOdooJob(siteId, jobName, orderName) {
    if (!pool) return null;
    const before = await pool.query(`SELECT odoo_job_name, odoo_order_name FROM job_sites WHERE id = $1`, [siteId]);
    if (!before.rows[0]) return null;
    await pool.query(`UPDATE job_sites SET odoo_job_name = $2, odoo_order_name = $3 WHERE id = $1`, [siteId, jobName || null, orderName || null]);
    return before.rows[0];
}

export async function getOdooLinks() {
    if (!pool) return [];
    return (await pool.query('SELECT * FROM odoo_trailer_links')).rows;
}

const OPEN = `status NOT IN ('closed', 'cancelled')`;
const today = () => new Date().toISOString().slice(0, 10);

// Tie a trailer's rental to an Odoo subscription line, in one transaction.
// The rental takes Odoo's customer, price and cycle. With no open rental, one is created
// already billing. Returns { rental_id, created, before, after }.
export async function applyOdooLink({ trailerId, sub, companyId, jobSiteId, actor, suggestion, backfillNote }) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const start = sub.start_date || today();
        const found = await client.query(`SELECT * FROM rentals WHERE trailer_id = $1 AND ${OPEN} FOR UPDATE`, [trailerId]);
        let rentalId, created = false, before = null, after;
        if (found.rows.length === 0) {
            const ins = await client.query(
                `INSERT INTO rentals (trailer_id, job_site_id, company_id, po_number, reserved_at, delivered_at, billing_start,
                                      rate_amount, rate_period, rate_cycle, commitment_term, status, notes,
                                      odoo_order_id, odoo_line_id, odoo_order_name, odoo_plan)
                 VALUES ($1, $2, $3, $4, $5, $5, $5, $6, 'month', $7, 'monthly', 'billing', $8, $9, $10, $11, $12) RETURNING *`,
                [trailerId, jobSiteId, companyId, sub.ref, start, sub.rate, sub.cycle, `Created from Odoo subscription ${sub.name}`, sub.order_id, sub.line_id, sub.name, sub.plan]
            );
            rentalId = ins.rows[0].id;
            created = true;
            await client.query(
                `INSERT INTO rental_events (rental_id, event_type, event_date, actor, notes) VALUES ($1, 'start_billing', $2, $3, $4)`,
                [rentalId, start, actor, `Odoo subscription ${sub.name}`]
            );
            await client.query(`UPDATE trailers SET status = 'on_rent', updated_at = $2 WHERE id = $1 AND status NOT IN ('retired', 'maintenance')`, [trailerId, Date.now()]);
            after = { company_id: companyId, rate_amount: sub.rate, rate_cycle: sub.cycle, billing_start: start, po_number: sub.ref };
        } else {
            const r = found.rows[0];
            rentalId = r.id;
            before = { company_id: r.company_id, rate_amount: r.rate_amount, rate_period: r.rate_period, rate_cycle: r.rate_cycle, billing_start: r.billing_start, po_number: r.po_number, odoo_line_id: r.odoo_line_id };
            // Odoo's start date replaces a start date OMNI only guessed (the backfill) or never had,
            // and only once the rental is actually billing
            const billing = ['billing', 'called_off', 'awaiting_pickup'].includes(r.status);
            const guessed = String(r.notes || '').includes(backfillNote) && !r.odoo_line_id;
            const billingStart = billing && sub.start_date && (guessed || !r.billing_start) ? sub.start_date : r.billing_start;
            const po = r.po_number && String(r.po_number).trim() ? r.po_number : sub.ref;
            await client.query(
                `UPDATE rentals SET company_id = $2, rate_amount = $3, rate_cycle = $4, billing_start = $5, po_number = $6,
                        odoo_order_id = $7, odoo_line_id = $8, odoo_order_name = $9, odoo_plan = $10, updated_at = $11 WHERE id = $1`,
                [rentalId, companyId, sub.rate, sub.cycle, billingStart, po, sub.order_id, sub.line_id, sub.name, sub.plan, Date.now()]
            );
            after = { company_id: companyId, rate_amount: sub.rate, rate_cycle: sub.cycle, billing_start: billingStart, po_number: po };
        }
        await client.query(
            `INSERT INTO odoo_trailer_links (trailer_id, odoo_order_id, odoo_line_id, odoo_order_name, status, confirmed_by, confirmed_at, suggestion)
             VALUES ($1, $2, $3, $4, 'confirmed', $5, $6, $7)
             ON CONFLICT (trailer_id) DO UPDATE SET odoo_order_id = $2, odoo_line_id = $3, odoo_order_name = $4, status = 'confirmed',
                    confirmed_by = $5, confirmed_at = $6, suggestion = $7`,
            [trailerId, sub.order_id, sub.line_id, sub.name, actor, Date.now(), suggestion ? JSON.stringify(suggestion) : null]
        );
        await client.query('COMMIT');
        return { rental_id: rentalId, created, before, after };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

// A person says this leased trailer has no subscription: stop suggesting one
export async function setOdooNoSubscription(trailerId, actor) {
    await pool.query(
        `INSERT INTO odoo_trailer_links (trailer_id, status, confirmed_by, confirmed_at) VALUES ($1, 'no_subscription', $2, $3)
         ON CONFLICT (trailer_id) DO UPDATE SET status = 'no_subscription', odoo_order_id = NULL, odoo_line_id = NULL, odoo_order_name = NULL,
                confirmed_by = $2, confirmed_at = $3, suggestion = NULL
          WHERE odoo_trailer_links.status <> 'confirmed'`,
        [trailerId, actor, Date.now()]
    );
}

// Take a link off. The open rental keeps its customer and dates but goes back to OMNI's own pricing.
export async function removeOdooLink(trailerId) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const r = (await client.query(`SELECT id, rate_amount, rate_cycle, odoo_order_name, odoo_line_id FROM rentals WHERE trailer_id = $1 AND ${OPEN} AND odoo_line_id IS NOT NULL FOR UPDATE`, [trailerId])).rows[0];
        if (r) {
            await client.query(
                `UPDATE rentals SET rate_amount = NULL, rate_cycle = NULL, odoo_order_id = NULL, odoo_line_id = NULL, odoo_order_name = NULL, odoo_plan = NULL, updated_at = $2 WHERE id = $1`,
                [r.id, Date.now()]
            );
        }
        const del = await client.query('DELETE FROM odoo_trailer_links WHERE trailer_id = $1 RETURNING status', [trailerId]);
        await client.query('COMMIT');
        if (!r && del.rowCount === 0) return null;
        return { rental_id: r?.id ?? null, rate_amount: r?.rate_amount ?? null, rate_cycle: r?.rate_cycle ?? null, odoo_order_name: r?.odoo_order_name ?? null };
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

// Odoo changed the price or plan of a confirmed link: put the new terms on the rental
export async function updateOdooRentalPrice(trailerId, sub) {
    const r = await pool.query(
        `UPDATE rentals r SET rate_amount = $3, rate_cycle = $4, odoo_plan = $5, updated_at = $6
           FROM (SELECT id, rate_amount, rate_cycle FROM rentals WHERE trailer_id = $1 AND ${OPEN} AND odoo_line_id = $2) old
          WHERE r.id = old.id RETURNING r.id AS rental_id, old.rate_amount, old.rate_cycle`,
        [trailerId, sub.line_id, sub.rate, sub.cycle, sub.plan, Date.now()]
    );
    const row = r.rows[0];
    return row ? { rental_id: row.rental_id, before: { rate_amount: row.rate_amount, rate_cycle: row.rate_cycle } } : null;
}

export async function startOdooRun(trigger, now = Date.now()) {
    if (!pool) return null;
    const r = await pool.query(
        'INSERT INTO odoo_sync_runs (started_at, trigger, status) VALUES ($1, $2, $3) RETURNING id',
        [now, trigger, 'running']
    );
    return r.rows[0].id;
}

export async function finishOdooRun(id, { status, counts, errors }, now = Date.now()) {
    if (!pool || id == null) return;
    await pool.query(
        'UPDATE odoo_sync_runs SET finished_at = $2, status = $3, counts = $4, errors = $5 WHERE id = $1',
        [id, now, status, JSON.stringify(counts || {}), JSON.stringify(errors || [])]
    );
}

export async function getOdooRuns(limit = 10) {
    if (!pool) return [];
    const r = await pool.query('SELECT * FROM odoo_sync_runs ORDER BY id DESC LIMIT $1', [limit]);
    return r.rows;
}

// A run left "running" by a restart never finished
export async function closeStaleOdooRuns(now = Date.now()) {
    if (!pool) return;
    await pool.query(
        `UPDATE odoo_sync_runs SET status = 'failed', finished_at = $1, errors = $2
          WHERE status = 'running'`,
        [now, JSON.stringify([{ step: 'run', message: 'Interrupted by a server restart' }])]
    );
}
