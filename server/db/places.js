// Places looked up for GPS positions, kept so a spot is only looked up once
import { pool } from './core.js';

export async function getPlace(key) {
    if (!pool) return null;
    const r = await pool.query(`SELECT city, state, county, postcode, address, label FROM place_cache WHERE key = $1`, [key]);
    return r.rows[0] || null;
}

export async function savePlace(key, p) {
    if (!pool) return;
    await pool.query(
        `INSERT INTO place_cache (key, city, state, county, postcode, address, label, looked_up_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (key) DO UPDATE SET city = $2, state = $3, county = $4, postcode = $5, address = $6, label = $7, looked_up_at = $8`,
        [key, p.city, p.state, p.county, p.postcode, p.address, p.label, Date.now()]
    );
}
