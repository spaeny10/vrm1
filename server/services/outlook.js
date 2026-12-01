// ============================================================
// Looking ahead, with plain arithmetic: which trailers the forecast
// will run low, where the site visits are, and which Odoo customers
// are probably the same company. Pure functions; no model, no I/O.
// ============================================================
import { normalizeCompanyName } from './odooMap.js';

const HOUR_WH = 3.6;                 // MJ/m² per peak sun-hour
const dayName = (date) => new Date(`${date}T12:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' });
const toF = (c) => Math.round(c * 9 / 5 + 32);

// ---------- 3. forecast watch ----------
// Project each trailer's battery through tomorrow and the day after from the solar forecast
// and its own average use, and return the ones heading under `watchBelow` percent.
//   trailers: [{ key, unit, site_id, site, customer, soc, useWh, forecast: { dates, radiation, temp_min, temp_max } }]
//   specs:    { total_watts, system_efficiency, total_wh }   (a trailer's own total_wh wins: banks differ by build)
export function forecastWatch({ trailers = [], specs, watchBelow = 30, criticalBelow = 20 }) {
    const out = [];
    let unknown = 0;
    for (const t of trailers) {
        const fc = t.forecast;
        if (t.soc == null || !t.useWh || !fc?.dates || fc.dates.length < 2) { unknown++; continue; }
        const bank = t.total_wh ?? specs.total_wh;
        let stored = (t.soc / 100) * bank;
        let low = t.soc, lowDay = null;
        const days = [], reasons = [];
        for (let i = 1; i < Math.min(3, fc.dates.length); i++) {
            const sunHours = (fc.radiation?.[i] ?? 0) / HOUR_WH;
            // A battery that never gets above freezing cannot take a charge that day
            const frozen = fc.temp_max?.[i] != null && fc.temp_max[i] <= 0;
            const yieldWh = frozen ? 0 : specs.total_watts * sunHours * specs.system_efficiency;
            stored = Math.max(0, Math.min(bank, stored + yieldWh - t.useWh));
            const soc = Math.round((stored / bank) * 100);
            days.push({ date: fc.dates[i], day: dayName(fc.dates[i]), soc, sun_hours: Math.round(sunHours * 10) / 10, low_f: fc.temp_min?.[i] != null ? toF(fc.temp_min[i]) : null });
            if (soc < low) { low = soc; lowDay = dayName(fc.dates[i]); }
            if (frozen) reasons.push(`below freezing all ${dayName(fc.dates[i])}, so no charging`);
            else if (yieldWh < t.useWh) reasons.push(`${dayName(fc.dates[i])} ${Math.round(sunHours * 10) / 10} sun-hours, less than it uses`);
            if (!frozen && fc.temp_min?.[i] != null && fc.temp_min[i] <= 0) reasons.push(`freezing ${dayName(fc.dates[i])} morning (${toF(fc.temp_min[i])}°F)`);
        }
        if (low >= watchBelow || low >= t.soc) continue;       // staying healthy, or not falling
        out.push({
            key: t.key, unit: t.unit, site_id: t.site_id ?? null, site: t.site || null, customer: t.customer || null,
            soc_now: Math.round(t.soc), soc_low: low, low_day: lowDay, level: low < criticalBelow ? 'critical' : 'watch',
            use_wh: Math.round(t.useWh), days, reasons: [...new Set(reasons)].slice(0, 3),
        });
    }
    out.sort((a, b) => a.soc_low - b.soc_low || String(a.unit).localeCompare(String(b.unit), undefined, { numeric: true }));
    return { trailers: out, checked: trailers.length - unknown, unknown };
}

// ---------- 5. visit planner ----------
const R = 6371;
export function km(a, b) {
    const rad = (d) => d * Math.PI / 180;
    const dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}
const PRIORITY = { offline: 0, attention: 1, pickup: 2, delivery: 3, service: 4 };

// Group the stops that are close enough to do in one trip, and put each trip in driving order.
//   stops: [{ id, kind: 'offline'|'attention'|'service'|'delivery'|'pickup', unit, reason, site, site_id, lat, lon }]
// Returns { areas: [{ name, stops, km, urgent }], unlocated: [...] }
export function planVisits({ stops = [], radiusKm = 120 }) {
    const located = stops.filter(s => Number.isFinite(s.lat) && Number.isFinite(s.lon));
    const unlocated = stops.filter(s => !located.includes(s));
    const left = [...located].sort((a, b) => (PRIORITY[a.kind] ?? 9) - (PRIORITY[b.kind] ?? 9));
    const areas = [];
    while (left.length) {
        // Seed with the most urgent stop still unplanned, then take everything near the group's centre
        const group = [left.shift()];
        let grew = true;
        while (grew) {
            grew = false;
            const centre = { lat: group.reduce((s, x) => s + x.lat, 0) / group.length, lon: group.reduce((s, x) => s + x.lon, 0) / group.length };
            for (let i = left.length - 1; i >= 0; i--) {
                if (km(centre, left[i]) <= radiusKm) { group.push(left.splice(i, 1)[0]); grew = true; }
            }
        }
        // Driving order: start at the most urgent stop, then always the nearest one left
        const ordered = [group.shift()];
        let distance = 0;
        while (group.length) {
            const here = ordered[ordered.length - 1];
            let best = 0;
            for (let i = 1; i < group.length; i++) if (km(here, group[i]) < km(here, group[best])) best = i;
            distance += km(here, group[best]);
            ordered.push(group.splice(best, 1)[0]);
        }
        const names = {};
        for (const s of ordered) { const n = areaName(s.site); if (n) names[n] = (names[n] || 0) + 1; }
        const name = Object.entries(names).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Unnamed area';
        areas.push({
            name, km: Math.round(distance), urgent: ordered.filter(s => s.kind === 'offline' || s.kind === 'attention').length,
            sites: new Set(ordered.map(s => s.site_id ?? s.site)).size, stops: ordered,
        });
    }
    areas.sort((a, b) => b.urgent - a.urgent || b.stops.length - a.stops.length || a.name.localeCompare(b.name));
    return { areas, unlocated };
}

// "Wichita, Kansas #7" -> "Wichita, Kansas";  custom site names are kept whole
const areaName = (site) => (site ? String(site).replace(/\s*#\d+\s*$/, '').trim() : null);

// ---------- 4. the same company under two Odoo names ----------
// A customer with leased trailers and no slot for them, and a similarly named customer with
// paid slots and no trailers, are usually one company entered twice ("Jaco" / "Jaco General Contractor").
export function relatedCustomers(groups = []) {
    const words = (g) => normalizeCompanyName(g.customer_name).split(' ').filter(Boolean);
    const out = new Map();
    for (const g of groups) {
        const mine = words(g);
        if (!mine.length) continue;
        for (const o of groups) {
            if (o === g) continue;
            const theirs = words(o);
            if (!theirs.length) continue;
            const [small, big] = mine.length <= theirs.length ? [mine, theirs] : [theirs, mine];
            const prefix = small.every((w, i) => big[i] === w) && small.join('').length >= 3;
            const complement = (g.unpaid > 0 && o.unused > 0) || (g.unused > 0 && o.unpaid > 0);
            if (!prefix || !complement) continue;
            if (!out.has(g.customer_id)) out.set(g.customer_id, []);
            out.get(g.customer_id).push({ customer_id: o.customer_id, customer_name: o.customer_name, unpaid: o.unpaid, unused: o.unused });
        }
    }
    return out;
}
