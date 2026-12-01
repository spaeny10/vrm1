// ============================================================
// Sites come from Odoo subscriptions, and people place trailers.
//
// OMNI used to make a site wherever it first saw a trailer's GPS, name
// it after the county, and never move the trailer again. Half the
// fleet ended up on sites that said nothing true about where it was or
// whose job it was on. The rule now:
//   - A site is a job somebody is paying for: it carries one or more
//     live Odoo rental subscriptions, and is named by the subscription's
//     Customer Reference. People create sites; OMNI does not.
//   - A trailer is on the site a person put it on. A trailer nobody has
//     placed is on no site ("Site Unknown") until somebody does.
//   - Nothing moves by itself: not when GPS changes, not when Odoo does.
//
// This file plans the one-time setup that gets from the old sites to
// that, for a person to look over and start. Pure: no I/O, nothing is
// applied here.
// ============================================================
import { jobName } from './odooJobs.js';
import { normalizeCompanyName } from './odooMap.js';

export const NEAR_KM = 1;            // trailers this close together are on the same job; this close to the yard are in it
export const SETUP_SETTING = 'sites_from_odoo';

const rad = Math.PI / 180;
export function km(aLat, aLng, bLat, bLng) {
    const x = Math.sin((bLat - aLat) * rad / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin((bLng - aLng) * rad / 2) ** 2;
    return 2 * 6371 * Math.asin(Math.sqrt(x));
}
const hasGps = (r) => r?.latitude != null && r?.longitude != null;
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const middle = (points) => points.length ? { latitude: median(points.map(p => Number(p.latitude))), longitude: median(points.map(p => Number(p.longitude))) } : null;
const round5 = (v) => Math.round(v * 1e5) / 1e5;

// One entry per live rental order: its lines' trailers added up
export function listOrders(subs = []) {
    const byOrder = new Map();
    for (const s of subs) {
        if (s.ended || s.customer_id == null) continue;
        if (!byOrder.has(s.order_id)) {
            byOrder.set(s.order_id, {
                order_id: s.order_id, order_name: s.name, ref: jobName(s.ref), customer_id: s.customer_id, customer_name: s.customer_name,
                plan: s.plan || null, ship_text: s.ship_text || '', slots: 0,
            });
        }
        byOrder.get(s.order_id).slots += Number(s.slots) || 0;
    }
    return [...byOrder.values()].sort((a, b) => a.order_id - b.order_id);
}

// What a subscription's site is called: its Customer Reference. With none typed in Odoo, the
// customer and the order number, for a person to rename. Two jobs never share a name.
export function siteNameFor(order, taken) {
    let name = order.ref || `${order.customer_name} (${order.order_name})`;
    if (taken.has(name.toLowerCase())) name = `${name} (${order.order_name})`;
    taken.add(name.toLowerCase());
    return { name, needs_name: !order.ref };
}

// The OMNI customer a subscription's customer is: the one tied to that Odoo partner, else the one of
// the same name (a customer entered in OMNI before Odoo was connected).
export function companyFor(order, companies = []) {
    const name = normalizeCompanyName(order.customer_name);
    return companies.find(c => c.odoo_partner_id != null && c.odoo_partner_id === order.customer_id)
        || (name ? companies.find(c => c.odoo_partner_id == null && normalizeCompanyName(c.name) === name) : null) || null;
}

// subs:       live subscriptions (buildSubscriptions)
// groups:     suggestLinks(...).groups: each leased trailer with its confirmed link or a suggestion
// rows:       fleet board rows (every trailer OMNI shows)
// sites:      OMNI job sites as they are     companies: [{ id, name, odoo_partner_id }]
// siteOrders: subscriptions already on a site [{ odoo_order_id, job_site_id }]
export function planSiteSetup({ subs = [], groups = [], rows = [], sites = [], companies = [], siteOrders = [] }) {
    const orders = listOrders(subs);
    const orderById = new Map(orders.map(o => [o.order_id, o]));
    const siteById = new Map(sites.map(s => [s.id, s]));
    const hq = sites.find(s => s.is_headquarters) || null;

    // Where the yard is: the HQ site's own pin, else where the trailers on it are reporting from
    const hqPoint = hq && hasGps(hq) ? { latitude: Number(hq.latitude), longitude: Number(hq.longitude) }
        : middle(rows.filter(r => hq && r.site?.id === hq.id && hasGps(r)));
    const atYard = (p) => !!hqPoint && hasGps(p) && km(Number(p.latitude), Number(p.longitude), hqPoint.latitude, hqPoint.longitude) <= NEAR_KM;

    // Which subscription each trailer is on: what a person confirmed, else a suggestion OMNI is fairly
    // sure of. A guess ("low") places nothing; it is shown as a hint for whoever places the trailer.
    const choice = new Map();
    for (const g of groups) for (const t of g.trailers || []) {
        if (t.trailer_id == null) continue;
        if (t.link?.status === 'confirmed' && orderById.has(t.link.odoo_order_id)) choice.set(t.trailer_id, { order_id: t.link.odoo_order_id, how: 'confirmed' });
        else if (!t.link && t.suggestion && orderById.has(t.suggestion.order_id)) {
            const sure = t.suggestion.confidence === 'high' || t.suggestion.confidence === 'medium';
            choice.set(t.trailer_id, sure ? { order_id: t.suggestion.order_id, how: t.suggestion.confidence } : { hint: t.suggestion.order_id, how: 'none' });
        }
    }

    const trailers = rows.map(r => {
        const c = r.trailer_id != null ? choice.get(r.trailer_id) : null;
        const base = {
            key: r.key, unit: r.unit, trailer_id: r.trailer_id ?? null, site_ids: r.site_ids || (r.site_id != null ? [r.site_id] : []),
            from: r.site ? { id: r.site.id, name: r.site.name } : null,
            rental_id: r.rental?.id ?? null, live_gps: !!r.online && hasGps(r),
            latitude: hasGps(r) ? Number(r.latitude) : null, longitude: hasGps(r) ? Number(r.longitude) : null,
        };
        if (c?.order_id != null) return { ...base, to: 'site', order_id: c.order_id, how: c.how };
        const hint = c?.hint != null ? { order_id: c.hint, order_name: orderById.get(c.hint).order_name, name: orderById.get(c.hint).ref || orderById.get(c.hint).customer_name } : null;
        // Nobody is paying for it: in the yard if that is where it is (or where it was already put), else unknown
        const yard = !r.rental && (r.site?.is_hq || (hasGps(r) ? atYard(r) : atYard(siteById.get(r.site?.id))));
        return { ...base, to: yard && hq ? 'hq' : 'unknown', order_id: null, how: yard && hq ? 'yard' : 'none', hint };
    });

    // The existing site each subscription takes over (it keeps the site's notes, contacts and requests):
    // the one most of its trailers are on now. A site goes to the subscription with the most trailers there.
    // A trailer only speaks for a site it is actually at: one last seen somewhere else has left it, and
    // the job it is on now should not inherit another job's history. (Unless the site was already
    // matched to this subscription by name: then only its pin was wrong.)
    const members = new Map(orders.map(o => [o.order_id, []]));
    for (const t of trailers) if (t.to === 'site') members.get(t.order_id).push(t);
    const already = new Map(siteOrders.filter(x => siteById.has(x.job_site_id)).map(x => [x.odoo_order_id, x.job_site_id]));
    const claims = [];
    for (const o of orders) {
        if (already.has(o.order_id)) continue;
        const count = new Map();
        for (const t of members.get(o.order_id)) {
            const s = t.from ? siteById.get(t.from.id) : null;
            if (!s || s.is_headquarters || atYard(s)) continue;       // the yard under another name is not a job
            const named = String(s.odoo_order_name || '').split(/[,\s]+/).includes(o.order_name);
            if (!named && t.latitude != null && hasGps(s) && km(t.latitude, t.longitude, Number(s.latitude), Number(s.longitude)) > NEAR_KM) continue;
            count.set(s.id, (count.get(s.id) || 0) + 1);
        }
        for (const [siteId, n] of count) claims.push({ order_id: o.order_id, site_id: siteId, n });
    }
    claims.sort((a, b) => b.n - a.n || a.order_id - b.order_id || a.site_id - b.site_id);
    const siteOf = new Map(already), taken = new Set(already.values());
    for (const c of claims) {
        if (siteOf.has(c.order_id) || taken.has(c.site_id)) continue;
        siteOf.set(c.order_id, c.site_id);
        taken.add(c.site_id);
    }

    const names = new Set();
    const outSites = orders.map(o => {
        const mine = members.get(o.order_id);
        const existing = siteOf.has(o.order_id) ? siteById.get(siteOf.get(o.order_id)) : null;
        const { name, needs_name } = siteNameFor(o, names);
        // The pin: where its trailers with a live fix are, when they agree
        const live = mine.filter(t => t.live_gps);
        const mid = middle(live);
        const apart = mid ? live.filter(t => km(t.latitude, t.longitude, mid.latitude, mid.longitude) > NEAR_KM) : [];
        const agreed = mid && apart.length === 0 ? { latitude: round5(mid.latitude), longitude: round5(mid.longitude) } : null;
        const kept = existing && hasGps(existing) ? { latitude: Number(existing.latitude), longitude: Number(existing.longitude) } : null;
        const moved = !!(agreed && kept && km(agreed.latitude, agreed.longitude, kept.latitude, kept.longitude) > NEAR_KM);
        const pin = agreed || (apart.length ? null : kept);
        const company = companyFor(o, companies);
        return {
            order_id: o.order_id, order_name: o.order_name, name, needs_name, ref: o.ref,
            customer_id: o.customer_id, customer_name: o.customer_name, company_id: company?.id ?? null,
            slots: o.slots, plan: o.plan,
            action: already.has(o.order_id) ? 'keep' : existing ? 'reuse' : 'create',
            site_id: existing?.id ?? null, was: existing && existing.name !== name ? existing.name : null,
            latitude: pin?.latitude ?? null, longitude: pin?.longitude ?? null, pin_moved: moved,
            address: o.ship_text || (existing && !moved ? existing.address || null : null),
            trailers: mine.map(t => t.unit),
            // what a person should look at before trusting it
            apart: apart.map(t => t.unit),                                   // its trailers are not in one place
            over: Math.max(0, mine.length - o.slots),                        // more trailers than it pays for
            no_customer: !company,
        };
    });

    // Old sites no subscription took over: nothing is deleted, they are put away
    const kept = new Set([...siteOf.values()]);
    const retire = sites.filter(s => !s.is_headquarters && !kept.has(s.id) && s.status !== 'archived')
        .map(s => ({ site_id: s.id, name: s.name, trailers: rows.filter(r => r.site?.id === s.id).length }));

    const siteIdOf = (t) => t.to === 'site' ? siteOf.get(t.order_id) ?? null : t.to === 'hq' ? hq.id : null;
    for (const t of trailers) {
        t.site_name = t.to === 'site' ? outSites.find(s => s.order_id === t.order_id).name : t.to === 'hq' ? hq.name : null;
        // a new site has no id yet, so a trailer going to one always counts as moving
        t.moves = t.to === 'site' && !siteOf.has(t.order_id) ? true : (t.from?.id ?? null) !== siteIdOf(t);
    }
    const unknown = trailers.filter(t => t.to === 'unknown');
    const placed = trailers.filter(t => t.to === 'site');
    return {
        sites: outSites, trailers, retire,
        // The yard's pin, when the HQ site has none: where its trailers report from. With it OMNI can tell
        // a trailer on no site that is out in the field from one standing in the yard.
        hq_point: hq && !hasGps(hq) && hqPoint ? { latitude: round5(hqPoint.latitude), longitude: round5(hqPoint.longitude) } : null,
        summary: {
            subscriptions: orders.length,
            sites_create: outSites.filter(s => s.action === 'create').length,
            sites_reuse: outSites.filter(s => s.action === 'reuse').length,
            sites_keep: outSites.filter(s => s.action === 'keep').length,
            sites_empty: outSites.filter(s => s.trailers.length === 0).length,
            sites_need_name: outSites.filter(s => s.needs_name).length,
            sites_apart: outSites.filter(s => s.apart.length).length,
            sites_over: outSites.filter(s => s.over > 0).length,
            sites_retire: retire.length,
            trailers: trailers.length,
            placed: placed.length,
            placed_confirmed: placed.filter(t => t.how === 'confirmed').length,
            placed_suggested: placed.filter(t => t.how !== 'confirmed').length,
            yard: trailers.filter(t => t.to === 'hq').length,
            unknown: unknown.length,
            unknown_on_rent: unknown.filter(t => t.rental_id != null).length,
            unknown_with_hint: unknown.filter(t => t.hint).length,
        },
    };
}

// Does a site have somebody paying for it? orders: the site's subscriptions [{ odoo_order_id }],
// live: Set of live order ids. 'active' | 'ended' (it had one) | 'none'
export function subscriptionState(orders = [], live = new Set()) {
    if (!orders.length) return 'none';
    return orders.some(o => live.has(o.odoo_order_id)) ? 'active' : 'ended';
}
