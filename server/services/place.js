// ============================================================
// Where a trailer is, in words: the town and state its router's GPS
// fix falls in.
//
// Every trailer's position comes from its Peplink router (InControl).
// The coordinates are looked up once per spot (to about 100 m) with
// OpenStreetMap's Nominatim and kept, so a trailer that stays put is
// never looked up again. Nominatim allows one request a second: the
// lookups queue.
// ============================================================
import { gpsCache, dbAvailable } from '../state.js';
import { getPlace, savePlace } from '../db.js';
import { getRoster } from './roster.js';
import { km } from './siteSetup.js';

// A spot, to three decimal places of a degree (about 100 m)
export const placeKey = (lat, lng) => `${Number(lat).toFixed(3)},${Number(lng).toFixed(3)}`;

// What Nominatim's answer says, as OMNI shows it: { city, state, address, label } or null.
// state is the two-letter code when Nominatim gives one ("US-AZ"), else the name it gave.
export function readPlace(data) {
    const a = data?.address;
    if (!a) return null;
    const city = a.city || a.town || a.village || a.hamlet || a.municipality || a.suburb || a.county || null;
    const code = String(a['ISO3166-2-lvl4'] || '').split('-')[1] || null;
    const state = code || a.state || null;
    const street = [a.house_number, a.road].filter(Boolean).join(' ') || null;
    const label = [city, state].filter(Boolean).join(', ') || null;
    if (!label) return null;
    return {
        city, state, county: a.county || null, postcode: a.postcode || null,
        address: [street, city, [state, a.postcode].filter(Boolean).join(' ')].filter(Boolean).join(', '),
        label,
    };
}

const memory = new Map();           // key -> place | { missed_at }
let queue = Promise.resolve();
let lastAsk = 0;

async function ask(lat, lng) {
    const wait = 1100 - (Date.now() - lastAsk);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
    lastAsk = Date.now();
    const res = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=16&addressdetails=1`, {
        headers: { 'User-Agent': 'BIGView-OMNI/1.0' }, signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Nominatim ${res.status}`);
    return readPlace(await res.json());
}

// The place a position is in, or null when it can't be found out just now
export async function placeFor(lat, lng) {
    if (lat == null || lng == null || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return null;
    const key = placeKey(lat, lng);
    const known = memory.get(key);
    if (known && !known.missed_at) return known;
    if (known?.missed_at && Date.now() - known.missed_at < 3600 * 1000) return null;      // asked within the hour, no answer
    if (dbAvailable) {
        try {
            const saved = await getPlace(key);
            if (saved) { memory.set(key, saved); return saved; }
        } catch { /* fall through to asking */ }
    }
    const run = queue.then(async () => {
        const again = memory.get(key);
        if (again && !again.missed_at) return again;
        try {
            const place = await ask(Number(lat).toFixed(5), Number(lng).toFixed(5));
            if (!place) { memory.set(key, { missed_at: Date.now() }); return null; }
            memory.set(key, place);
            if (dbAvailable) savePlace(key, place).catch(() => { });
            return place;
        } catch {
            memory.set(key, { missed_at: Date.now() });
            return null;
        }
    });
    queue = run.catch(() => { });
    return run;
}

// Everything the trailer page shows about where a trailer is.
//   row: its fleet board row
export async function trailerLocation(row) {
    if (!row || row.latitude == null || row.longitude == null) return { latitude: null, longitude: null };
    const lat = Number(row.latitude), lng = Number(row.longitude);
    // When the router last sent a position (this run of the server); null means the stored, last known one
    const fixes = (row.site_ids || [row.site_id]).map(id => gpsCache.get(id)?.updatedAt).filter(Boolean);
    const fixAt = fixes.length ? Math.max(...fixes) : null;
    const place = await placeFor(lat, lng);
    const site = row.site ? (getRoster().jobSites || []).find(s => s.id === row.site.id) : null;
    const pinned = site && site.latitude != null && site.longitude != null;
    return {
        latitude: lat, longitude: lng,
        city: place?.city ?? null, state: place?.state ?? null, label: place?.label ?? null, address: place?.address ?? null,
        fix_at: fixAt, live: !!row.online && fixAt != null,
        site: row.site ? {
            id: row.site.id, name: row.site.name, is_hq: !!row.site.is_hq,
            distance_km: pinned ? Math.round(km(lat, lng, Number(site.latitude), Number(site.longitude)) * 10) / 10 : null,
        } : null,
    };
}
