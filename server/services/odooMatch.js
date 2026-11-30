// ============================================================
// Subscriptions and trailers: which Odoo rental subscription pays
// for which trailer.
//
// Odoo never says. A subscription has a customer, a quantity and a
// job name; a vehicle has a customer and a free-text location. This
// file suggests the pairing and says how sure it is; a person
// confirms on the review screen. Pure: no I/O, nothing is applied here.
// ============================================================
import { m2oId, m2oName, effectiveRate, isRentalLine, odooStateInfo } from './odooMap.js';
import { customerResolver, pairTrailers, stateInText } from './odooCustomers.js';

// How an Odoo plan bills, in OMNI's terms. months = how many months one invoice covers.
export function planBilling(plan) {
    const n = Number(plan?.billing_period_value);
    const unit = plan?.billing_period_unit;
    if (!Number.isInteger(n) || n < 1) return null;
    if (unit === 'month') return { cycle: 'calendar_month', months: n };
    if (unit === 'year') return { cycle: 'calendar_month', months: n * 12 };
    if (unit === 'week' && n === 4) return { cycle: '28_day', months: 1 };
    return null;
}

// One rental line in OMNI's terms: the price per trailer per cycle, and how many trailers it pays for.
// On a plan invoiced for several months at once (yearly), Odoo's quantity counts
// trailer-months: 12 on a yearly plan is one trailer for a year at the monthly unit price.
export function lineTerms(line, plan) {
    const billing = planBilling(plan);
    const rate = effectiveRate(line.price_unit, line.discount);
    const qty = Number(line.product_uom_qty) || 0;
    if (!billing || rate == null || rate <= 0) return { rate, cycle: billing?.cycle || null, slots: 0, unclear: !billing ? 'plan' : 'price' };
    const exact = qty / billing.months;
    if (Number.isInteger(exact) && exact >= 1) return { rate, cycle: billing.cycle, slots: exact, unclear: null };
    return { rate, cycle: billing.cycle, slots: Math.max(1, Math.ceil(exact)), unclear: 'quantity' };
}

// Live rental subscriptions, one per rental line, described for matching
export function buildSubscriptions({ orders = [], lines = [], plans = [], partners = [], productName }) {
    const customerOf = customerResolver(partners);
    const partnerById = new Map(partners.map(p => [p.id, p]));
    const planById = new Map(plans.map(p => [p.id, p]));
    const orderById = new Map(orders.map(o => [o.id, o]));
    const subs = [];
    for (const line of lines) {
        if (!isRentalLine(line, productName)) continue;
        const order = orderById.get(m2oId(line.order_id));
        if (!order) continue;
        const customer = customerOf(order.partner_id);
        const terms = lineTerms(line, planById.get(m2oId(order.plan_id)));
        const ship = partnerById.get(m2oId(order.partner_shipping_id));
        // Only a real delivery address says where the job is; a contact person's address is the customer's office
        const shipText = ship?.type === 'delivery' ? [ship.name, ship.street, ship.city, m2oName(ship.state_id)].filter(Boolean).join(' ') : '';
        subs.push({
            order_id: order.id, line_id: line.id, name: order.name,
            customer_id: customer?.id ?? null, customer_name: customer?.name ?? null,
            plan: m2oName(order.plan_id), ...terms,
            ref: order.client_order_ref || null, ship_text: shipText,
            start_date: order.start_date || null,
            ended: order._missing_since != null || line._missing_since != null,
        });
    }
    return subs;
}

// ---------- place words ----------
const NOISE = new Set(['the', 'and', 'for', 'llc', 'inc', 'street', 'ave', 'avenue', 'blvd', 'pkwy', 'drive', 'road', 'hwy', 'highway', 'lane', 'suite', 'project', 'site', 'job', 'phase', 'usa']);
const STATE_NAMES = { AL: 'alabama', AK: 'alaska', AZ: 'arizona', AR: 'arkansas', CA: 'california', CO: 'colorado', CT: 'connecticut', DE: 'delaware', FL: 'florida', GA: 'georgia', HI: 'hawaii', ID: 'idaho', IL: 'illinois', IN: 'indiana', IA: 'iowa', KS: 'kansas', KY: 'kentucky', LA: 'louisiana', ME: 'maine', MD: 'maryland', MA: 'massachusetts', MI: 'michigan', MN: 'minnesota', MS: 'mississippi', MO: 'missouri', MT: 'montana', NE: 'nebraska', NV: 'nevada', NH: 'new hampshire', NJ: 'new jersey', NM: 'new mexico', NY: 'new york', NC: 'north carolina', ND: 'north dakota', OH: 'ohio', OK: 'oklahoma', OR: 'oregon', PA: 'pennsylvania', RI: 'rhode island', SC: 'south carolina', SD: 'south dakota', TN: 'tennessee', TX: 'texas', UT: 'utah', VT: 'vermont', VA: 'virginia', WA: 'washington', WV: 'west virginia', WI: 'wisconsin', WY: 'wyoming' };
const isStateWord = (w) => w.startsWith('state:');

