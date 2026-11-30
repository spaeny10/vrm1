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
