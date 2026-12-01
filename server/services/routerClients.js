// ============================================================
// What is plugged into each trailer's router.
//
// InControl lists every device connected to every router: the
// cameras, the Cerbo, the PoE switch. That is the only view OMNI has
// of the cameras, and it says whether a silent Cerbo is even on the
// router's network. One request covers the whole fleet.
//
// The top half is pure (what a client is, what a router's list adds up
// to); the bottom half fetches the list and keeps what was seen.
// ============================================================
import { IC2_ORG_ID, IC2_GROUP_ID } from '../config.js';
import { routerClients, dbAvailable } from '../state.js';

const MIN = 60 * 1000, DAY = 86400 * 1000;
// A camera has to be gone this long before it counts (cameras reboot; a fault is one that stays gone)
export const CAMERA_GRACE_MS = (Number(process.env.CAMERA_GRACE_MINUTES) || 30) * MIN;
const KNOWN_FOR_MS = 14 * DAY;                  // how long a device that has gone is remembered by name

// What kind of device a client is, from what InControl says about it
export function classifyClient(c) {
    const name = String(c?.name || '').toLowerCase();
    const maker = String(c?.manufacturer || '').toLowerCase();
    // A Cerbo GX calls itself "einstein" unless renamed; its Wi-Fi module is made by FN-Link
    if (/^(einstein|venus|cerbo|ekrano)/.test(name) || maker.includes('victron') || (maker.includes('fn-link') && c?.connection_type === 'wireless')) return 'cerbo';
    if (maker.includes('milesight')) return 'camera';
    if (maker.includes('unipoe')) return 'switch';
    return 'other';
}

// The standard build carries four cameras. Hubs, RK211 kits and one-offs carry what they carry.
export const standardCameras = (unit) => (/^trailer\s*\d+$/i.test(String(unit || '').trim()) ? 4 : null);

// InControl's list -> per router: Map(routerId -> { name, clients: [...] }), connected clients only
export function groupClients(list = []) {
    const out = new Map();
    for (const c of list) {
        const id = c?.device?.id;
        if (id == null || !c.mac || c.active === false || (c.status && c.status !== 'active')) continue;
        if (!out.has(id)) out.set(id, { name: c.device.name || null, byMac: new Map() });
        const mac = String(c.mac).toUpperCase();
        const one = {
            mac, kind: classifyClient(c), name: c.name || null, manufacturer: c.manufacturer || null,
            connection: c.connection_type === 'wireless' ? 'wifi' : 'ethernet', ip: c.ip || null, ssid: c.ssid || null,
            signal: Number.isFinite(Number(c.signal)) && c.signal != null ? Number(c.signal) : null,
        };
        // InControl can list one device twice on a router (two addresses, or wired and wireless): it is one device.
        // Keep the entry that says more.
        const had = out.get(id).byMac.get(mac);
        const worth = (x) => (x.name ? 2 : 0) + (x.ip ? 1 : 0) + (x.signal != null ? 1 : 0) + (x.kind !== 'other' ? 2 : 0);
        if (!had || worth(one) > worth(had)) out.get(id).byMac.set(mac, one);
    }
    for (const g of out.values()) { g.clients = [...g.byMac.values()]; delete g.byMac; }
    return out;
}

// Fold one poll into what is remembered for a router.
//   entry: { name, at, clients: Map(mac -> { ..., first_seen, last_seen }), peak: { day: n }, short_since } | undefined
//   seen:  the clients connected in this poll (null when the router reported none)
export function mergePoll(entry, seen, now, name = null) {
    const next = { name: name ?? entry?.name ?? null, at: entry?.at ?? null, clients: new Map(entry?.clients || []), peak: { ...(entry?.peak || {}) }, short_since: entry?.short_since ?? null, listed: false };
    if (!seen || !seen.length) return next;            // nothing reported: keep what we knew, judge nothing
    next.at = now; next.listed = true;
    for (const c of seen) {
        const was = next.clients.get(c.mac);
        next.clients.set(c.mac, { ...c, first_seen: was?.first_seen ?? now, last_seen: now });
    }
    for (const [mac, c] of next.clients) if (now - c.last_seen > 30 * DAY) next.clients.delete(mac);
    const day = new Date(now).toISOString().slice(0, 10);
    const cameras = seen.filter(c => c.kind === 'camera').length;
    next.peak[day] = Math.max(next.peak[day] || 0, cameras);
    for (const d of Object.keys(next.peak)) if (Date.parse(`${d}T00:00:00Z`) < now - 8 * DAY) delete next.peak[d];
    return next;
}

