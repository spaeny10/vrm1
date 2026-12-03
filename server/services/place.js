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
import { gpsCache, dbAvailable, ic2Clock } from '../state.js';
import { getPlace, savePlace } from '../db.js';
import { getRoster } from './roster.js';
import { km } from './siteSetup.js';
import { parseDeviceTime } from '../lib/util.js';
import { ic2Time } from './ic2Time.js';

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

// InControl stamps a position with the time the router took it (`ts`), in InControl's own clock and
// without a zone (for this fleet, U.S. Central). How far that clock is from UTC is read off the
// routers that are online: an online router's position is minutes old, so the gap between its stamp
// read as UTC and now is the offset plus those minutes. Offsets come in quarter hours, and a stamp is
// never from the future, so the offset is the smallest quarter hour a fair share of them agree on.
//   stamps: the `ts` of each online router's position. Returns ms, or null when there are too few.
export function ic2ClockOffset(stamps, now = Date.now()) {
    const Q = 15 * 60000;
    const gaps = stamps.map(s => parseDeviceTime(s)).filter(t => t != null).map(t => now - t);
    if (gaps.length < 3) return null;
    const votes = new Map();
    for (const g of gaps) { const q = Math.floor((g + 2 * 60000) / Q); votes.set(q, (votes.get(q) || 0) + 1); }
    const need = Math.max(2, Math.ceil(gaps.length * 0.1));
    const agreed = [...votes.entries()].filter(([, n]) => n >= need).map(([q]) => q).sort((a, b) => a - b);
    if (!agreed.length || Math.abs(agreed[0] * Q) > 14 * 3600000) return null;
    return agreed[0] * Q;
}

// When a router's position was taken. InControl goes on giving the last position of a router that
// has gone offline, or lost its view of the sky, so reading it now does not make it a position from now.
//   loc: the position as InControl gives it (ts); dev: the router (status); offsetMs: ic2ClockOffset
// Without a usable stamp, an online router's position is taken as of when it was read, and an
// offline router's has no known age.
export function fixTime(loc, dev, offsetMs, readAt = Date.now()) {
    // on the group's own clock when InControl names its zone (right in summer and winter), else by the offset
    const stamp = ic2Time(loc?.ts, dev?.group_timezone_label ?? dev?.timezone ?? null, offsetMs);
    if (stamp != null) return Math.min(stamp, readAt);
    return dev?.status === 'online' || dev?.online === true ? readAt : null;
}

// One router's position, as the pollers keep it
export function gpsEntry(loc, dev, readAt = Date.now()) {
    return { latitude: loc.la, longitude: loc.lo, updatedAt: readAt, stamp: loc.ts ?? null, online: dev?.status === 'online', tz: dev?.group_timezone_label ?? null, fixAt: fixTime(loc, dev, ic2Clock.offsetMs, readAt) };
}

// After every router has been read: settle InControl's clock from the online ones, then date each position by it
export function settleFixTimes(now = Date.now()) {
    const kept = [...gpsCache.values()].filter(g => g.stamp !== undefined);
    const offset = ic2ClockOffset(kept.filter(g => g.online && g.stamp).map(g => g.stamp), now);
    if (offset != null) ic2Clock.offsetMs = offset;
    for (const g of kept) g.fixAt = fixTime({ ts: g.stamp }, { online: g.online, timezone: g.tz }, ic2Clock.offsetMs, g.updatedAt);
    return ic2Clock.offsetMs;
}

// One half of a typed position: decimal degrees or degrees, minutes and seconds, with or without N/S/E/W
function readAngle(text) {
    const hemi = (text.match(/[NSEW]/i) || [])[0]?.toUpperCase() || null;
    const nums = (text.replace(/[NSEW]/gi, ' ').match(/-?\d+(?:\.\d+)?/g) || []).map(Number);
    if (!nums.length || nums.length > 3) return null;
    const [d, m = 0, s = 0] = nums;
    if (m < 0 || s < 0 || m >= 60 || s >= 60) return null;
    let v = Math.abs(d) + m / 60 + s / 3600;
    if (/^\s*-/.test(text) || hemi === 'S' || hemi === 'W') v = -v;
    return { v, hemi };
}

