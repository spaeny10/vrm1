// ============================================================
// A trailer's position, entered by a person.
//
// A trailer's position comes from its router. When the router is
// not reporting one (it is offline, or it has never had a GPS fix),
// a person can say where the trailer is. That stands, marked as
// entered by hand, until the router next reports a position of its
// own, which replaces it.
// ============================================================
import { dbAvailable, gpsCache } from '../state.js';
import { setManualPosition, clearManualPosition, getManualPositions, insertAuditLog } from '../db.js';
import { buildTrailerBoard } from './board.js';
import { getRoster, refreshRoster } from './roster.js';
import { parseCoords, placeFor, trailerLocation } from './place.js';

const audit = (type, id, action, details, actor) => insertAuditLog(type, id, action, details, actor).catch(() => { });

const rowFor = async (id) => (await buildTrailerBoard()).find(r => r.site_id === id || (r.site_ids || []).includes(id)) || null;
const idsOf = (row) => (row.site_ids?.length ? row.site_ids : row.site_id != null ? [row.site_id] : []);

// body: { coords: "37.67888, -97.02977" } (or latitude and longitude); check: true only looks the
// spot up and changes nothing, so the person can see the town before saving.
export async function setPositionByHand(id, body, actor) {
    const row = await rowFor(id);
    if (!row) return { error: 'Trailer not found', status: 404 };
    const p = body.latitude != null && body.longitude != null ? parseCoords(`${body.latitude}, ${body.longitude}`) : parseCoords(body.coords);
    if (p.error) return { error: p.error, status: 400 };
    const now = await trailerLocation(row);
    if (!now.can_set) {
        return now.live
            ? { error: `${row.unit}'s router is online and sending its position, so that is the one OMNI shows.`, status: 409 }
            : { error: 'This trailer has no Cerbo or router record to keep a position against.', status: 409 };
    }
    const place = await placeFor(p.latitude, p.longitude);
    if (body.check) return { checked: true, latitude: p.latitude, longitude: p.longitude, label: place?.label ?? null, address: place?.address ?? null };
    const ids = idsOf(row);
    const key = row.site_id ?? ids[0];
    // one hand-entered position per trailer, on the id it reports under now
    await clearManualPosition(ids.filter(x => x !== key));
    await setManualPosition(key, row.unit, p.latitude, p.longitude, actor);
    audit('trailer', key, 'position_set_by_hand', {
        unit: row.unit, latitude: p.latitude, longitude: p.longitude, place: place?.label ?? null,
        before: row.latitude != null ? { latitude: Number(row.latitude), longitude: Number(row.longitude), source: row.position?.source || 'router' } : null,
    }, actor);
    await refreshRoster();
    return { saved: true, location: await trailerLocation(await rowFor(id)) };
}

export async function removeHandPosition(id, actor) {
    const row = await rowFor(id);
    if (!row) return { error: 'Trailer not found', status: 404 };
    if (row.position?.source !== 'manual') return { error: 'This trailer has no hand-entered position.', status: 400 };
    await clearManualPosition(idsOf(row));
    audit('trailer', row.site_id ?? idsOf(row)[0], 'position_by_hand_removed', { unit: row.unit, latitude: Number(row.latitude), longitude: Number(row.longitude) }, actor);
    await refreshRoster();
    return { removed: true, location: await trailerLocation(await rowFor(id)) };
}

// After the routers have been read: a hand-entered position gives way to a position the trailer's
// router reported after it was entered. Returns how many were replaced.
export async function retireHandPositions() {
    if (!dbAvailable) return 0;
    const entered = await getManualPositions();
    if (!entered.length) return 0;
    const units = getRoster().units || [];
    let replaced = 0;
    for (const m of entered) {
        const unit = units.find(u => (u.site_ids || []).includes(m.site_id));
        const ids = unit?.site_ids?.length ? unit.site_ids : [m.site_id];
        const fix = Math.max(0, ...ids.map(x => gpsCache.get(x)?.fixAt || 0));
        if (fix > Number(m.manual_position_at)) {
            await clearManualPosition(ids);
            audit('trailer', m.site_id, 'position_by_hand_replaced', { unit: unit?.unit || m.site_name, by: 'router', latitude: Number(m.manual_latitude), longitude: Number(m.manual_longitude) }, 'system');
            replaced++;
        }
    }
    if (replaced) await refreshRoster();
    return replaced;
}