// The words of a place description. The state, however it was written ("SC", "South
// Carolina"), becomes one word of its own so both spellings compare equal.
export function placeWords(text) {
    const s = String(text || '');
    const state = stateInText(s);
    const stateParts = state ? STATE_NAMES[state].split(' ') : [];
    const words = new Set();
    for (const w of s.toLowerCase().split(/[^a-z]+/)) {
        if (w.length < 3 || NOISE.has(w) || stateParts.includes(w)) continue;
        words.add(w);
    }
    if (state) words.add(`state:${state}`);
    return words;
}

// "Pointe" and "Point", "Havanah" and "Havana": the same place typed twice
const sameWord = (a, b) => a === b || (!isStateWord(a) && !isStateWord(b) && a.length >= 5 && b.length >= 5 && (a.startsWith(b) || b.startsWith(a)));

// How much of what the subscription says about its job shows up in what we know about the trailer.
// A matching state alone counts for little: a customer usually has several jobs in one state.
export function placeScore(subText, trailerText) {
    const want = placeWords(subText);
    // Each description is read on its own, so Odoo's location and OMNI's site can name different states
    const have = [trailerText].flat().flatMap(t => [...placeWords(t)]);
    let total = 0, hit = 0;
    for (const w of want) {
        const weight = isStateWord(w) ? 0.5 : 1;
        total += weight;
        if (have.some(h => sameWord(w, h))) hit += weight;
    }
    return total ? Math.round((hit / total) * 100) / 100 : 0;
}