// A position a person typed or pasted, as numbers: { latitude, longitude } or { error }.
// Takes what map apps copy: "37.67888, -97.02977", "37.67888° N, 97.02977° W", 37°40'44.0"N 97°01'47.2"W
export function parseCoords(input) {
    const example = 'Enter a latitude and a longitude, like 37.67888, -97.02977.';
    const text = String(input ?? '').trim().replace(/[()]/g, '');
    if (!text) return { error: example };
    let halves = text.split(/[,;]/).map(s => s.trim()).filter(Boolean);
    if (halves.length !== 2) {
        const lettered = text.match(/^(.*?[NS])\s*(.*[EW])$/i);
        const spaced = text.split(/\s+/);
        halves = lettered ? [lettered[1], lettered[2]] : spaced.length === 2 ? spaced : [];
    }
    if (halves.length !== 2) return { error: example };
    let [a, b] = halves.map(readAngle);
    if (!a || !b) return { error: example };
    // "97.02977 W, 37.67888 N": the letters say which is which
    if (a.hemi && 'EW'.includes(a.hemi) && b.hemi && 'NS'.includes(b.hemi)) [a, b] = [b, a];
    if (Math.abs(a.v) > 90) return { error: 'Latitude comes first and is between -90 and 90. ' + example };
    if (Math.abs(b.v) > 180) return { error: 'Longitude is between -180 and 180. ' + example };
    if (a.v === 0 && b.v === 0) return { error: example };
    const round = (n) => Math.round(n * 1e6) / 1e6;
    return { latitude: round(a.v), longitude: round(b.v) };
}

// A router's position counts as current for this long after the router took it. (A parked router
// sends a new one every few minutes to half an hour.)
const LIVE_MS = 2 * 60 * 60 * 1000;

// Everything the trailer page shows about where a trailer is.
//   row: its fleet board row
// source 'router': the position its router sent (fix_at: when that was true; null means the stored,
// last known one). source 'manual': a person entered it (fix_at: when, set_by: who), and router is
// what the router last sent, if it ever sent one. can_set: a person may enter a position, which is
// whenever the router is not sending a current one.
export async function trailerLocation(row) {
    if (!row) return { latitude: null, longitude: null, can_set: false };
    const ids = row.site_ids?.length ? row.site_ids : row.site_id != null ? [row.site_id] : [];
    const fixes = ids.map(id => gpsCache.get(id)?.fixAt).filter(Boolean);
    const routerFixAt = fixes.length ? Math.max(...fixes) : null;
    const routerLive = !!row.online && routerFixAt != null && Date.now() - routerFixAt < LIVE_MS;
    const canSet = ids.length > 0 && !routerLive;
    if (row.latitude == null || row.longitude == null) return { latitude: null, longitude: null, can_set: canSet, router_online: !!row.online };
    const lat = Number(row.latitude), lng = Number(row.longitude);
    const manual = row.position?.source === 'manual';
    const place = await placeFor(lat, lng);
    const site = row.site ? (getRoster().jobSites || []).find(s => s.id === row.site.id) : null;
    const pinned = site && site.latitude != null && site.longitude != null;
    const theirs = manual ? row.position.router : null;
    return {
        latitude: lat, longitude: lng,
        city: place?.city ?? null, state: place?.state ?? null, label: place?.label ?? null, address: place?.address ?? null,
        source: manual ? 'manual' : 'router',
        fix_at: manual ? row.position.at : routerFixAt, live: !manual && routerLive,
        set_by: manual ? row.position.by : null,
        router: theirs ? { latitude: Number(theirs.latitude), longitude: Number(theirs.longitude), fix_at: routerFixAt } : null,
        router_online: !!row.online, can_set: canSet,
        site: row.site ? {
            id: row.site.id, name: row.site.name, is_hq: !!row.site.is_hq,
            distance_km: pinned ? Math.round(km(lat, lng, Number(site.latitude), Number(site.longitude)) * 10) / 10 : null,
        } : null,
    };
}