// What a router's list says about the trailer.
//   entry: as kept by mergePoll      unit: the trailer's name (for the standard camera count)
// Returns {
//   listed            the router reported its clients in the latest poll (nothing is judged otherwise)
//   cameras: { connected, expected, missing, missing_for_ms, gone: [{ ip, mac, last_seen }] } | null
//   cerbo:   { connected, connection, signal, ssid, last_seen } | null   (null: never seen on this router)
// }
export function summarizeRouter(entry, { unit = null, now = Date.now() } = {}) {
    if (!entry || !entry.at) return { listed: false, cameras: null, cerbo: null, clients: 0 };
    const all = [...entry.clients.values()];
    const fresh = entry.listed !== false && now - entry.at < 20 * MIN;
    const active = (c) => c.last_seen === entry.at;

    const cams = all.filter(c => c.kind === 'camera');
    const connected = cams.filter(active).length;
    const peak = Math.max(0, ...Object.values(entry.peak || {}));
    // At least the standard build, and at least the most this trailer has shown at once this week
    const expected = Math.max(standardCameras(unit) ?? 0, peak, connected);
    const missing = expected - connected;
    const gone = cams.filter(c => !active(c) && now - c.last_seen < KNOWN_FOR_MS).sort((a, b) => b.last_seen - a.last_seen)
        .slice(0, Math.max(missing, 0)).map(c => ({ ip: c.ip, mac: c.mac, last_seen: c.last_seen }));
    const cameras = expected > 0
        ? { connected, expected, missing, missing_for_ms: missing > 0 && entry.short_since ? now - entry.short_since : 0, gone }
        : null;

    const cerbos = all.filter(c => c.kind === 'cerbo').sort((a, b) => b.last_seen - a.last_seen);
    const cerbo = cerbos.length
        ? (active(cerbos[0])
            ? { connected: true, connection: cerbos[0].connection, signal: cerbos[0].signal, ssid: cerbos[0].ssid, last_seen: cerbos[0].last_seen }
            : { connected: false, connection: cerbos[0].connection, signal: null, ssid: cerbos[0].ssid, last_seen: cerbos[0].last_seen })
        : null;
    return { listed: fresh, cameras, cerbo, clients: all.filter(active).length };
}

// Cerbos recorded on one trailer and plugged into another's router.
// A Cerbo's VRM identifier is its network address, so a Cerbo on a router's client list can be told
// apart from every other. When that address is on the router of a different trailer than the one the
// Cerbo is recorded on, the record is wrong: that trailer's page is showing another trailer's battery
// and solar. (Only a Cerbo on a cable shows this address; one on Wi-Fi uses another and is not judged.)
//   units:   [{ unit, site_id, router_id }]      idOf: (siteId) => identifier | null
//   entries: Map(routerId -> entry) as kept by mergePoll
// Returns [{ unit, site_id, router_id, on_unit }]
const hex = (v) => String(v || '').replace(/[^0-9a-f]/gi, '').toLowerCase();
export function cerbosOnOtherRouters(units = [], idOf = () => null, entries = new Map(), now = Date.now()) {
    const where = new Map();        // address -> { router_id, last_seen }: the router it was on most recently
    for (const [routerId, e] of entries) for (const c of (e?.clients || new Map()).values()) {
        if (c.kind !== 'cerbo' || !c.mac || now - c.last_seen > DAY) continue;
        const was = where.get(hex(c.mac));
        if (!was || c.last_seen > was.last_seen) where.set(hex(c.mac), { router_id: routerId, last_seen: c.last_seen });
    }
    const unitByRouter = new Map(units.filter(u => u.router_id != null).map(u => [u.router_id, u.unit]));
    const out = [];
    for (const u of units) {
        const mac = u.site_id > 0 ? hex(idOf(u.site_id)) : '';
        const at = mac ? where.get(mac) : null;
        if (!at || at.router_id === u.router_id) continue;
        out.push({ unit: u.unit, site_id: u.site_id, router_id: at.router_id, on_unit: unitByRouter.get(at.router_id) || entries.get(at.router_id)?.name || null });
    }
    return out;
}

// In words, for a trailer whose Cerbo has gone quiet while the router is up
export function cerboLinkNote(cerbo, listed, now = Date.now()) {
    if (!listed) return null;
    const ago = (ms) => { const h = (now - ms) / 3600000; return h < 1 ? `${Math.max(1, Math.round(h * 60))}m` : h < 48 ? `${Math.round(h)}h` : `${Math.round(h / 24)}d`; };
    if (!cerbo) return 'the Cerbo is not connected to the router';
    if (!cerbo.connected) return `the Cerbo is not connected to the router (last on it ${ago(cerbo.last_seen)} ago)`;
    if (cerbo.connection === 'wifi') {
        const weak = cerbo.signal != null && cerbo.signal <= -75;
        return `the Cerbo is on the router's Wi-Fi${cerbo.signal != null ? ` at ${cerbo.signal} dBm${weak ? ' (weak)' : ''}` : ''} but not reporting`;
    }
    return 'the Cerbo is plugged into the router but not reporting';
}