// subs:    from buildSubscriptions (live ones)
// rows / vehicles / partners / sites: as in the customer plans
// links:   confirmed decisions [{ trailer_id, odoo_line_id, status: 'confirmed' | 'no_subscription' }]
// Returns one group per customer with its subscriptions and trailers, each trailer
// carrying its confirmed link or a suggestion { line_id, order_id, confidence, score }.
export function suggestLinks({ subs = [], rows = [], vehicles = [], partners = [], sites = [], links = [], modelName = 'BV1305' }) {
    const customerOf = customerResolver(partners);
    const siteById = new Map(sites.map(s => [s.id, s]));
    const linkByTrailer = new Map(links.map(l => [l.trailer_id, l]));
    const groups = new Map();
    const group = (id, name) => {
        if (!groups.has(id)) groups.set(id, { customer_id: id, customer_name: name, subs: [], trailers: [] });
        return groups.get(id);
    };
    for (const s of subs) if (!s.ended && s.customer_id != null) group(s.customer_id, s.customer_name).subs.push({ ...s, used: 0 });

    for (const { vehicle, row } of pairTrailers({ rows, vehicles, modelName })) {
        if (row.trailer_id == null) continue;
        const link = linkByTrailer.get(row.trailer_id) || null;
        const leased = odooStateInfo(m2oName(vehicle.state_id)).expectsRental === true;
        if (!leased && !link) continue;                         // Odoo doesn't say anyone is paying for it
        const customer = customerOf(vehicle.driver_id);
        if (!customer && !link) continue;
        const site = row.site ? siteById.get(row.site.id) || row.site : null;
        const g = group(customer?.id ?? 0, customer?.name ?? 'No customer in Odoo');
        g.trailers.push({
            trailer_id: row.trailer_id, unit: row.unit, key: row.key, site_id: row.site_id ?? null,
            site: site ? { id: site.id, name: site.name } : null,
            odoo_location: vehicle.location || null,
            rental_status: row.rental?.status || null,
            text: [vehicle.location, site?.name, site?.address].filter(Boolean),
            link, suggestion: null,
        });
    }

    for (const g of groups.values()) {
        const subByLine = new Map(g.subs.map(s => [s.line_id, s]));
        // Confirmed links take their slots first
        for (const t of g.trailers) {
            if (t.link?.status === 'confirmed' && subByLine.has(t.link.odoo_line_id)) subByLine.get(t.link.odoo_line_id).used++;
        }
        const open = g.trailers.filter(t => !t.link);
        const free = (s) => s.slots - s.used;
        const single = g.subs.length === 1;

        // Best place matches first
        const scored = [];
        for (const t of open) for (const s of g.subs) scored.push({ t, s, score: placeScore(`${s.ref || ''} ${s.ship_text}`, t.text) });
        scored.sort((a, b) => b.score - a.score || String(a.t.unit).localeCompare(String(b.t.unit), undefined, { numeric: true }));
        for (const { t, s, score } of scored) {
            if (t.suggestion || free(s) <= 0 || (score === 0 && !single)) continue;
            const others = scored.filter(x => x.t === t && x.s !== s).map(x => x.score);
            const margin = score - Math.max(0, ...others);
            let confidence = single ? 'high' : score >= 0.6 && margin >= 0.25 ? 'high' : score >= 0.3 ? 'medium' : 'low';
            if (s.unclear && confidence === 'high') confidence = 'medium';
            t.suggestion = { order_id: s.order_id, line_id: s.line_id, confidence, score };
            s.used++;
        }
        // Whatever is left fills whatever is left, flagged as a guess
        for (const t of open) {
            if (t.suggestion) continue;
            const s = g.subs.find(x => free(x) > 0);
            if (!s) continue;
            t.suggestion = { order_id: s.order_id, line_id: s.line_id, confidence: 'low', score: 0 };
            s.used++;
        }
        for (const t of g.trailers) delete t.text;
        g.unpaid = g.trailers.filter(t => !t.link && !t.suggestion).length;          // leased, no subscription slot for it
        g.unused = g.subs.reduce((n, s) => n + Math.max(0, free(s)), 0);             // paid for, no trailer found
        g.trailers.sort((a, b) => String(a.unit).localeCompare(String(b.unit), undefined, { numeric: true }));
    }

    const out = [...groups.values()].filter(g => g.trailers.length || g.subs.length)
        .sort((a, b) => String(a.customer_name).localeCompare(String(b.customer_name)));
    const all = out.flatMap(g => g.trailers);
    return {
        groups: out,
        summary: {
            subscriptions: out.reduce((n, g) => n + g.subs.length, 0),
            slots: out.reduce((n, g) => n + g.subs.reduce((m, s) => m + s.slots, 0), 0),
            trailers: all.length,
            confirmed: all.filter(t => t.link?.status === 'confirmed').length,
            no_subscription: all.filter(t => t.link?.status === 'no_subscription').length,
            high: all.filter(t => t.suggestion?.confidence === 'high').length,
            medium: all.filter(t => t.suggestion?.confidence === 'medium').length,
            low: all.filter(t => t.suggestion?.confidence === 'low').length,
            unpaid: out.reduce((n, g) => n + g.unpaid, 0),
            unused: out.reduce((n, g) => n + g.unused, 0),
        },
    };
}

// Confirmed links that no longer match Odoo, for a person to settle.
// rentals: open OMNI rentals by trailer id (with rate_amount, rate_cycle, odoo_line_id)
export function linkProblems({ links = [], subs = [], rentalsByTrailer = new Map() }) {
    const subByLine = new Map(subs.map(s => [s.line_id, s]));
    const counts = new Map();
    const out = [];
    for (const l of links) {
        if (l.status !== 'confirmed') continue;
        const s = subByLine.get(l.odoo_line_id);
        const rental = rentalsByTrailer.get(l.trailer_id) || null;
        if (!s || s.ended) { out.push({ type: 'ended', trailer_id: l.trailer_id, line_id: l.odoo_line_id, order_name: l.odoo_order_name || s?.name || null }); continue; }
        counts.set(s.line_id, (counts.get(s.line_id) || 0) + 1);
        if (rental && rental.odoo_line_id === s.line_id && (Number(rental.rate_amount) !== s.rate || rental.rate_cycle !== s.cycle)) {
            out.push({ type: 'price_changed', trailer_id: l.trailer_id, line_id: s.line_id, order_name: s.name, from: { rate: Number(rental.rate_amount), cycle: rental.rate_cycle }, to: { rate: s.rate, cycle: s.cycle } });
        }
    }
    for (const [lineId, n] of counts) {
        const s = subByLine.get(lineId);
        if (n > s.slots) out.push({ type: 'over_quantity', line_id: lineId, order_name: s.name, linked: n, slots: s.slots });
    }
    return out;
}