// A camera shortfall has to last before it is a fault. Returns the entry with short_since kept up.
export function trackShortfall(entry, unit, now) {
    const s = summarizeRouter({ ...entry, short_since: null }, { unit, now });
    const short = s.listed && s.cameras && s.cameras.missing > 0;
    return { ...entry, short_since: short ? (entry.short_since ?? now) : (s.listed ? null : entry.short_since) };
}

// ---------- fetching and keeping ----------

// How the last poll, save and reload went, for the admin status readout
export const clientsStatus = { polled_at: null, routers: 0, clients: 0, saved: null, seeded: null };

// One request for the whole group, folded into what is remembered. unitFor(routerName) gives the trailer's name.
export async function pollRouterClients({ ic2Fetch, db = null, unitFor = (n) => n, now = Date.now() } = {}) {
    const res = await ic2Fetch(`/rest/o/${IC2_ORG_ID}/g/${IC2_GROUP_ID}/client`);
    const groups = groupClients(res?.data || []);
    const rows = [];
    for (const [id, g] of groups) {
        let entry = mergePoll(routerClients.get(id), g.clients, now, g.name);
        entry = trackShortfall(entry, unitFor(g.name), now);
        routerClients.set(id, entry);
        for (const c of g.clients) rows.push({ router_id: id, router_name: g.name, ...c });
    }
    // A router that reported nothing this time keeps what it had, marked as not listed
    for (const [id, entry] of routerClients) if (!groups.has(id)) routerClients.set(id, { ...entry, listed: false });
    const saved = { db: !!(db && dbAvailable) };
    if (db && dbAvailable) {
        const attempt = async (what, fn) => { try { saved[what] = (await fn()) ?? 'ok'; } catch (err) { saved[what] = `failed: ${err.message}`; console.error(`  Router ${what} not saved:`, err.message); } };
        const day = new Date(now).toISOString().slice(0, 10);
        await attempt('clients', () => db.upsertRouterClients(rows, now));
        await attempt('peaks', () => db.upsertCameraPeaks([...groups].map(([id, g]) => ({ router_id: id, day, cameras: g.clients.filter(c => c.kind === 'camera').length }))));
        await attempt('shortfalls', () => db.saveCameraShortfalls([...groups.keys()].map(id => ({ router_id: id, short_since: routerClients.get(id).short_since }))));
    }
    Object.assign(clientsStatus, { polled_at: now, routers: groups.size, clients: rows.length, saved });
    return { routers: groups.size, clients: rows.length };
}

// After a restart: what each router's clients were, and each day's most cameras
export async function seedRouterClients(db, now = Date.now()) {
    const [clients, peaks, shorts] = await Promise.all([db.getRouterClients(now - 30 * DAY), db.getCameraPeaks(now - 8 * DAY), db.getCameraShortfalls()]);
    for (const c of clients) {
        if (!routerClients.has(c.router_id)) routerClients.set(c.router_id, { name: c.router_name, at: 0, clients: new Map(), peak: {}, short_since: null, listed: false });
        const e = routerClients.get(c.router_id);
        e.clients.set(c.mac, { mac: c.mac, kind: c.kind, name: c.name, manufacturer: c.manufacturer, connection: c.connection, ip: c.ip, ssid: c.ssid, signal: c.signal, first_seen: Number(c.first_seen), last_seen: Number(c.last_seen) });
        e.at = Math.max(e.at, Number(c.last_seen));
    }
    for (const p of peaks) {
        const e = routerClients.get(p.router_id);
        if (e) e.peak[new Date(p.day).toISOString().slice(0, 10)] = p.max_cameras;
    }
    for (const s of shorts) {
        // Kept even when no device rows came back: the clock on a missing camera must survive a restart
        if (!routerClients.has(s.router_id)) routerClients.set(s.router_id, { name: null, at: 0, clients: new Map(), peak: {}, short_since: null, listed: false });
        routerClients.get(s.router_id).short_since = Number(s.short_since);
    }
    clientsStatus.seeded = { at: now, client_rows: clients.length, peak_rows: peaks.length, shortfalls: shorts.length, routers: routerClients.size };
    return routerClients.size;
}
